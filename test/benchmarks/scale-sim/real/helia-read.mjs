// The remote reader as a Helia node in this process (issue #763), to see what a client that keeps one bitswap session
// open pays per fetch, against the Kubo RPC reader of proto-read.mjs, which starts a session for every `cat`.
//
//   node helia-read.mjs <host multiaddr through the proxy> <board.json> [samples per action, default 12]
// Runs on whichever @helia/bitswap build is installed (see use-patched-bitswap.sh).
import { readFileSync } from "node:fs";
import { createHeliaLight } from "helia";
import { withLibp2p } from "@helia/libp2p";
import { withBitswap } from "@helia/bitswap";
import { unixfs } from "@helia/unixfs";
import { tcp } from "@libp2p/tcp";
import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@libp2p/yamux";
import { identify } from "@libp2p/identify";
import { multiaddr } from "@multiformats/multiaddr";
import { CID } from "multiformats/cid";
import { readPageAt } from "./paged-list.mjs";

const [hostAddress, boardFile, samplesArg] = process.argv.slice(2);
const SAMPLES = Number(samplesArg ?? 12);
const board = JSON.parse(readFileSync(boardFile, "utf8"));
const host = multiaddr(hostAddress);

const helia = withBitswap(
    withLibp2p(createHeliaLight(), {
        addresses: { listen: [] },
        transports: [tcp()],
        connectionEncrypters: [noise()],
        streamMuxers: [yamux()],
        peerDiscovery: [],
        services: { identify: identify() }
    })
);
await helia.start();
await helia.libp2p.dial(host);

const readAll = async (source) => {
    const chunks = [];
    for await (const chunk of source) chunks.push(chunk);
    return Buffer.concat(chunks);
};
// a reader over a blockstore (the node's own, or a session of it)
const readerOver = (blockstore) => {
    const fs = unixfs({ blockstore });
    const cat = (cid, path) => readAll(fs.cat(CID.parse(cid), path ? { path } : {}));
    const json = async (cid, path) => JSON.parse((await cat(cid, path)).toString());
    return { cat, json };
};
const newSession = () => helia.blockstore.createSession(CID.parse(board.recordCid), { providers: [host] });

const next = { post: 0, reply: 0, mega: 0, author: 0, page: 1 };
let megaScreen = 0;
let bytesRead = 0;
const reader = readerOver(newSession()); // one session for the whole run: a kept session, a new one per action and none measure the same
const cat = async (cid, path) => {
    const bytes = await reader.cat(cid, path);
    bytesRead += bytes.length;
    return bytes;
};
const json = async (cid, path) => JSON.parse((await cat(cid, path)).toString());
const loadEntries = (page, limit = 50) =>
    Promise.all(page.comments.slice(0, limit).flatMap((entry) => [cat(entry.cid), cat(entry.updateCid)]));
// a post's update sits in the folder of the age bucket the post is in
const bucketCidOf = (postCid) => board.bucketCids[board.samples.bucketOf[postCid]];
const postUpdate = (postCid) => json(bucketCidOf(postCid), `${postCid}/update`); // a client coming from a page already has this
const firstReplies = async (update) => loadEntries(await readPageAt(update.replies.pageIndexCids.best, 0, json));

