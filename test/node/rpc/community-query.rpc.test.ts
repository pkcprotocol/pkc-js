// Issue #717: a communityQuery published through an RPC client. The client signs the query and the server runs the
// challenge exchange for it, so the server decrypts the verification. The community therefore encrypts the answers a
// second time, to a key the client made for that query, and the server forwards an envelope it cannot open. The client opens
// it with its signer, fetches the encrypted mod queue page through the server by cid, and decrypts and verifies the page
// itself. Runs its own in-process RPC server so the server-side publication can be inspected.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import PKC from "../../../dist/node/index.js";
import { createInProcessRpcServer, uniqueTmpDataPath, type PKCWsServerType } from "../../helpers/rpc-server-harness.js";
import {
    createPendingApprovalChallenge,
    mockRpcServerForTests,
    mockRpcServerPKC,
    publishCommentToModQueue,
    resolveWhenConditionIsTrue
} from "../../../dist/node/test/test-util.js";
import { messages } from "../../../dist/node/errors.js";
import { encodeEncrypted, encryptEd25519AesGcm } from "../../../dist/node/signer/encryption.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";
import type { SignerType } from "../../../dist/node/signer/types.js";
import type { DecryptedChallengeVerificationMessageType } from "../../../dist/node/pubsub-messages/types.js";
import type CommunityQuery from "../../../dist/node/publications/community-query/community-query.js";

const pendingApprovalCommentProps = { challengeRequest: { challengeAnswers: { "0": "pending" } } };

