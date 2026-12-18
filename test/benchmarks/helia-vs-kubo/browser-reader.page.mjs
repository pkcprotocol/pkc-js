// What runs in each Chromium page of seed-bench.mjs's browser readers (issue #708), bundled by browser-readers.mjs with
// pkc-js's browser build. One page is one reader: its own libp2p-js node, and an empty cache, as each page is in a browser
// context of its own.
import PKC from "../../../dist/browser/index.js";

const withTimeout = (promise, label, timeoutMs) =>
    Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs))
    ]);

const firstUpdate = (instance, predicate) =>
    new Promise((resolve) => {
        const listener = () => {
            if (!predicate()) return;
            instance.removeListener("update", listener);
            resolve();
        };
        instance.on("update", listener);
    });

let pkc;
const errors = [];

globalThis.benchReader = {
    async start({ router }) {
        pkc = await PKC({
            kuboRpcClientsOptions: [],
            pubsubKuboRpcClientsOptions: [],
            // The default connection gater and dialer, as an app has them
            libp2pJsClientsOptions: [{ key: "browser-reader" }],
            httpRoutersOptions: [router],
            resolveAuthorNames: false,
            updateInterval: 500
        });
        pkc.on("error", (error) => errors.push(String(error?.code ?? error?.message ?? error)));
    },

    // The community, then the first posts of its first page, each with its CommentUpdate: as seed-reader.mjs does
    async load({ address, posts, timeoutMs }) {
        const t0 = performance.now();
        const community = await pkc.createCommunity({ address });
        const loaded = firstUpdate(community, () => typeof community.updatedAt === "number");
        await community.update();
        await withTimeout(loaded, "community load", timeoutMs);
        const communityMs = performance.now() - t0;
        const page = community.posts.pages?.hot ?? Object.values(community.posts.pages ?? {})[0];
        const comments = (page?.comments ?? []).slice(0, posts);
        await community.stop();
        await Promise.all(
            comments.map(async (pageComment) => {
                const comment = await pkc.createComment({ cid: pageComment.cid });
                const updated = firstUpdate(comment, () => typeof comment.updatedAt === "number" && typeof comment.title === "string");
                await comment.update();
                await withTimeout(updated, "post", timeoutMs);
                await comment.stop();
            })
        );
        const { libp2p } = pkc.clients.libp2pJsClients["browser-reader"].heliaNode;
        const transports = [
            ...new Set(libp2p.getConnections().map(({ remoteAddr }) => (String(remoteAddr).includes("/tls/") ? "wss" : String(remoteAddr))))
        ];
        return { communityMs, totalMs: performance.now() - t0, posts: comments.length, transports };
    },

    // From publish() to the community's answer, through the challenge exchange
    async publish({ address, timeoutMs }) {
        const post = await pkc.createComment({
            communityAddress: address,
            signer: await pkc.createSigner(),
            title: `browser post ${crypto.randomUUID()}`,
            content: "from a browser"
        });
        const answered = new Promise((resolve) => post.once("challengeverification", resolve));
        const t0 = performance.now();
        await post.publish();
        const { challengeSuccess } = await withTimeout(answered, "challengeverification", timeoutMs);
        const publishMs = performance.now() - t0;
        await post.stop();
        if (!challengeSuccess) throw new Error("the community refused the post");
        return { publishMs };
    },

    errors: () => errors
};
