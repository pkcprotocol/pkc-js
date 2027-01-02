// A host for the record design under test (issue #763): takes a board written by proto-build.mjs and applies one
// publication at a time, writing to the real Kubo node only the blocks that changed, the way a host of this design
// would. Reports per publication: time, blocks and bytes written, MFS time, signatures, and CPU and memory of this
// process and of the daemon.
//
//   node proto-host.mjs <host api port> <board.json> [publications of each kind, default 10]
//
// What is real: every block written, the folder updates (through Kubo's MFS commands on the node's sharding config),
// and an ed25519 signature for every record a host would sign. This process keeps the lists it touches in memory, as
// a host keeps page membership in its database, and cuts again only the pages a publication touched (paged-list.mjs).
// It walks a list's pages to turn a position into a page, which a database index would do without the walk.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { create as createKubo } from "@pkcprotocol/kubo-rpc-client";
import { UnixFS } from "ipfs-unixfs";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";
import { encodeCarV1 } from "../../../../dist/node/runtime/node/community/local-community/post-updates-bucket.js";
import { createPagedLists } from "./paged-list.mjs";
import { kuboPids, startPhase } from "./meter.mjs";

const [apiPort, boardFile, countArg] = process.argv.slice(2);
const COUNT = Number(countArg ?? 10);
// How a post's update names its thread's replies: A = the index, B = the index and the first page, C = the first page,
// which names the index of the pages after it. Only the blocks of the chosen shape are written.
const SHAPE = process.env.SHAPE ?? "B";
const THREAD_BLOCKS = SHAPE === "C" ? ["firstPage"] : ["index"];
const repliesField = (best, newest) =>
    SHAPE === "A"
        ? { pageIndexCids: { best: best.root, new: newest.root } }
        : SHAPE === "B"
          ? { pageIndexCids: { best: best.root, new: newest.root }, firstPageCids: { best: best.firstPage, new: newest.firstPage } }
          : { pageCids: { best: best.firstPageWithRest, new: newest.firstPageWithRest } };
const board = JSON.parse(readFileSync(boardFile, "utf8"));
const kubo = createKubo({ url: `http://127.0.0.1:${apiPort}/api/v0` });
const text = new TextEncoder();
const { privateKey } = generateKeyPairSync("ed25519");

// ---- blocks: only those not already on the node are written ----
const known = new Set();
let batch = [];
const written = { blocks: 0, bytes: 0, signatures: 0, mfsMs: 0, mfsOps: 0 };
function fileBlock(content) {
    const bytes = dagPb.encode(dagPb.prepare({ Data: new UnixFS({ type: "file", data: content }).marshal(), Links: [] }));
    return { cid: CID.createV0(Digest.create(0x12, createHash("sha256").update(bytes).digest())), bytes };
}
async function putJson(value) {
    const { cid, bytes } = fileBlock(text.encode(JSON.stringify(value)));
    const key = cid.toString();
    if (!known.has(key)) {
        known.add(key);
        batch.push({ cid, bytes });
        written.blocks++;
        written.bytes += bytes.length;
    }
    return key;
}
async function flushBlocks() {
    if (!batch.length) return;
    const car = await encodeCarV1([batch[0].cid], batch);
    batch = [];
    for await (const _ of kubo.dag.import([car], { pinRoots: false })) void _;
}
async function getJson(path) {
    const chunks = [];
    for await (const chunk of kubo.cat(path)) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString());
}
// A record a host signs: a real ed25519 signature over its bytes, so the signing cost is in the numbers
function signed(record) {
    const { signature: _old, ...fields } = record;
    written.signatures++;
    return {
        ...fields,
        signature: {
            type: "ed25519",
            signature: sign(null, Buffer.from(JSON.stringify(fields)), privateKey).toString("base64"),
            publicKey: "L".repeat(43),
            signedPropertyNames: ["a", "b", "c", "d", "e", "f"]
        }
    };
}
const lists = createPagedLists({ putJson, pageEntries: board.pageEntries, pageMax: board.pageMax, indexFanout: board.indexFanout });
const loadList = (root) => lists.load(root, getJson, (cid) => known.add(cid));

// ---- folders live in MFS, on the node's own sharding settings ----
const MFS_ROOT = "/proto-" + Date.now();
// a post's folder sits in the bucket of its age; a post published during the run is in the youngest
const NEW_POST_BUCKET = "86400";
const bucketOf = (postCid) => board.samples.bucketOf[postCid] ?? NEW_POST_BUCKET;
const bucketPath = (postCid) => `${MFS_ROOT}/postUpdates/${bucketOf(postCid)}`;
async function mfs(run) {
    const started = performance.now();
    try {
        return await run();
    } finally {
        written.mfsMs += performance.now() - started;
        written.mfsOps++;
    }
}
async function mfsSetFile(path, cid) {
    // `files cp --force` replaces an existing entry in one command (`files rm` cannot skip its flush)
    await mfs(() => kubo.files.cp("/ipfs/" + cid, path, { parents: true, flush: false, force: true }));
}

