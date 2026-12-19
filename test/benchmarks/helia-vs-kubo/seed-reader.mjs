// A process holding several readers of seed-bench.mjs (issue #708). Each reader is a PKC with its own libp2p-js node
// and an empty cache, finding the host only through the bench's router. Commands on stdin, one JSON reply each:
//   {"cmd":"publish","community":"<address>","count":n}   publishes n posts from this process's first reader
//   {"cmd":"load","community":"<address>","posts":n}       every reader, at once: loads the community, then the first n
//                                                          posts of its first page, each with its CommentUpdate
//   {"cmd":"stop"}
import { randomUUID } from "node:crypto";
import PKC from "../../../dist/node/index.js";
import { onStdinMessages, send } from "./common.mjs";

const router = process.env.BENCH_ROUTER;
const readerCount = Number(process.env.BENCH_READERS_IN_PROCESS || 1);
const timeoutMs = Number(process.env.BENCH_READER_TIMEOUT_MS || 300_000);

const makePkc = async () => {
    const pkc = await PKC({
        kuboRpcClientsOptions: [],
        pubsubKuboRpcClientsOptions: [],
        libp2pJsClientsOptions: [
            { key: `seed-reader-${randomUUID()}`, libp2pOptions: { connectionGater: { denyDialMultiaddr: async () => false } } }
        ],
        httpRoutersOptions: [router],
        dataPath: undefined,
        resolveAuthorNames: false,
        updateInterval: 500
    });
    // A reader's errors are reported, never thrown: an unhandled PKC error event would end the process (#712)
    pkc.on("error", () => {});
    return pkc;
};

const withTimeout = (promise, label) =>
    Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs))
    ]);

const firstUpdate = (instance, predicate) =>
    new Promise((resolve) => {
        const listener = () => {
            if (predicate()) {
                instance.removeListener("update", listener);
                resolve();
            }
        };
        instance.on("update", listener);
    });

async function loadAsOneReader(pkc, address, postCount) {
    const t0 = performance.now();
    const community = await pkc.createCommunity({ address });
    const loaded = firstUpdate(community, () => typeof community.updatedAt === "number");
    await community.update();
    await withTimeout(loaded, "community load");
    const communityMs = performance.now() - t0;
    const page = community.posts.pages?.hot ?? Object.values(community.posts.pages ?? {})[0];
    const comments = (page?.comments ?? []).slice(0, postCount);
    await community.stop();
    await Promise.all(
        comments.map(async (pageComment) => {
            const comment = await pkc.createComment({ cid: pageComment.cid });
            const updated = firstUpdate(comment, () => typeof comment.updatedAt === "number" && typeof comment.title === "string");
            await comment.update();
            await withTimeout(updated, "post");
            await comment.stop();
        })
    );
    return { communityMs, totalMs: performance.now() - t0, posts: comments.length };
}

const readers = [];
for (let i = 0; i < readerCount; i++) readers.push(await makePkc());

onStdinMessages(async (message) => {
    try {
        if (message.cmd === "publish") {
            const pkc = readers[0];
            const signer = await pkc.createSigner();
            let published = 0;
            try {
                for (let i = 0; i < message.count; i++) {
                    const post = await pkc.createComment({
                        communityAddress: message.community,
                        signer,
                        title: `seed post ${i} ${randomUUID()}`,
                        content: `seed content ${randomUUID()}`
                    });
                    const verified = new Promise((resolve) => post.once("challengeverification", resolve));
                    await post.publish();
                    const verification = await withTimeout(verified, "challengeverification");
                    if (verification.challengeSuccess) published++;
                    await post.stop();
                }
            } catch (error) {
                return send({ published, error: String(error?.stack ?? error) });
            }
            send({ published });
        }
        if (message.cmd === "load") {
            const results = await Promise.all(
                readers.map((pkc) =>
                    loadAsOneReader(pkc, message.community, message.posts).catch((error) => ({ error: String(error?.message ?? error) }))
                )
            );
            send({ loaded: true, results });
        }
        if (message.cmd === "stop") {
            await Promise.all(readers.map((pkc) => pkc.destroy()));
            process.exit(0);
        }
    } catch (error) {
        send({ error: String(error?.stack ?? error) });
    }
});
send({ ready: true });
