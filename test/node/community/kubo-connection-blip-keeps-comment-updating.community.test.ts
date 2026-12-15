import { it, expect, afterEach } from "vitest";
import { createServer, connect, type Server, type Socket } from "node:net";
import { createSubWithNoChallenge, mockPKC, publishRandomPost, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { PKCError } from "../../../dist/node/pkc-error.js";

// Issue #584. A local community's cycle failed on one Kubo RPC request that could not connect (undici's
// UND_ERR_CONNECT_TIMEOUT, a `TypeError: fetch failed` with no code), and every comment updating through that community
// on the same PKC stopped for good: the community retries on its next cycle, the comments never did.
//
// The PKC reaches Kubo through a TCP proxy the test takes down, so the failure is a real connect failure on the Kubo RPC
// origin, as in the CI run, and not a thrown mock.
//
// RPC skipped: the test needs the PKC's own Kubo RPC client to point at the proxy, and an RPC client has no Kubo client.

// Below every OS's ephemeral port range, so nothing else is handed the port while the proxy is down (see #693)
const PROXY_PORTS = { first: 23000, count: 1000 };

class KuboProxy {
    port = 0;
    private server?: Server;
    private readonly sockets = new Set<Socket>();

    async up() {
        for (let attempt = 1; ; attempt++) {
            const port = this.port || PROXY_PORTS.first + Math.floor(Math.random() * PROXY_PORTS.count);
            const server = createServer((client) => {
                const upstream = connect({ host: "127.0.0.1", port: 15001 });
                for (const socket of [client, upstream]) {
                    this.sockets.add(socket);
                    socket.on("close", () => this.sockets.delete(socket));
                    socket.on("error", () => {});
                }
                client.pipe(upstream).pipe(client);
                client.on("close", () => upstream.destroy());
                upstream.on("close", () => client.destroy());
            });
            try {
                await new Promise<void>((resolve, reject) => {
                    server.once("error", reject);
                    server.listen(port, "127.0.0.1", () => resolve());
                });
                this.server = server;
                this.port = port;
                return;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (this.port || attempt >= 50 || (code !== "EADDRINUSE" && code !== "EACCES")) throw error;
            }
        }
    }

    // New connections are refused, open ones are cut
    async down() {
        const server = this.server;
        this.server = undefined;
        if (!server) return;
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const socket of this.sockets) socket.destroy();
        await closed;
    }
}

describeSkipIfRpc("a Kubo RPC connection failure in a local community's cycle", () => {
    const proxy = new KuboProxy();
    let pkc: PKC | undefined;
    let watcherPKC: PKC | undefined;
    let community: LocalCommunity | undefined;

    afterEach(async () => {
        await proxy.up().catch(() => {});
        await watcherPKC?.destroy().catch(() => {});
        await community?.delete().catch(() => {});
        await pkc?.destroy().catch(() => {});
        await proxy.down();
    });

    it("does not stop a comment that is updating through that community", async () => {
        await proxy.up();
        pkc = await mockPKC({ kuboRpcClientsOptions: [`http://127.0.0.1:${proxy.port}/api/v0`], httpRoutersOptions: [] });
        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community!.updatedAt === "number" });

        // A second PKC of the same process and data path follows the community, as an app next to the node does. Its
        // instance of the community mirrors the started one, and its states with it
        watcherPKC = await mockPKC({ kuboRpcClientsOptions: [`http://127.0.0.1:${proxy.port}/api/v0`], httpRoutersOptions: [] });

        const post = await publishRandomPost({ communityAddress: community.address, pkc });
        const comment = await watcherPKC.createComment({ cid: post.cid! });
        const commentErrors: (PKCError | Error)[] = [];
        comment.on("error", (error) => commentErrors.push(error));
        await comment.update();
        await resolveWhenConditionIsTrue({ toUpdate: comment, predicate: async () => typeof comment.updatedAt === "number" });

        // Kubo cannot be reached while the next cycle runs
        const communityErrors: (PKCError | Error)[] = [];
        const onCommunityError = (error: PKCError | Error) => communityErrors.push(error);
        community.on("error", onCommunityError);
        const startedStates: string[] = [];
        community.on("startedstatechange", (state) => startedStates.push(state));
        const commentUpdatingStates: string[] = [];
        comment.on("updatingstatechange", (state) => commentUpdatingStates.push(state));
        await proxy.down();
        community._dbHandler.forceUpdateOnAllCommentsWithCid([post.cid!]);
        // The row is flagged past the write path, so nothing has asked for a cycle: ask as a write does (issue #643)
        community._communityUpdateTrigger = true;
        await expect.poll(() => communityErrors.length, { timeout: 60_000, interval: 100 }).to.be.greaterThan(0);
        community.off("error", onCommunityError);
        expect((communityErrors[0] as PKCError).code).to.equal("ERR_KUBO_RPC_CONNECTION_FAILED");
        expect((communityErrors[0] as PKCError).details?.retriableError).to.equal(true);
        expect(startedStates, "the community reported a blip it retries as a failure").to.include("waiting-retry");
        await proxy.up();

        // The community writes a newer CommentUpdate of the post once Kubo is back, and the comment takes it
        const updatedAtBefore = comment.updatedAt!;
        await new Promise((resolve) => setTimeout(resolve, 1100)); // updatedAt is in seconds
        community._dbHandler.forceUpdateOnAllCommentsWithCid([post.cid!]);
        // The row is flagged past the write path, so nothing has asked for a cycle: ask as a write does (issue #643)
        community._communityUpdateTrigger = true;
        await expect
            .poll(() => ({ updatingState: comment.updatingState, newer: (comment.updatedAt ?? 0) > updatedAtBefore }), {
                timeout: 60_000,
                interval: 100
            })
            .toEqual({ updatingState: expect.not.stringMatching(/^failed$/), newer: true });
        expect(comment.state, "the comment stopped updating").to.equal("updating");
        expect(startedStates, "the community reported a blip it retries as a failure").not.to.include("failed");
        expect(commentUpdatingStates, "the comment reported its community's blip as a failure").not.to.include("failed");
        expect(
            commentErrors.map((error) => (error as PKCError).code ?? error.message),
            "the comment reported a transient Kubo failure as its own"
        ).to.deep.equal([]);
        await comment.stop();
    });
});