// ---- state loaded once, outside the timed publications ----
let record = await getJson(board.recordCid);
await kubo.files.cp("/ipfs/" + board.foldersRootCid, MFS_ROOT);
const postLists = {};
const loadStarted = performance.now();
for (const [name, root] of Object.entries(record.posts.pageIndexCids)) postLists[name] = await loadList(root);
// what a host restarting on a node that has the data would read back, if it kept no page membership of its own
console.error(JSON.stringify({ loadPostListsSeconds: Math.round((performance.now() - loadStarted) / 100) / 10, lists: Object.keys(postLists).length }));
const threads = new Map(); // postCid -> { update, best, newest }
async function loadThread(postCid) {
    let thread = threads.get(postCid);
    if (!thread) {
        const update = await getJson(`${board.bucketCids[bucketOf(postCid)]}/${postCid}/update`);
        thread = {
            update,
            best: await loadList(update.replies.pageIndexCids.best),
            newest: await loadList(update.replies.pageIndexCids.new)
        };
        threads.set(postCid, thread);
    }
    return thread;
}
// the folder name proto-build.mjs gave an author (its comments carry "user <n>" as display name)
const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const authorKey = (name) => {
    const digest = createHash("sha256").update(name).digest();
    let key = "12D3KooW";
    for (let c = 0; c < 44; c++) key += base58[digest[c % 32] % 58];
    return key;
};
const authorOf = async (commentCid) => authorKey("author" + (await getJson(commentCid)).author.displayName.replace("user ", ""));

// ---- the parts of a publication ----
async function writePostUpdate(postCid, thread, { bumped }) {
    const best = await lists.write(thread.best, THREAD_BLOCKS);
    const newest = await lists.write(thread.newest, THREAD_BLOCKS);
    thread.update = signed({
        ...thread.update,
        replyCount: lists.length(thread.best),
        replies: repliesField(best, newest),
        updatedAt: thread.update.updatedAt + 1
    });
    const updateCid = await putJson(thread.update);
    await flushBlocks();
    await mfsSetFile(`${bucketPath(postCid)}/${postCid}/update`, updateCid);
    // every post list names the post's update; `active` also moves a post with a new reply to the front
    for (const [name, list] of Object.entries(postLists)) {
        const entry = { cid: postCid, updateCid };
        if (name === "active" && bumped) {
            lists.remove(list, postCid);
            lists.insertAt(list, 0, entry);
        } else lists.replace(list, postCid, entry);
        record.posts.pageIndexCids[name] = (await lists.write(list)).root;
    }
}
async function writeAuthor(key) {
    const cid = await putJson({
        postScore: 1,
        replyScore: Math.floor(Math.random() * 1e6),
        firstCommentTimestamp: 1700000000,
        lastCommentCid: "Qm" + "a".repeat(44),
        updatedAt: Date.now()
    });
    await flushBlocks();
    await mfsSetFile(`${MFS_ROOT}/authors/${key}`, cid);
}
const usedBuckets = new Set(); // buckets this run put a first post in
async function publishRecord() {
    await mfs(() => kubo.files.flush(MFS_ROOT));
    const bucketNames = [...new Set([...Object.keys(record.postUpdates), ...usedBuckets])];
    const [authors, ...buckets] = await Promise.all([
        mfs(() => kubo.files.stat(`${MFS_ROOT}/authors`)),
        ...bucketNames.map((name) => mfs(() => kubo.files.stat(`${MFS_ROOT}/postUpdates/${name}`)))
    ]);
    record = signed({
        ...record,
        postUpdates: Object.fromEntries(bucketNames.map((name, i) => [name, buckets[i].cid.toString()])),
        authors: authors.cid.toString(),
        nonce: Date.now()
    });
    await putJson(record);
    await flushBlocks();
}

