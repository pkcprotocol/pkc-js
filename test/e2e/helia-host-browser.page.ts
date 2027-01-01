// What runs in each Chromium page of helia-host-browser.e2e.test.ts (issue #708), bundled by that test with pkc-js's
// browser build. One page is one reader: a libp2p-js node of its own with the options an app has, which finds the host
// through the router and nowhere else.
import PKC from "../../dist/browser/index.js";
import type { RemoteCommunity } from "../../dist/browser/community/remote-community.js";

type BrowserPKC = Awaited<ReturnType<typeof PKC>>;

const clientKey = "e2e-browser-reader";

const withTimeout = <T>(promise: Promise<T>, label: string, timeoutMs: number): Promise<T> =>
    Promise.race([
        promise,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs))
    ]);

// Resolves once the predicate holds, checked now and on each update
const updatedUntil = (instance: { on(event: "update", listener: () => void): unknown }, predicate: () => boolean) =>
    new Promise<void>((resolve) => {
        if (predicate()) return resolve();
        instance.on("update", () => {
            if (predicate()) resolve();
        });
    });

let pkc: BrowserPKC | undefined;
const errors: string[] = [];

const started = () => {
    if (!pkc) throw new Error("start() was not called");
    return pkc;
};

const e2eReader = {
    async start({ router }: { router: string }) {
        pkc = await PKC({
            kuboRpcClientsOptions: [],
            pubsubKuboRpcClientsOptions: [],
            // The default connection gater and dialer, as an app has them
            libp2pJsClientsOptions: [{ key: clientKey }],
            httpRoutersOptions: [router],
            resolveAuthorNames: false,
            updateInterval: 500
        });
        pkc.on("error", (error: Error & { code?: string }) => errors.push(String(error?.code ?? error?.message ?? error)));
    },

    // The community's record, once its first page of posts has every one of these posts
    async loadCommunity({ address, untilPostCids, timeoutMs }: { address: string; untilPostCids: string[]; timeoutMs: number }) {
        const community = (await started().createCommunity({ address })) as RemoteCommunity;
        const postCids = () => {
            const pages = community.posts.pages;
            const page = pages?.hot ?? Object.values(pages ?? {})[0];
            return (page?.comments ?? []).map((comment) => comment.cid);
        };
        const loaded = updatedUntil(
            community,
            () => typeof community.updatedAt === "number" && untilPostCids.every((cid) => postCids().includes(cid))
        );
        await community.update();
        try {
            await withTimeout(loaded, `the community with posts ${untilPostCids.join(", ")}, has ${postCids().join(", ")}`, timeoutMs);
            return { title: community.title, updatedAt: community.updatedAt, postCids: postCids() };
        } finally {
            await community.stop();
        }
    },

    // A comment with the community's update of it
    async loadComment({ cid, timeoutMs }: { cid: string; timeoutMs: number }) {
        const comment = await started().createComment({ cid });
        const loaded = updatedUntil(comment, () => typeof comment.updatedAt === "number" && typeof comment.timestamp === "number");
        await comment.update();
        try {
            await withTimeout(loaded, `comment ${cid}`, timeoutMs);
            return { title: comment.title, content: comment.content, authorAddress: comment.author.address, updatedAt: comment.updatedAt };
        } finally {
            await comment.stop();
        }
    },

    // From publish() to the community's verdict, answering the one challenge it sends
    async publishPost({
        address,
        title,
        content,
        answer,
        timeoutMs
    }: {
        address: string;
        title: string;
        content: string;
        answer: string;
        timeoutMs: number;
    }) {
        const signer = await started().createSigner();
        const post = await started().createComment({ communityAddress: address, signer, title, content });
        const challenges: { type?: string; challenge: string }[] = [];
        post.on("challenge", (challengeMessage) => {
            challenges.push(...Object.values(challengeMessage.challenges).map(({ type, challenge }) => ({ type, challenge })));
            post.publishChallengeAnswers({ challengeAnswers: { "0": answer } }).catch((error: Error) => errors.push(String(error)));
        });
        const verdict = new Promise<{ challengeSuccess: boolean; challengeErrors?: Record<string, string>; reason?: string }>((resolve) =>
            post.once("challengeverification", ({ challengeSuccess, challengeErrors, reason }) =>
                resolve({ challengeSuccess, challengeErrors, reason })
            )
        );
        await post.publish();
        try {
            return {
                ...(await withTimeout(verdict, "the community's verdict", timeoutMs)),
                challenges,
                cid: post.cid,
                authorAddress: signer.address
            };
        } finally {
            await post.stop();
        }
    },

    // The addresses of the node's open connections, as it dialed them
    connections: async () =>
        started()
            .clients.libp2pJsClients[clientKey].heliaNode.libp2p.getConnections()
            .map((connection) => String(connection.remoteAddr)),

    errors: async () => errors
};

export type E2eReader = typeof e2eReader;

declare global {
    // eslint-disable-next-line no-var
    var e2eReader: E2eReader | undefined;
}

globalThis.e2eReader = e2eReader;
