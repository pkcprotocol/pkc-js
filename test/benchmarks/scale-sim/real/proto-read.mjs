// A remote reader of a board written by proto-build.mjs (issue #763): times each action a client performs, through a
// second Kubo node that reaches the host only over the latency proxy. Every sample uses a target the reader has not
// fetched before, so each time is a cold load.
//
//   node proto-read.mjs <reader api port> <board.json> [samples per action, default 12]
import { readFileSync } from "node:fs";
import { create as createKubo } from "@pkcprotocol/kubo-rpc-client";
import { kuboPids, startPhase } from "./meter.mjs";
import { readPageAt } from "./paged-list.mjs";

const [apiPort, boardFile, samplesArg] = process.argv.slice(2);
const SAMPLES = Number(samplesArg ?? 12);
const board = JSON.parse(readFileSync(boardFile, "utf8"));
const kubo = createKubo({ url: `http://127.0.0.1:${apiPort}/api/v0` });

let fetched = 0;
let fetchedBytes = 0;
async function cat(path) {
    const chunks = [];
    for await (const chunk of kubo.cat(path)) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    fetched++;
    fetchedBytes += bytes.length;
    return bytes;
}
const json = async (path) => JSON.parse((await cat(path)).toString());

const pageAt = (indexRoot, pageNumber) => readPageAt(indexRoot, pageNumber, json);
// A page's posts or replies with their updates, all at once
const loadEntries = (page, limit = 50) =>
    Promise.all(page.comments.slice(0, limit).flatMap((entry) => [cat(entry.cid), cat(entry.updateCid)]));

const endPhase = startPhase("reader actions, new design", kuboPids());
const record = await json(board.recordCid); // warm: every action below starts from a loaded record
const hotIndex = record.posts.pageIndexCids.hot;

let megaScreen = 0;
const next = { post: 0, reply: 0, mega: 0, author: 0, page: 1 };
let nextPlain = 0;
let nextWithReplies = 0;
// a post's update sits in the folder of the age bucket the post is in
const bucketCidOf = (postCid) => board.bucketCids[board.samples.bucketOf[postCid]];
const postUpdate = (postCid) => json(`${bucketCidOf(postCid)}/${postCid}/update`); // a client coming from a page already has this
const actions = {
    "one block: a comment by its cid": async () => {
        await cat(board.samples.posts[next.post++]);
    },
    "three blocks in a row: three comments by cid": async () => {
        for (let i = 0; i < 3; i++) await cat(board.samples.posts[next.post++]);
    },
    "front page: the community record": async () => {
        await cat(board.recordCids[nextPlain++]);
    },
    "a later page of a sort, with its posts": async () => {
        const page = await pageAt(hotIndex, Math.min(board.hotPages - 1, 3 + next.page++ * 7));
        await loadEntries(page);
    },
    "open a thread: index, then first page, then its replies": async () => {
        const update = await postUpdate(board.samples.posts[next.post++]);
        const start = performance.now();
        const page = await pageAt(update.replies.pageIndexCids.best, 0);
        await loadEntries(page);
        return start;
    },
    "prefetch the first replies of 10 posts at once": async () => {
        const updates = await Promise.all(Array.from({ length: 10 }, () => postUpdate(board.samples.posts[next.post++])));
        const start = performance.now();
        await Promise.all(updates.map(async (update) => loadEntries(await pageAt(update.replies.pageIndexCids.best, 0))));
        return start;
    },
    "direct link to a reply: the reply and its update": async () => {
        const { cid, postCid } = board.samples.replies[next.reply++];
        await Promise.all([cat(cid), cat(`${bucketCidOf(postCid)}/${postCid}/replies/${cid}`)]);
    },
    "a post by its cid, with its update": async () => {
        const postCid = board.samples.posts[next.post++];
        await Promise.all([cat(postCid), cat(`${bucketCidOf(postCid)}/${postCid}/update`)]);
    },
    "an author's record": async () => {
        await cat(`${board.authorsCid}/${board.samples.authors[next.author++]}`);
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
        const page = await pageAt(update.replies.pageIndexCids.best, megaScreen++ * 3); // a different part each time
        await loadEntries(page);
        return start;
    };
    actions[`direct link to a reply in the ${label}`] = async () => {
        const { cid, postCid } = board.samples[kind + "Replies"][nextReply++];
        await Promise.all([cat(cid), cat(`${bucketCidOf(postCid)}/${postCid}/replies/${cid}`)]);
    };
}

const results = {};
for (const [name, run] of Object.entries(actions)) {
    const times = [];
    const blocks = [];
    const bytes = [];
    for (let i = 0; i < SAMPLES; i++) {
        const before = { fetched, fetchedBytes };
        const begin = performance.now();
        const startedLater = await run();
        times.push(performance.now() - (startedLater ?? begin));
        blocks.push(fetched - before.fetched);
        bytes.push(fetchedBytes - before.fetchedBytes);
    }
    times.sort((a, b) => a - b);
    results[name] = {
        medianMs: Math.round(times[times.length >> 1]),
        p90Ms: Math.round(times[Math.floor(times.length * 0.9)]),
        fetches: Math.round(blocks.reduce((a, b) => a + b, 0) / blocks.length),
        kilobytes: Math.round(bytes.reduce((a, b) => a + b, 0) / bytes.length / 1024)
    };
}
console.log(
    JSON.stringify(
        {
            comments: board.comments,
            posts: board.posts,
            folderFanout: board.folderFanout,
            indexFanout: board.indexFanout,
            recordBytes: board.recordBytes,
            results,
            usage: endPhase()
        },
        null,
        1
    )
);
process.exit(0);