// ---- publications ----
async function voteOnReply(postCid) {
    const thread = await loadThread(postCid);
    const position = Math.floor(Math.random() * lists.length(thread.best));
    const reply = lists.entryAt(thread.best, position);
    const update = signed({ ...(await getJson(reply.updateCid)), upvoteCount: Math.floor(Math.random() * 1e6) });
    const entry = { cid: reply.cid, updateCid: await putJson(update) };
    lists.remove(thread.best, reply.cid);
    lists.insertAt(thread.best, Math.max(0, position - 40), entry); // it moved up the `best` order
    lists.replace(thread.newest, reply.cid, entry);
    await flushBlocks();
    await mfsSetFile(`${bucketPath(postCid)}/${postCid}/replies/${reply.cid}`, entry.updateCid);
    await writePostUpdate(postCid, thread, { bumped: false });
    await writeAuthor(await authorOf(reply.cid));
    await publishRecord();
}
async function newReply(postCid, sequence) {
    const thread = await loadThread(postCid);
    const parent = lists.entryAt(thread.best, Math.floor(Math.random() * lists.length(thread.best)));
    const comment = signed({
        author: { displayName: "new author " + sequence },
        content: "a new reply ".repeat(40),
        parentCid: parent.cid,
        postCid,
        depth: 2,
        timestamp: Math.floor(Date.now() / 1000),
        nonce: Math.random()
    });
    const cid = await putJson(comment);
    const entry = {
        cid,
        updateCid: await putJson(signed({ cid, upvoteCount: 0, downvoteCount: 0, replyCount: 0, childCount: 0, updatedAt: 1798000200 }))
    };
    // the reply it answers counts one more reply and child, so its update is signed again
    const parentUpdate = await getJson(parent.updateCid);
    const parentEntry = {
        cid: parent.cid,
        updateCid: await putJson(
            signed({ ...parentUpdate, replyCount: parentUpdate.replyCount + 1, childCount: parentUpdate.childCount + 1, lastChildCid: cid })
        )
    };
    for (const list of [thread.best, thread.newest]) lists.replace(list, parent.cid, parentEntry);
    lists.insertAt(thread.best, Infinity, entry); // no votes yet: last in `best`
    lists.insertAt(thread.newest, 0, entry);
    await flushBlocks();
    await mfsSetFile(`${bucketPath(postCid)}/${postCid}/replies/${cid}`, entry.updateCid);
    await mfsSetFile(`${bucketPath(postCid)}/${postCid}/replies/${parent.cid}`, parentEntry.updateCid);
    await writePostUpdate(postCid, thread, { bumped: true });
    await writeAuthor(authorKey("new author " + sequence));
    await publishRecord();
}

// An author's edit or a moderator's removal of a reply: its update is signed again and keeps its place in both sorts
async function changeReply(postCid, change) {
    const thread = await loadThread(postCid);
    const reply = lists.entryAt(thread.best, Math.floor(Math.random() * lists.length(thread.best)));
    const entry = { cid: reply.cid, updateCid: await putJson(signed({ ...(await getJson(reply.updateCid)), ...change() })) };
    for (const list of [thread.best, thread.newest]) lists.replace(list, reply.cid, entry);
    await flushBlocks();
    await mfsSetFile(`${bucketPath(postCid)}/${postCid}/replies/${reply.cid}`, entry.updateCid);
    await writePostUpdate(postCid, thread, { bumped: false });
    await publishRecord();
}
const editOf = (sequence) => () => ({
    edit: signed({ content: "an edited reply ".repeat(8) + sequence, reason: "typo", timestamp: Math.floor(Date.now() / 1000), nonce: Math.random() })
});
const removalOf = () => () => ({ removed: true, reason: "rule 3", nonce: Math.random() });
// A change to a post's own update that also moves it in every post sort: a pin takes it to the front, a removal out
async function changePost(postCid, change, place) {
    const thread = await loadThread(postCid);
    thread.update = signed({ ...thread.update, ...change, updatedAt: thread.update.updatedAt + 1 });
    const updateCid = await putJson(thread.update);
    await flushBlocks();
    await mfsSetFile(`${bucketPath(postCid)}/${postCid}/update`, updateCid);
    for (const [name, list] of Object.entries(postLists)) {
        if (lists.positionOf(list, postCid) !== -1) lists.remove(list, postCid);
        if (place === "front") lists.insertAt(list, 0, { cid: postCid, updateCid });
        record.posts.pageIndexCids[name] = (await lists.write(list)).root;
    }
    await publishRecord();
}
async function newPost(_target, sequence) {
    const comment = signed({
        author: { displayName: "new author " + sequence },
        title: "a new post with a title about as long as an average one " + sequence,
        content: "a new post ".repeat(40),
        depth: 0,
        timestamp: Math.floor(Date.now() / 1000),
        nonce: Math.random()
    });
    const cid = await putJson(comment);
    const updateCid = await putJson(signed({ cid, upvoteCount: 0, downvoteCount: 0, replyCount: 0, childCount: 0, updatedAt: 1798000200 }));
    await flushBlocks();
    usedBuckets.add(NEW_POST_BUCKET);
    await mfsSetFile(`${MFS_ROOT}/postUpdates/${NEW_POST_BUCKET}/${cid}/update`, updateCid);
    // newest in `new` and `active`; in `hot` a post with no votes yet lands a little way down
    for (const [name, list] of Object.entries(postLists)) {
        lists.insertAt(list, name === "hot" ? 30 : 0, { cid, updateCid });
        record.posts.pageIndexCids[name] = (await lists.write(list)).root;
    }
    await writeAuthor(authorKey("new author " + sequence));
    await publishRecord();
}