const record = await json(board.recordCid);
const hotIndex = record.posts.pageIndexCids.hot;
// each action returns the moment its timed part began, when that is later than its start
const actions = {
    "one block: a comment by its cid": async () => {
        await cat(board.samples.posts[next.post++]);
    },
    "a later page of a sort, with its posts": async () => {
        await loadEntries(await readPageAt(hotIndex, Math.min(board.hotPages - 1, 3 + next.page++ * 7), json));
    },
    "open a thread: index, then first page, then its replies": async () => {
        const update = await postUpdate(board.samples.posts[next.post++]);
        const start = performance.now();
        await firstReplies(update);
        return start;
    },
    "prefetch the first replies of 10 posts at once": async () => {
        const updates = await Promise.all(Array.from({ length: 10 }, () => postUpdate(board.samples.posts[next.post++])));
        const start = performance.now();
        await Promise.all(updates.map(firstReplies));
        return start;
    },
    "direct link to a reply: the reply and its update": async () => {
        const { cid, postCid } = board.samples.replies[next.reply++];
        await Promise.all([cat(cid), cat(bucketCidOf(postCid), `${postCid}/replies/${cid}`)]);
    },
    "a post by its cid, with its update": async () => {
        const postCid = board.samples.posts[next.post++];
        await Promise.all([cat(postCid), cat(bucketCidOf(postCid), `${postCid}/update`)]);
    },
    "an author's record": async () => {
        await cat(board.authorsCid, board.samples.authors[next.author++]);
    }
};
// The three ways a post's update can name its thread's replies (issue #763), on threads of three pages or more, each
// sample on a thread this reader has not opened: A = the index only, B = the index and the first page, C = the first
// page, which names the index of the pages after it.
let nextLong = 0;
const firstPageOfShape = {
    A: async (update) => {
        let node = await json(update.replies.pageIndexCids.best);
        while (!node.comments) node = await json(node.pages[0]);
        return node;
    },
    B: (update) => json(update.replies.firstPageCids.best),
    C: (update) => json(update.replies.pageCids.best)
};
const secondPageOfShape = {
    A: (update) => readPageAt(update.replies.pageIndexCids.best, 1, json),
    B: (update) => readPageAt(update.replies.pageIndexCids.best, 1, json),
    C: (update, first) => readPageAt(first.restIndexCid, 0, json)
};
for (const shape of board.shapes) {
    actions[`shape ${shape}: open a thread, first page of replies`] = async () => {
        const update = await postUpdate(board.samples.longPosts[nextLong++]);
        const start = performance.now();
        await loadEntries(await firstPageOfShape[shape](update));
        return start;
    };
    actions[`shape ${shape}: open a thread and scroll to its second page`] = async () => {
        const update = await postUpdate(board.samples.longPosts[nextLong++]);
        const start = performance.now();
        const first = await firstPageOfShape[shape](update);
        await loadEntries(first);
        await loadEntries(await secondPageOfShape[shape](update, first));
        return start;
    };
}
// the two huge threads: "mega" is flat (every reply answers the post), "game" is a tree like a game thread
for (const [kind, label] of [
    ["mega", `${board.megaReplies}-reply thread`],
    ["game", `${board.gameReplies}-reply game thread`]
]) {
    if (!board.samples[kind + "PostCid"]) continue;
    let megaScreen = 0;
    let nextReply = 0;
    actions[`open the ${label}: first screen`] = async () => {
        const update = await postUpdate(board.samples[kind + "PostCid"]);
        const start = performance.now();
        await loadEntries(await readPageAt(update.replies.pageIndexCids.best, megaScreen++ * 3, json));
        return start;
    };
    actions[`direct link to a reply in the ${label}`] = async () => {
        const { cid, postCid } = board.samples[kind + "Replies"][nextReply++];
        await Promise.all([cat(cid), cat(bucketCidOf(postCid), `${postCid}/replies/${cid}`)]);
    };
}

const results = {};
for (const [name, run] of Object.entries(actions)) {
    const times = [];
    const bytes = [];
    for (let i = 0; i < SAMPLES; i++) {
        const bytesBefore = bytesRead;
        const begin = performance.now();
        const startedLater = await run();
        times.push(performance.now() - (startedLater ?? begin));
        bytes.push(bytesRead - bytesBefore);
    }
    times.sort((a, b) => a - b);
    results[name] = {
        medianMs: Math.round(times[times.length >> 1]),
        p90Ms: Math.round(times[Math.floor(times.length * 0.9)]),
        kilobytes: Math.round(bytes.reduce((x, y) => x + y, 0) / bytes.length / 1024)
    };
}
const cpu = process.cpuUsage();
console.log(
    JSON.stringify(
        {
            comments: board.comments,
            results,
            cpuSeconds: Math.round((cpu.user + cpu.system) / 1e5) / 10,
            rssMB: Math.round(process.memoryUsage().rss / 1048576)
        },
        null,
        1
    )
);

await helia.stop();
process.exit(0);
