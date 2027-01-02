// A private mod queue (issue #717): the community does not publish what is waiting for approval. Its record carries
// `queries.modQueue` (who may ask, and a random stateId that changes with the queue), and a moderator reads the queue
// by publishing a communityQuery, which the community answers with the cid of encrypted pages and their key.

import {
    createPendingApprovalChallenge,
    mockGatewayPKC,
    mockPKC,
    publishCommentToModQueue,
    publishWithExpectedResult,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import { messages } from "../../../../dist/node/errors.js";
import { createAnchorIpnsRecord, createSigner } from "../../../../dist/node/signer/index.js";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../../dist/node/community/rpc-local-community.js";
import type { SignerType } from "../../../../dist/node/signer/types.js";
import type { DecryptedChallengeVerificationMessageType } from "../../../../dist/node/pubsub-messages/types.js";
import type CommunityQuery from "../../../../dist/node/publications/community-query/community-query.js";
import { decodeEncrypted, decryptEd25519AesGcm } from "../../../../dist/node/signer/encryption.js";
import { signCommunityQuery } from "../../../../dist/node/signer/signatures.js";
import Logger from "@pkcprotocol/pkc-logger";
import { fromString as uint8ArrayFromString } from "uint8arrays/from-string";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";

const testLog = Logger({ namespace: "pkc-js:test:private-mod-queue" });
const pendingApprovalCommentProps = { challengeRequest: { challengeAnswers: { "0": "pending" } } };

async function publishQuery({
    pkc,
    communityAddress,
    signer,
    query = { name: "modQueue" }
}: {
    pkc: PKCType;
    communityAddress: string;
    signer: SignerType;
    query?: { name: string; options?: Record<string, unknown> };
}): Promise<{ query: CommunityQuery; challengeVerification: DecryptedChallengeVerificationMessageType }> {
    const communityQuery = await pkc.createCommunityQuery({ communityAddress, signer, query });
    const challengeVerificationPromise = new Promise<DecryptedChallengeVerificationMessageType>((resolve) =>
        communityQuery.once("challengeverification", resolve)
    );
    await communityQuery.publish();
    const challengeVerification = await challengeVerificationPromise;
    return { query: communityQuery, challengeVerification };
}

// LocalCommunity-only: the tests read the community's private settings and its in-process state, which an RPC client
// of the test server does not have.
describeSkipIfRpc.sequential("Private mod queue through communityQuery", async () => {
    let pkc: PKCType;
    let remotePKC: PKCType;
    let community: LocalCommunity | RpcLocalCommunity;
    let modSigner: SignerType;
    let adminSigner: SignerType;
    let strangerSigner: SignerType;

    beforeAll(async () => {
        pkc = await mockPKC();
        remotePKC = await mockGatewayPKC();
        community = (await pkc.createCommunity()) as LocalCommunity | RpcLocalCommunity;
        community.setMaxListeners(100);
        modSigner = await pkc.createSigner();
        adminSigner = await pkc.createSigner();
        strangerSigner = await pkc.createSigner();
    });

    afterAll(async () => {
        await community.delete();
        await pkc.destroy();
        await remotePKC.destroy();
    });

    it("a community created without a challenge exchange, or with visibility public, has a public mod queue", async () => {
        for (const settings of [{ disablePubsubChallengeExchange: true }, { modQueue: { visibility: "public" as const } }]) {
            const publicCommunity = (await pkc.createCommunity({ settings })) as LocalCommunity | RpcLocalCommunity;
            expect(publicCommunity.settings?.modQueue).to.deep.equal({ visibility: "public" });
            await publicCommunity.delete();
        }
        try {
            await pkc.createCommunity({ settings: { disablePubsubChallengeExchange: true, modQueue: { visibility: "private" } } });
            expect.fail("creation should have been refused");
        } catch (e) {
            expect((e as { code?: string }).code).to.equal("ERR_PRIVATE_MOD_QUEUE_NEEDS_CHALLENGE_EXCHANGE");
        }
    });

    it("a new community keeps its mod queue private by default", async () => {
        expect(community.settings?.modQueue).to.deep.equal({ visibility: "private" });
        expect(community.settings?.queries).to.be.undefined; // every role may ask until settings.queries.modQueue.roles says otherwise
    });

    it("refuses a private mod queue on a community without a challenge exchange", async () => {
        try {
            await community.edit({ settings: { ...community.settings, disablePubsubChallengeExchange: true } });
            expect.fail("the edit should have been refused");
        } catch (e) {
            expect((e as { code?: string }).code).to.equal("ERR_PRIVATE_MOD_QUEUE_NEEDS_CHALLENGE_EXCHANGE");
        }
        expect(community.settings?.disablePubsubChallengeExchange).to.be.undefined;
    });

    it("publishes queries.modQueue with the roles and a stateId, and no modQueue", async () => {
        await community.edit({
            // every role is excused from the challenge, so only the stranger's comments are held and no role is asked
            settings: {
                ...community.settings,
                challenges: [createPendingApprovalChallenge({ exclude: [{ roles: ["moderator", "admin", "owner"] }] })]
            },
            roles: {
                [modSigner.address]: { role: "moderator" },
                [adminSigner.address]: { role: "admin" }
            }
        });
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

        expect(community.queries?.modQueue?.roles).to.deep.equal(["owner", "admin", "moderator"]);
        expect(community.queries?.modQueue?.stateId).to.be.a("string").with.length.greaterThan(0);
        expect(community.raw.communityIpfs?.modQueue).to.be.undefined;
        expect(community.modQueue.pageCids).to.deep.equal({});
    });

    it("answers an empty queue with a stateId and no page", async () => {
        const { query, challengeVerification } = await publishQuery({
            pkc: remotePKC,
            communityAddress: community.address,
            signer: modSigner
        });
        expect(challengeVerification.challengeSuccess).to.be.true;
        expect(query.raw.queryResult).to.deep.equal({ stateId: community.queries?.modQueue?.stateId });
        expect(query.result?.pageCids).to.deep.equal({});
    });

    let pendingCommentCid: string;
    let stateIdWithOnePending: string;

    it("a pending comment changes the stateId in the record and is not published in it", async () => {
        const stateIdBefore = community.queries!.modQueue!.stateId;
        const { comment } = await publishCommentToModQueue({ community, pkc: remotePKC, commentProps: pendingApprovalCommentProps });
        pendingCommentCid = comment.cid!;

        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId !== stateIdBefore
        });
        stateIdWithOnePending = community.queries!.modQueue!.stateId;
        expect(community.raw.communityIpfs?.modQueue).to.be.undefined;
        expect(JSON.stringify(community.raw.communityIpfs)).to.not.include(pendingCommentCid);
    });

    it("a moderator reads the pending comment through a communityQuery", async () => {
        const { query, challengeVerification } = await publishQuery({
            pkc: remotePKC,
            communityAddress: community.address,
            signer: modSigner
        });
        expect(challengeVerification.challengeSuccess).to.be.true;
        // the answers are encrypted to the query's key: the verification carries an envelope, not the answers
        expect(challengeVerification.queryResult).to.have.keys(["ciphertext", "iv", "tag", "type"]);
        expect(challengeVerification.queryResult!.type).to.equal("ed25519-aes-gcm");

        const modQueue = query.result!;
        expect(query.raw.queryResult!.stateId).to.equal(stateIdWithOnePending);
        expect(modQueue.pageCids.pendingApproval).to.be.a("string");
        const page = await modQueue.getPage({ cid: modQueue.pageCids.pendingApproval });
        expect(page.comments.map((comment) => comment.cid)).to.deep.equal([pendingCommentCid]);
        expect(page.comments[0].pendingApproval).to.be.true;
        expect(page.nextCid).to.be.undefined;
    });

    it("the key of the pages is not in the query's JSON, and the query still reads its pages", async () => {
        const { query, challengeVerification } = await publishQuery({
            pkc: remotePKC,
            communityAddress: community.address,
            signer: modSigner
        });
        // the answer as the community sent it, opened the way the query opens it
        const communityKey = uint8ArrayToString(challengeVerification.signature.publicKey, "base64");
        const answer = JSON.parse(
            await decryptEd25519AesGcm(decodeEncrypted(challengeVerification.queryResult!), query._encryptionPrivateKey!, communityKey)
        ) as { stateId: string; pageCids: { pendingApproval: string }; key: string };
        expect(answer.key).to.be.a("string").with.length.greaterThan(0);

        // The pages are public on IPFS: whoever reads a stored or logged query must not get the key that opens them
        expect(JSON.stringify(query)).to.not.include(answer.key);
        expect(JSON.stringify(query.raw)).to.not.include(answer.key);
        expect(JSON.stringify(query.result)).to.not.include(answer.key);
        expect(query.raw.queryResult).to.deep.equal({ stateId: answer.stateId, pageCids: answer.pageCids });

        const page = await query.result!.getPage({ cid: query.result!.pageCids.pendingApproval });
        expect(page.comments.map((comment) => comment.cid)).to.deep.equal([pendingCommentCid]);
    });

    it("the page on IPFS is an aes-256-gcm envelope that does not show the comment", async () => {
        const { query } = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: modSigner });
        const pageCid = query.result!.pageCids.pendingApproval;
        const { content } = await remotePKC.fetchCid({ cid: pageCid });
        const envelope = JSON.parse(content);
        expect(envelope).to.have.keys(["ciphertext", "iv", "tag", "type"]);
        expect(envelope.type).to.equal("aes-256-gcm");
        expect(content).to.not.include(pendingCommentCid);
        expect(content).to.not.include("Pending post");
    });

    it("two queries while nothing changed get the same stateId, page and key", async () => {
        const first = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: modSigner });
        const second = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        expect(second.query.raw.queryResult).to.deep.equal(first.query.raw.queryResult);
        expect(second.query.result!._key).to.deep.equal(first.query.result!._key);
        expect(first.query.result!._key).to.be.instanceOf(Uint8Array);
    });

    it("refuses a signer without a role, naming the query", async () => {
        const { query, challengeVerification } = await publishQuery({
            pkc: remotePKC,
            communityAddress: community.address,
            signer: strangerSigner
        });
        expect(challengeVerification.challengeSuccess).to.be.false;
        expect(challengeVerification.reason).to.equal(`${messages.ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE}: modQueue`);
        expect(challengeVerification.queryResult).to.be.undefined;
        expect(query.result).to.be.undefined;
    });

    it("refuses a query signed with the community's own key while that key holds no role", async () => {
        // Hosting the community is not a role: the query is authorized by community.roles like any other signer's
        expect(Object.keys(community.roles ?? {})).to.not.include(community.signer!.address);
        const { query, challengeVerification } = await publishQuery({
            pkc: remotePKC,
            communityAddress: community.address,
            signer: community.signer as SignerType
        });
        expect(challengeVerification.challengeSuccess).to.be.false;
        expect(challengeVerification.reason).to.equal(`${messages.ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE}: modQueue`);
        expect(challengeVerification.queryResult).to.be.undefined;
        expect(query.publishingState).to.equal("failed");
    });

    it("refuses a query the community does not answer, with a reason that names it", async () => {
        const { query, challengeVerification } = await publishQuery({
            pkc: remotePKC,
            communityAddress: community.address,
            signer: modSigner,
            query: { name: "notAQuery" }
        });
        expect(challengeVerification.challengeSuccess).to.be.false;
        expect(challengeVerification.reason).to.equal(`${messages.ERR_COMMUNITY_QUERY_NAME_IS_NOT_SUPPORTED}: notAQuery`);
        expect(query.result).to.be.undefined;
    });

    it("createCommunityQuery refuses a query without a name, a list of queries and an unknown field", async () => {
        const invalidQueries: unknown[] = [{}, { options: {} }, { name: "" }, [{ name: "modQueue" }], { name: "modQueue", extra: true }];
        for (const query of invalidQueries) {
            try {
                await remotePKC.createCommunityQuery({
                    communityAddress: community.address,
                    signer: modSigner,
                    query: query as { name: string }
                });
                expect.fail("createCommunityQuery should have thrown for " + JSON.stringify(query));
            } catch (e) {
                expect((e as { code?: string }).code).to.equal("ERR_INVALID_CREATE_COMMUNITY_QUERY_ARGS_SCHEMA");
            }
        }
    });

    it("a query with empty options is signed and answered as a query without options", async () => {
        const { query, challengeVerification } = await publishQuery({
            pkc: remotePKC,
            communityAddress: community.address,
            signer: modSigner,
            query: { name: "modQueue", options: {} }
        });
        expect(query.raw.pubsubMessageToPublish!.query).to.deep.equal({ name: "modQueue" });
        expect(challengeVerification.challengeSuccess).to.be.true;
        expect(query.result).to.exist;
    });

    it("the signed query carries query.name and signs query", async () => {
        const query = await remotePKC.createCommunityQuery({
            communityPublicKey: community.publicKey,
            signer: modSigner,
            query: { name: "modQueue" }
        });
        const signed = query.raw.pubsubMessageToPublish!;
        expect(signed.query).to.deep.equal({ name: "modQueue" });
        expect(signed.signature.signedPropertyNames).to.include("query");
        expect(query.getType()).to.equal("communityQuery");
    });

    it("every query carries a signed encryption key of its own, whose private half is not in its JSON", async () => {
        const create = () =>
            remotePKC.createCommunityQuery({ communityPublicKey: community.publicKey, signer: modSigner, query: { name: "modQueue" } });
        const [first, second] = [await create(), await create()];
        for (const query of [first, second]) {
            const signed = query.raw.pubsubMessageToPublish!;
            expect(signed.encryption.type).to.equal("ed25519-aes-gcm");
            expect(uint8ArrayFromString(signed.encryption.publicKey, "base64").length).to.equal(32);
            expect(signed.signature.signedPropertyNames).to.include("encryption");
            expect(query.encryption).to.deep.equal(signed.encryption);
            expect(signed.encryption.publicKey).to.not.equal(modSigner.publicKey); // not the key that signed
            expect(query._encryptionPrivateKey).to.be.a("string");
            expect(JSON.stringify(query)).to.not.include(query._encryptionPrivateKey!);
        }
        expect(second.encryption.publicKey).to.not.equal(first.encryption.publicKey);
    });

    it("createCommunityQuery refuses an encryption key from the user, and a signed query without one", async () => {
        try {
            await remotePKC.createCommunityQuery({
                communityAddress: community.address,
                signer: modSigner,
                query: { name: "modQueue" },
                encryption: { type: "ed25519-aes-gcm", publicKey: modSigner.publicKey }
            } as Parameters<PKCType["createCommunityQuery"]>[0]);
            expect.fail("createCommunityQuery should have refused the user's encryption");
        } catch (e) {
            expect((e as { code?: string }).code).to.equal("ERR_INVALID_CREATE_COMMUNITY_QUERY_ARGS_SCHEMA");
        }

        const signed = (
            await remotePKC.createCommunityQuery({
                communityPublicKey: community.publicKey,
                signer: modSigner,
                query: { name: "modQueue" }
            })
        ).raw.pubsubMessageToPublish!;
        const { encryption, ...withoutEncryption } = signed;
        expect(encryption).to.be.an("object");
        await expect(
            remotePKC.createCommunityQuery(withoutEncryption as Parameters<PKCType["createCommunityQuery"]>[0])
        ).rejects.toMatchObject({ code: "ERR_INVALID_CREATE_COMMUNITY_QUERY_ARGS_SCHEMA" });
    });

    it("an answer opens only with the key of its own query: not with a later query's key, nor with the signer's", async () => {
        const first = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: modSigner });
        const second = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: modSigner });
        const firstAnswer = decodeEncrypted(first.challengeVerification.queryResult!);
        const communityKey = uint8ArrayToString(first.challengeVerification.signature.publicKey, "base64");

        const opened = await decryptEd25519AesGcm(firstAnswer, first.query._encryptionPrivateKey!, communityKey);
        const { key: _keyOfThePages, ...openedWithoutKey } = JSON.parse(opened);
        expect(openedWithoutKey).to.deep.equal(first.query.raw.queryResult);

        // What a replayed answer meets: the key of the query it is passed off as the answer to
        await expect(decryptEd25519AesGcm(firstAnswer, second.query._encryptionPrivateKey!, communityKey)).rejects.toThrow();
        // A moderator's key, also one stolen later, opens nothing
        await expect(decryptEd25519AesGcm(firstAnswer, modSigner.privateKey, communityKey)).rejects.toThrow();
    });

    it("refuses a query whose encryption type the community does not have, with a reason that names it", async () => {
        const template = (
            await remotePKC.createCommunityQuery({
                communityPublicKey: community.publicKey,
                signer: modSigner,
                query: { name: "modQueue" }
            })
        ).raw.pubsubMessageToPublish!;
        const { signature: _signature, ...unsigned } = template;
        const toSign = {
            ...unsigned,
            encryption: { ...template.encryption, type: "not-a-type" },
            signer: modSigner,
            communityAddress: community.address
        };
        const signature = await signCommunityQuery({ communityQuery: toSign, pkc: remotePKC, log: testLog });
        const { signer: _signer, communityAddress: _communityAddress, ...wire } = toSign;
        const query = await remotePKC.createCommunityQuery({ ...wire, signature });
        const verificationPromise = new Promise<DecryptedChallengeVerificationMessageType>((resolve) =>
            query.once("challengeverification", resolve)
        );
        await query.publish();
        const challengeVerification = await verificationPromise;
        expect(challengeVerification.challengeSuccess).to.be.false;
        expect(challengeVerification.reason).to.equal(`${messages.ERR_COMMUNITY_QUERY_ENCRYPTION_TYPE_IS_NOT_SUPPORTED}: not-a-type`);
        expect(challengeVerification.queryResult).to.be.undefined;
    });

    it("the stateId changes when the key that signs comment updates does", async () => {
        // A reader refuses comment updates signed by another key than the one of the record it holds, so the pages
        // built under an earlier key must not be handed out again. pkc-js does not change the key of a running
        // community, so the key is swapped on the instance for the length of one read
        const local = community as LocalCommunity;
        const before = (await local._privateModQueue.queriesForRecord())!.stateId;
        const realPublicKey = local.signer.publicKey;
        local.signer.publicKey = strangerSigner.publicKey;
        let during: string;
        try {
            during = (await local._privateModQueue.queriesForRecord())!.stateId;
        } finally {
            local.signer.publicKey = realPublicKey;
        }
        expect(during).to.not.equal(before);

        // Back under the real key the queue is in a state of its own. Let the record name it before the next test
        const current = (await local._privateModQueue.queriesForRecord())!.stateId;
        expect(current).to.not.equal(during);
        local._communityUpdateTrigger = true;
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId === current
        });
    });

    it("an instance that did not make the query's key cannot read the answer", async () => {
        // What an RPC server holds: the signed query, not its key. It runs the exchange and forwards the envelope
        const signed = await remotePKC.createCommunityQuery({
            communityPublicKey: community.publicKey,
            signer: modSigner,
            query: { name: "modQueue" }
        });
        expect(signed.raw.pubsubMessageToPublish).to.be.an("object"); // signed at creation: the community's key was known
        const withoutSigner = await remotePKC.createCommunityQuery(signed.raw.pubsubMessageToPublish!);
        expect(withoutSigner.signer).to.be.undefined;
        expect(withoutSigner._encryptionPrivateKey).to.be.undefined;
        const verificationPromise = new Promise<DecryptedChallengeVerificationMessageType>((resolve) =>
            withoutSigner.once("challengeverification", resolve)
        );
        await withoutSigner.publish();
        const challengeVerification = await verificationPromise;
        expect(challengeVerification.challengeSuccess).to.be.true;
        expect(challengeVerification.queryResult).to.have.keys(["ciphertext", "iv", "tag", "type"]);
        expect(withoutSigner.raw.queryResult).to.be.undefined;
        expect(withoutSigner.result).to.be.undefined;
    });

    it("restricting settings.queries.modQueue.roles to admin refuses a moderator and changes the stateId", async () => {
        const stateIdBefore = community.queries!.modQueue!.stateId;
        await community.edit({ settings: { ...community.settings, queries: { modQueue: { roles: ["admin"] } } } });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId !== stateIdBefore
        });
        expect(community.queries!.modQueue!.roles).to.deep.equal(["admin"]);

        const asModerator = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: modSigner });
        expect(asModerator.challengeVerification.challengeSuccess).to.be.false;
        expect(asModerator.challengeVerification.reason).to.equal(
            `${messages.ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE}: modQueue`
        );

        const asAdmin = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        expect(asAdmin.challengeVerification.challengeSuccess).to.be.true;
        const page = await asAdmin.query.result!.getPage({ cid: asAdmin.query.result!.pageCids.pendingApproval });
        expect(page.comments.map((comment) => comment.cid)).to.deep.equal([pendingCommentCid]);
    });

    it("a query goes through the community's challenges unless an exclude excuses it", async () => {
        const stateIdBefore = community.queries!.modQueue!.stateId;
        // No role is excused from this challenge by role anymore, only by publication type
        await community.edit({
            settings: {
                ...community.settings,
                challenges: [createPendingApprovalChallenge({ exclude: [{ publicationType: { communityQuery: true } }] })]
            }
        });
        const excused = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        expect(excused.challengeVerification.challengeSuccess).to.be.true;

        await community.edit({
            settings: { ...community.settings, challenges: [createPendingApprovalChallenge({ exclude: [{ postScore: 100 }] })] }
        });
        const challenged = await remotePKC.createCommunityQuery({
            communityAddress: community.address,
            signer: adminSigner,
            query: { name: "modQueue" }
        });
        const challengeReceived = new Promise<void>((resolve) =>
            challenged.once("challenge", () => {
                challenged.publishChallengeAnswers({ challengeAnswers: { "0": "pending" } }).catch(() => {});
                resolve();
            })
        );
        const verification = new Promise<DecryptedChallengeVerificationMessageType>((resolve) =>
            challenged.once("challengeverification", resolve)
        );
        await challenged.publish();
        await challengeReceived;
        expect((await verification).challengeSuccess).to.be.true;
        expect(challenged.result!.pageCids.pendingApproval).to.be.a("string");

        await community.edit({
            settings: {
                ...community.settings,
                challenges: [createPendingApprovalChallenge({ exclude: [{ roles: ["moderator", "admin", "owner"] }] })]
            }
        });
        expect(community.queries!.modQueue!.stateId).to.equal(stateIdBefore); // editing challenges is not a change of the queue
    });

    it("a ban of a queued comment's author changes the stateId, and the page shows it", async () => {
        const before = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        const pageBefore = await before.query.result!.getPage({ cid: before.query.result!.pageCids.pendingApproval });
        expect(pageBefore.comments[0].author.community?.banExpiresAt).to.be.undefined;

        // The queue holds the same comment before and after: what changed is what the page says about its author
        const banExpiresAt = Math.round(Date.now() / 1000) + 3600;
        const moderation = await remotePKC.createCommentModeration({
            communityAddress: community.address,
            commentCid: pendingCommentCid,
            commentModeration: { author: { banExpiresAt } },
            signer: adminSigner
        });
        await publishWithExpectedResult({ publication: moderation, expectedChallengeSuccess: true });

        const after = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        const pageAfter = await after.query.result!.getPage({ cid: after.query.result!.pageCids.pendingApproval });
        expect(pageAfter.comments.map((comment) => comment.cid)).to.deep.equal([pendingCommentCid]);
        expect(pageAfter.comments[0].author.community?.banExpiresAt).to.equal(banExpiresAt);
        expect(after.query.raw.queryResult!.stateId).to.not.equal(before.query.raw.queryResult!.stateId);
        // and the record names the new state, which is how a moderator learns to ask again
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId === after.query.raw.queryResult!.stateId
        });
    });

    it("a vote on a public comment of a queued comment's author does not change the stateId", async () => {
        // An author with one public post (held, then approved) and one post still in the queue
        const author = await pkc.createSigner();
        const publicPost = (
            await publishCommentToModQueue({
                community,
                pkc: remotePKC,
                commentProps: { ...pendingApprovalCommentProps, signer: author }
            })
        ).comment;
        const approval = await remotePKC.createCommentModeration({
            communityAddress: community.address,
            commentCid: publicPost.cid!,
            commentModeration: { approved: true },
            signer: adminSigner
        });
        await publishWithExpectedResult({ publication: approval, expectedChallengeSuccess: true });
        const queuedPost = (
            await publishCommentToModQueue({
                community,
                pkc: remotePKC,
                commentProps: { ...pendingApprovalCommentProps, signer: author }
            })
        ).comment;

        const before = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        const pageBefore = await before.query.result!.getPage({ cid: before.query.result!.pageCids.pendingApproval });
        expect(pageBefore.comments.map((comment) => comment.cid)).to.include(queuedPost.cid);

        // Anyone can vote on the public post. If that moved the stateId, a stranger would learn from the public record
        // that this author has a comment in the queue, and every vote would have the pages encrypted again
        const vote = await remotePKC.createVote({
            communityAddress: community.address,
            commentCid: publicPost.cid!,
            vote: 1,
            signer: modSigner
        });
        await publishWithExpectedResult({ publication: vote, expectedChallengeSuccess: true });

        const after = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        expect(after.query.raw.queryResult!.stateId).to.equal(before.query.raw.queryResult!.stateId);
        expect(after.query.result!.pageCids).to.deep.equal(before.query.result!.pageCids);

        // leave the queue as the next test expects it: holding the first pending comment only
        const approvalOfQueued = await remotePKC.createCommentModeration({
            communityAddress: community.address,
            commentCid: queuedPost.cid!,
            commentModeration: { approved: true },
            signer: adminSigner
        });
        await publishWithExpectedResult({ publication: approvalOfQueued, expectedChallengeSuccess: true });
        // and the record naming that state, which the next test starts from
        const settled = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId === settled.query.raw.queryResult!.stateId
        });
    });

    it("a mod's approval empties the queue and changes the stateId", async () => {
        const stateIdBefore = community.queries!.modQueue!.stateId;
        const moderation = await remotePKC.createCommentModeration({
            communityAddress: community.address,
            commentCid: pendingCommentCid,
            commentModeration: { approved: true },
            signer: adminSigner
        });
        await publishWithExpectedResult({ publication: moderation, expectedChallengeSuccess: true });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId !== stateIdBefore
        });
        const { query } = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        expect(query.raw.queryResult).to.deep.equal({ stateId: community.queries!.modQueue!.stateId });
        expect(query.result!.pageCids).to.deep.equal({});
    });

    it("an edit whose settings leave out modQueue and queries keeps the queue private, for every role again", async () => {
        const { modQueue: _modQueue, queries: _queries, ...settingsWithoutEither } = community.settings!;
        const stateIdBefore = community.queries!.modQueue!.stateId;
        await community.edit({ settings: settingsWithoutEither });
        expect(community.settings?.modQueue).to.deep.equal({ visibility: "private" });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId !== stateIdBefore
        });
        // the roles were restricted to admin above, and went with settings.queries
        expect(community.queries!.modQueue!.roles).to.deep.equal(["owner", "admin", "moderator"]);
        expect(community.raw.communityIpfs?.modQueue).to.be.undefined;
        const { challengeVerification } = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: modSigner });
        expect(challengeVerification.challengeSuccess).to.be.true;
    });

    it("refuses an edit that asks for a private queue without a challenge exchange, and changes nothing", async () => {
        try {
            await community.edit({ settings: { ...community.settings, disablePubsubChallengeExchange: true } });
            expect.fail("the edit should have been refused");
        } catch (e) {
            expect((e as { code?: string }).code).to.equal("ERR_PRIVATE_MOD_QUEUE_NEEDS_CHALLENGE_EXCHANGE");
        }
        expect(community.settings?.disablePubsubChallengeExchange).to.be.undefined;
        expect(community.settings?.modQueue).to.deep.equal({ visibility: "private" });
    });

    it("refuses an edit that turns off the challenge exchange and leaves modQueue out, and the queue stays private", async () => {
        // settings are replaced as a whole, and this edit does not say "public": it must not publish what is held
        const { modQueue: _modQueue, ...settingsWithoutModQueue } = community.settings!;
        try {
            await community.edit({ settings: { ...settingsWithoutModQueue, disablePubsubChallengeExchange: true } });
            expect.fail("the edit should have been refused");
        } catch (e) {
            expect((e as { code?: string }).code).to.equal("ERR_PRIVATE_MOD_QUEUE_NEEDS_CHALLENGE_EXCHANGE");
        }
        expect(community.settings?.disablePubsubChallengeExchange).to.be.undefined;
        expect(community.settings?.modQueue).to.deep.equal({ visibility: "private" });
    });

    it("an edit that turns off the challenge exchange and says public is accepted", async () => {
        const publicCommunity = (await pkc.createCommunity()) as LocalCommunity | RpcLocalCommunity;
        expect(publicCommunity.settings?.modQueue).to.deep.equal({ visibility: "private" });
        await publicCommunity.edit({
            settings: { ...publicCommunity.settings, disablePubsubChallengeExchange: true, modQueue: { visibility: "public" } }
        });
        expect(publicCommunity.settings?.modQueue).to.deep.equal({ visibility: "public" });
        expect(publicCommunity.settings?.disablePubsubChallengeExchange).to.be.true;
        await publicCommunity.delete();
    });

    it("only settings.modQueue.visibility public publishes modQueue, drops queries and refuses the query", async () => {
        const { comment } = await publishCommentToModQueue({ community, pkc: remotePKC, commentProps: pendingApprovalCommentProps });
        await community.edit({ settings: { ...community.settings, modQueue: { visibility: "public" } } });
        expect(community.settings?.modQueue).to.deep.equal({ visibility: "public" });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => typeof community.raw.communityIpfs?.modQueue?.pageCids?.pendingApproval === "string"
        });
        expect(community.queries).to.be.undefined;
        expect(community.raw.communityIpfs && "queries" in community.raw.communityIpfs).to.be.false;
        const page = await community.modQueue.getPage({ cid: community.modQueue.pageCids.pendingApproval });
        expect(page.comments.map((pending) => pending.cid)).to.include(comment.cid);

        const { challengeVerification } = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: adminSigner });
        expect(challengeVerification.challengeSuccess).to.be.false;
        expect(challengeVerification.reason).to.equal(`${messages.ERR_COMMUNITY_QUERY_NAME_IS_NOT_SUPPORTED}: modQueue`);
    });
});