// ---- run ----
async function measure(name, targets, run) {
    for (const postCid of new Set(targets)) if (postCid) await loadThread(postCid); // loading a thread's lists is not part of a publication
    const samples = [];
    for (let i = 0; i < targets.length; i++) {
        Object.assign(written, { blocks: 0, bytes: 0, signatures: 0, mfsMs: 0, mfsOps: 0 });
        const endPhase = startPhase(name, kuboPids());
        const cpuBefore = process.cpuUsage();
        const began = performance.now();
        await run(targets[i], i);
        const ms = performance.now() - began;
        const cpu = process.cpuUsage(cpuBefore);
        samples.push({ ...written, ms, selfCpuMs: (cpu.user + cpu.system) / 1000, usage: endPhase() });
    }
    const median = (pick) => {
        const values = samples.map(pick).sort((a, b) => a - b);
        return values[values.length >> 1];
    };
    console.log(
        JSON.stringify({
            shape: SHAPE,
            publication: name,
            samples: samples.length,
            medianMs: Math.round(median((s) => s.ms)),
            maxMs: Math.round(Math.max(...samples.map((s) => s.ms))),
            blocks: median((s) => s.blocks),
            kilobytes: Math.round(median((s) => s.bytes) / 1024),
            kilobytesWithoutRecord: Math.round((median((s) => s.bytes) - JSON.stringify(record).length) / 1024),
            signatures: median((s) => s.signatures),
            mfsMs: Math.round(median((s) => s.mfsMs)),
            mfsOps: median((s) => s.mfsOps),
            selfCpuMs: Math.round(median((s) => s.selfCpuMs)),
            // the daemon's CPU clock ticks every 10 ms, so it is averaged over the samples
            hostKuboCpuMs: Math.round((samples.reduce((sum, s) => sum + (s.usage.hostKubo?.cpuSeconds ?? 0), 0) * 1000) / samples.length),
            selfPeakRssMB: Math.max(...samples.map((s) => s.usage.self.peakRssMB)),
            hostKuboPeakRssMB: Math.max(...samples.map((s) => s.usage.hostKubo?.peakRssMB ?? 0))
        })
    );
}
// Threads from anywhere in the board are mostly old and sit in the biggest bucket. Most activity is on recent ones.
const ordinary = board.samples.posts.slice(0, COUNT);
await measure("vote on a reply, thread of any age", ordinary, voteOnReply);
await measure("new reply, thread of any age", ordinary, newReply);
const recent = board.samples.recentPosts.slice(0, COUNT);
if (recent.length) {
    await measure("vote on a reply, thread of the last week", recent, voteOnReply);
    await measure("new reply, thread of the last week", recent, newReply);
}
await measure("new post", Array(COUNT).fill(undefined), newPost);
await measure("author edits a reply", ordinary, (postCid, i) => changeReply(postCid, editOf(i)));
await measure("moderator removes a reply", ordinary, (postCid) => changeReply(postCid, removalOf()));
const long = board.samples.longPosts.slice(0, COUNT);
await measure("vote on a reply, thread of three pages or more", long, voteOnReply);
await measure("new reply, thread of three pages or more", long, newReply);
if (board.samples.megaPostCid) {
    const mega = Array(COUNT).fill(board.samples.megaPostCid);
    await measure(`vote on a reply in the ${board.megaReplies}-reply thread`, mega, voteOnReply);
    await measure(`new reply in the ${board.megaReplies}-reply thread`, mega, newReply);
}
if (board.samples.gamePostCid) {
    const game = Array(COUNT).fill(board.samples.gamePostCid);
    await measure(`vote on a reply in the ${board.gameReplies}-reply game thread`, game, voteOnReply);
    await measure(`new reply in the ${board.gameReplies}-reply game thread`, game, newReply);
}
// last: a removed post is gone from the post lists, so nothing after this may use it
const others = board.samples.posts.slice(COUNT, COUNT * 3);
await measure("moderator pins a post", others.slice(0, COUNT), (postCid) => changePost(postCid, { pinned: true }, "front"));
await measure("moderator removes a post", others.slice(COUNT), (postCid) => changePost(postCid, { removed: true }, "out"));
await kubo.files.rm(MFS_ROOT, { recursive: true }).catch(() => {});
process.exit(0);
