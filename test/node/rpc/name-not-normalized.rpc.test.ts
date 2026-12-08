import { beforeAll, afterAll, describe, it, expect } from "vitest";
import signers from "../../fixtures/signers.js";
import {
    createMockNameResolver,
    mockNormalizeName,
    mockPKC,
    mockRpcServerForTests,
    mockRpcServerPKC
} from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import PKCWsServer from "../../../dist/node/rpc/src/index.js";
import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { PKCError } from "../../../dist/node/pkc-error.js";

// Issue #673. An RPC client holds no name resolvers (functions do not survive RPC), so it can not test the spelling of
// a name: it signs whatever was typed. Its RPC server has the resolvers, and refuses the record in publish(), before a
// challenge exchange starts, so the author learns at publish time and nothing reaches a community.
//
// Skipped under the RPC configuration because it starts an RPC server of its own, with a resolver it controls, and must
// not depend on the shared test server.
describeSkipIfRpc("An RPC client publishing an author.name that is not in normalized form", () => {
    let rpcServer: Awaited<ReturnType<typeof PKCWsServer.PKCWsServer>>;
    let clientPkc: PKC;
    const rpcPort = 13681; // unique, so it does not collide with the shared test server or other suites

    beforeAll(async () => {
        rpcServer = await PKCWsServer.PKCWsServer({ port: rpcPort });
        const serverPkc = await mockRpcServerPKC({
            nameResolvers: [createMockNameResolver({ includeDefaultRecords: true, normalize: mockNormalizeName })]
        });
        // @ts-expect-error — accessing private method for test setup (same pattern as test/server/pkc-ws-server.js)
        rpcServer._initPKC(serverPkc);
        mockRpcServerForTests(rpcServer);
        clientPkc = await mockPKC({ pkcRpcClientsOptions: [`ws://localhost:${rpcPort}`] });
    });

    afterAll(async () => {
        await clientPkc?.destroy();
        await rpcServer?.destroy();
    });

    for (const [label, name] of [
        ["an ASCII capital", "Plebbit.bso"],
        ["a soft hyphen", "pleb­bit.bso"]
    ]) {
        it(`is accepted at creation and refused by the server at publish, with ${label}`, async () => {
            expect(clientPkc.nameResolvers).to.be.undefined;
            const comment = await clientPkc.createComment({
                author: { name },
                signer: signers[3],
                title: `rpc name-not-normalized ${Date.now()}`,
                content: "content",
                communityAddress: signers[0].address
            });
            // The client could not test the spelling, so it signed what was typed
            expect(comment.author.name).to.equal(name);

            const challengeRequests: unknown[] = [];
            comment.on("challengerequest", (request) => challengeRequests.push(request));
            const errored = new Promise<PKCError>((resolve) => comment.once("error", (error) => resolve(error as PKCError)));
            // The server reports a failed publish as an error event of the subscription; publish() itself may also reject
            const publishRejection: Promise<PKCError | undefined> = comment.publish().then(
                (): undefined => undefined,
                (error: PKCError) => error
            );

            const error = (await publishRejection) ?? (await errored);
            expect(error.code).to.equal("ERR_AUTHOR_NAME_NOT_NORMALIZED");
            expect(error.details).to.deep.include({ authorName: name, normalizedName: mockNormalizeName({ name }) });
            // Refused before the exchange: no challenge request was sent to the community
            expect(challengeRequests).to.deep.equal([]);
            expect(comment.publishingState).to.not.equal("succeeded");
            await comment.stop();
        });
    }
});