// LocalCommunity-only: signs a query with the community's own private key, which an RPC client does not hold.
describeSkipIfRpc.sequential("Private mod queue on a community that has no roles", async () => {
    let pkc: PKCType;
    let remotePKC: PKCType;
    let community: LocalCommunity | RpcLocalCommunity;

    beforeAll(async () => {
        pkc = await mockPKC();
        remotePKC = await mockGatewayPKC();
        community = (await pkc.createCommunity()) as LocalCommunity | RpcLocalCommunity;
        await community.edit({ settings: { ...community.settings, challenges: [] } });
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
    });

    afterAll(async () => {
        await community.delete();
        await pkc.destroy();
        await remotePKC.destroy();
    });

    it("is private by default, and nobody can read it until a role is assigned, the owner's node key included", async () => {
        expect(community.roles).to.be.undefined;
        expect(community.queries?.modQueue?.roles).to.deep.equal(["owner", "admin", "moderator"]);

        for (const signer of [community.signer as SignerType, await pkc.createSigner()]) {
            const { query, challengeVerification } = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer });
            expect(challengeVerification.challengeSuccess).to.be.false;
            expect(challengeVerification.reason).to.equal(`${messages.ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE}: modQueue`);
            expect(query.result).to.be.undefined;
        }
    });

    it("assigning the owner role to a key lets that key read it", async () => {
        const ownerSigner = await pkc.createSigner();
        await community.edit({ roles: { [ownerSigner.address]: { role: "owner" } } });
        const { challengeVerification } = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: ownerSigner });
        expect(challengeVerification.challengeSuccess).to.be.true;
    });

    it("a role of the community's own, listed in settings.queries.modQueue.roles, reads it, and an owner not listed does not", async () => {
        // The roles that may ask are whatever the community lists: owner, admin and moderator are not built in here
        const reviewerSigner = await pkc.createSigner();
        const ownerSigner = await pkc.createSigner();
        await community.edit({
            roles: { [reviewerSigner.address]: { role: "reviewer" }, [ownerSigner.address]: { role: "owner" } },
            settings: { ...community.settings, queries: { modQueue: { roles: ["reviewer"] } } }
        });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.roles?.join() === "reviewer"
        });

        const asReviewer = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: reviewerSigner });
        expect(asReviewer.challengeVerification.challengeSuccess).to.be.true;
        expect(asReviewer.query.result).to.exist;

        const asOwner = await publishQuery({ pkc: remotePKC, communityAddress: community.address, signer: ownerSigner });
        expect(asOwner.challengeVerification.challengeSuccess).to.be.false;
        expect(asOwner.challengeVerification.reason).to.equal(
            `${messages.ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE}: modQueue`
        );
    });
});

