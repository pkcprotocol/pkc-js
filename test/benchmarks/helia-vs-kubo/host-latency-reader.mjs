// A reader of host-latency-bench.mjs, in its own process: one PKC with its own libp2p-js node, no dataPath, finding
// the host only through the bench's router (issue #708). Commands on stdin, one JSON reply per command:
//   {"cmd":"publish","communities":[...],"count":n}  publishes n posts, round robin; for each, the time from publish()
//                                                    to its challengeverification, and from there to the reader's
//                                                    first CommentUpdate of it
//   {"cmd":"serve","communities":[...],"postsPerCommunity":n}  on a fresh node: loads each community and the first
//                                                    n posts of its page with their CommentUpdates
//   {"cmd":"stop"}
import { randomUUID } from "node:crypto";
import PKC from "../../../dist/node/index.js";
import { onStdinMessages, send } from "./common.mjs";

const router = process.env.BENCH_ROUTER;
const timeoutMs = Number(process.env.BENCH_READER_TIMEOUT_MS || 300_000);

const makePkc = async () => {
    const pkc = await PKC({
        kuboRpcClientsOptions: [],
        pubsubKuboRpcClientsOptions: [],
        libp2pJsClientsOptions: [
            { key: `bench-reader-${randomUUID()}`, libp2pOptions: { connectionGater: { denyDialMultiaddr: async () => false } } }
        ],
        httpRoutersOptions: [router],
        dataPath: undefined,
        resolveAuthorNames: false,
        updateInterval: 500
    });
    // A reader's errors are its own business here: an unhandled PKC error event would end the process (#712)
    pkc.on("error", () => {});
    return pkc;
};

const withTimeout = (promise, label) =>
    Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs))
    ]);

const waitFor = (emitter, event, predicate) =>
    new Promise((resolve) => {
        const listener = (...args) => {
            if (predicate(...args)) {
                emitter.removeListener(event, listener);
                resolve(args[0]);
            }
        };
        emitter.on(event, listener);
    });

let pkc;
let signer;

onStdinMessages(async (message) => {
    try {
        if (message.cmd === "publish") {
            pkc ??= await makePkc();
            signer ??= await pkc.createSigner();
            const results = [];
            for (let i = 0; i < message.count; i++) {
                const communityAddress = message.communities[i % message.communities.length];
                const post = await pkc.createComment({
                    communityAddress,
                    signer,
                    title: `bench post ${randomUUID()}`,
                    content: `bench content ${randomUUID()}`
                });
                const verified = waitFor(post, "challengeverification", () => true);
                const t0 = performance.now();
                await post.publish();
                const verification = await withTimeout(verified, "challengeverification");
                const verifiedMs = performance.now() - t0;
                if (!verification.challengeSuccess) {
                    results.push({
                        verifiedMs,
                        error: `challenge failed: ${JSON.stringify(verification.challengeErrors ?? verification.reason)}`
                    });
                    continue;
                }
                if (!message.withUpdate) {
                    results.push({ verifiedMs });
                    continue;
                }
                // The verification carries a first CommentUpdate already: wait for a newer one, which the reader can only
                // have fetched from a record the host published after the post (benchmark 4)
                const verifiedUpdatedAt = post.updatedAt ?? verification.commentUpdate?.updatedAt ?? 0;
                const t1 = performance.now();
                const updated = waitFor(post, "update", () => typeof post.updatedAt === "number" && post.updatedAt > verifiedUpdatedAt);
                await post.update();
                await withTimeout(updated, "first CommentUpdate");
                const updateMs = performance.now() - t1;
                await post.stop();
                results.push({ verifiedMs, updateMs });
            }
            send({ published: true, results });
        }
        if (message.cmd === "serve") {
            // A fresh node every time: nothing cached, every block comes from the host
            const servePkc = await makePkc();
            const results = [];
            try {
                for (const address of message.communities) {
                    const t0 = performance.now();
                    const community = await servePkc.createCommunity({ address });
                    const loaded = waitFor(community, "update", () => typeof community.updatedAt === "number");
                    await community.update();
                    await withTimeout(loaded, "community load");
                    const loadMs = performance.now() - t0;
                    const page = community.posts.pages?.hot ?? Object.values(community.posts.pages ?? {})[0];
                    const comments = (page?.comments ?? []).slice(0, message.postsPerCommunity);
                    await community.stop();
                    const t1 = performance.now();
                    await Promise.all(
                        comments.map(async (pageComment) => {
                            const comment = await servePkc.createComment({ cid: pageComment.cid });
                            const updated = waitFor(comment, "update", () => typeof comment.updatedAt === "number");
                            await comment.update();
                            await withTimeout(updated, "post CommentUpdate");
                            await comment.stop();
                        })
                    );
                    results.push({ loadMs, posts: comments.length, postsMs: performance.now() - t1 });
                }
            } finally {
                await servePkc.destroy();
            }
            send({ served: true, results });
        }
        if (message.cmd === "stop") {
            await pkc?.destroy();
            process.exit(0);
        }
    } catch (error) {
        send({ error: String(error?.stack ?? error) });
    }
});
send({ ready: true });