describe("RPC client: reading a private mod queue through communityQuery (#717)", () => {
    let rpcServer: PKCWsServerType;
    let serverPKC: PKCType;
    let clientPKC: PKCType;
    let community: RpcLocalCommunity;
    let modSigner: SignerType;
    let strangerSigner: SignerType;
    // The CommunityQuery instances the RPC server created to run the exchanges, in order
    const serverSideQueries: CommunityQuery[] = [];

    const publishQuery = async (signer: SignerType) => {
        const query = await clientPKC.createCommunityQuery({
            communityAddress: community.address,
            signer,
            query: { name: "modQueue" }
        });
        const challengeVerificationPromise = new Promise<DecryptedChallengeVerificationMessageType>((resolve) =>
            query.once("challengeverification", resolve)
        );
        await query.publish();
        return { query, challengeVerification: await challengeVerificationPromise };
    };

    beforeAll(async () => {
        serverPKC = await mockRpcServerPKC({ dataPath: uniqueTmpDataPath("community-query-rpc") });
        let rpcUrl: string;
        ({ rpcServer, rpcUrl } = await createInProcessRpcServer({ serverPKC, authKey: "community-query" }));
        mockRpcServerForTests(rpcServer);

        const server = rpcServer as unknown as {
            _createCommunityQueryInstanceFromPublishCommunityQueryParams: (...args: unknown[]) => Promise<CommunityQuery>;
        };
        const createServerSideQuery = server._createCommunityQueryInstanceFromPublishCommunityQueryParams.bind(server);
        server._createCommunityQueryInstanceFromPublishCommunityQueryParams = async (...args: unknown[]) => {
            const serverSideQuery = await createServerSideQuery(...args);
            serverSideQueries.push(serverSideQuery);
            return serverSideQuery;
        };

        clientPKC = await PKC({ pkcRpcClientsOptions: [rpcUrl], dataPath: undefined, httpRoutersOptions: [] });
        clientPKC.on("error", () => {});
        modSigner = await clientPKC.createSigner();
        strangerSigner = await clientPKC.createSigner();

        community = (await clientPKC.createCommunity({})) as RpcLocalCommunity;
        await community.edit({
            settings: { ...community.settings, challenges: [createPendingApprovalChallenge()] },
            roles: { [modSigner.address]: { role: "moderator" } }
        });
        await community.start();
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => typeof community.updatedAt === "number" && typeof community.queries?.modQueue?.stateId === "string"
        });
    });

    afterAll(async () => {
        await community?.delete().catch(() => {});
        await clientPKC?.destroy();
        await rpcServer?.destroy();
        // rpcServer.destroy() also destroys the injected serverPKC
    });

    it("the owner's RPC view shows the private queue's settings and the record's queries", async () => {
        expect(community.settings?.modQueue).to.deep.equal({ visibility: "private" });
        expect(community.queries?.modQueue?.roles).to.deep.equal(["owner", "admin", "moderator"]);
        expect(community.modQueue.pageCids).to.deep.equal({});
    });

    it("a moderator reads the queue through the RPC server, which cannot read the answer", async () => {
        const { comment } = await publishCommentToModQueue({ community, pkc: clientPKC, commentProps: pendingApprovalCommentProps });

        const { query, challengeVerification } = await publishQuery(modSigner);
        expect(challengeVerification.challengeSuccess).to.be.true;
        expect(challengeVerification.queryResult).to.have.keys(["ciphertext", "iv", "tag", "type"]);

        // the client, which made the query's key, read the answers and decrypts the page it fetched through the server
        const modQueue = query.result!;
        expect(query.raw.queryResult!.key).to.be.a("string");
        const page = await modQueue.getPage({ cid: modQueue.pageCids.pendingApproval });
        expect(page.comments.map((pending) => pending.cid)).to.deep.equal([comment.cid]);
        expect(page.comments[0].pendingApproval).to.be.true;

        // the server ran the exchange with a query it was handed already signed: it never had the query's key
        const serverSideQuery = serverSideQueries.at(-1)!;
        expect(serverSideQuery.signer).to.be.undefined;
        expect(serverSideQuery._encryptionPrivateKey).to.be.undefined;
        expect(serverSideQuery.encryption).to.deep.equal(query.encryption);
        expect(serverSideQuery.publishingState).to.equal("succeeded");
        expect(serverSideQuery.raw.queryResult).to.be.undefined;
        expect(serverSideQuery.result).to.be.undefined;

        // what the server can fetch for the client is the envelope, which does not show the comment
        const { content } = await clientPKC.fetchCid({ cid: modQueue.pageCids.pendingApproval });
        expect(JSON.parse(content).type).to.equal("aes-256-gcm");
        expect(content).to.not.include(comment.cid);
    });

    it("an answer the RPC server made up itself, encrypted with a key of its own, is not read as the community's", async () => {
        // The server sees the query's key, since it is signed into the query. It replaces the community's answer with
        // one it encrypted itself, and names its own key as the one that signed the verification
        const serverOwnSigner = await serverPKC.createSigner();
        const server = rpcServer as unknown as {
            jsonRpcSendNotification: (options: {
                method: string;
                event: string;
                result: unknown;
                subscription: number;
                connectionId: string;
            }) => void;
        };
        const sendNotification = server.jsonRpcSendNotification.bind(server);
        const forgeries: Promise<void>[] = [];
        server.jsonRpcSendNotification = (options) => {
            if (options.method !== "publishCommunityQueryNotification" || options.event !== "challengeverification")
                return sendNotification(options);
            forgeries.push(
                (async () => {
                    const result = options.result as {
                        challengeVerification: { queryResult: unknown; signature: { publicKey: string } };
                    };
                    const queryKey = serverSideQueries.at(-1)!.encryption.publicKey;
                    const forgedQueryResult = encodeEncrypted(
                        await encryptEd25519AesGcm(
                            JSON.stringify({ stateId: "made up by the server" }),
                            serverOwnSigner.privateKey,
                            queryKey
                        )
                    );
                    sendNotification({
                        ...options,
                        result: {
                            ...result,
                            challengeVerification: {
                                ...result.challengeVerification,
                                queryResult: forgedQueryResult,
                                signature: { ...result.challengeVerification.signature, publicKey: serverOwnSigner.publicKey }
                            }
                        }
                    });
                })()
            );
        };
        try {
            const query = await clientPKC.createCommunityQuery({
                communityAddress: community.address,
                signer: modSigner,
                query: { name: "modQueue" }
            });
            // An answer that is refused ends the query with an error, not with a "challengeverification"
            const error = new Promise<Error & { code?: string }>((resolve) => query.once("error", resolve));
            await query.publish();
            expect((await error).code).to.equal("ERR_COMMUNITY_QUERY_RESULT_IS_NOT_FROM_THE_COMMUNITY");
            await Promise.all(forgeries);
            expect(query.raw.queryResult).to.be.undefined;
            expect(query.result).to.be.undefined;
            expect(query.publishingState).to.equal("failed");
        } finally {
            server.jsonRpcSendNotification = sendNotification;
        }
    });

    it("a refused query reaches the RPC client with the reason", async () => {
        const { query, challengeVerification } = await publishQuery(strangerSigner);
        expect(challengeVerification.challengeSuccess).to.be.false;
        expect(challengeVerification.reason).to.equal(`${messages.ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE}: modQueue`);
        expect(query.publishingState).to.equal("failed");
        expect(query.result).to.be.undefined;
    });
});