// LocalCommunity-only: publishAnchorRecord() and community.signer are the owner's node side of a delegated community.
describeSkipIfRpc.sequential(
    "Private mod queue on a delegated community, whose record is signed by another key than its address",
    async () => {
        let pkc: PKCType;
        let remotePKC: PKCType;
        let community: LocalCommunity;
        let modSigner: SignerType;

        beforeAll(async () => {
            pkc = await mockPKC();
            remotePKC = await mockGatewayPKC();
            const anchorSigner = await createSigner(); // the identity, held by the owner
            modSigner = await pkc.createSigner();
            community = (await pkc.createCommunity({ anchor: { publicKey: anchorSigner.address } })) as LocalCommunity;
            await community.publishAnchorRecord(
                await createAnchorIpnsRecord({ anchorSigner, minterIpnsName: community.signer.address, sequence: 0 })
            );
            await community.edit({
                settings: { ...community.settings, challenges: [] },
                roles: { [modSigner.address]: { role: "moderator" } }
            });
            await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        });

        afterAll(async () => {
            await community.delete();
            await pkc.destroy();
            await remotePKC.destroy();
        });

        it("a moderator reads the queue, which the community answers with the key that signs its record", async () => {
            expect(community.address).to.not.equal(community.signer.address); // the anchor, not the key the node holds
            expect(community.queries?.modQueue?.stateId).to.be.a("string");

            const query = await remotePKC.createCommunityQuery({
                communityAddress: community.address,
                signer: modSigner,
                query: { name: "modQueue" }
            });
            // A refused answer ends the query with an "error" and no "challengeverification"
            const ended = new Promise<{ error?: Error }>((resolve) => {
                query.once("challengeverification", () => resolve({}));
                query.once("error", (error) => resolve({ error }));
            });
            await query.publish();
            expect((await ended).error).to.be.undefined;
            expect(query.publishingState).to.equal("succeeded");
            expect(query.raw.queryResult).to.deep.equal({ stateId: community.queries!.modQueue!.stateId });
        });
    }
);
