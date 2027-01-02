// Writes a board in the record design under test (issue #763) into a real Kubo node, as real blocks: comments,
// updates, hash-cut pages with their index, the postUpdates and authors folders, and a community record with an
// embedded first page. Nothing is signed and no pkc-js host runs: this is the data a host would publish, so a remote
// reader can be timed against it (proto-read.mjs).
//
// Memory does not grow with the board: a thread is written and forgotten, what the post lists and the big folders
// need is kept in a SQLite file beside <out.json>, and a big folder is built one part at a time.
//
//   node proto-build.mjs <host api port> <out.json>
//
// MODE=makedb writes the comments of a board to the SQLite file SOURCE_DB and touches no node. MODE=firststart then
// reads that file and publishes the board from it to a node that has nothing, signing every update and the record with
// pkc-js's own signing function: what a host's first start on an existing database has to do (issue #778).
// Env: COMMENTS (100000), REPLIES_PER_POST (20), MEGA_REPLIES (0: one extra post with this many depth-1 replies),
//      GAME_REPLIES (0: one extra post of the last day with this many replies in a tree, like a game thread),
//      SPAN_DAYS (1095: the age of the oldest post), SHAPES ("A": how a post names its replies; "ABC" writes all three),
//      FOLDER_SHARD_BYTES (8000), INDEX_FANOUT (32), PAGE_ENTRIES (50), PAGE_MAX (150), SEED (1)
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { create as createKubo } from "@pkcprotocol/kubo-rpc-client";
import { UnixFS } from "ipfs-unixfs";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";
import { murmur3128 } from "@multiformats/murmur3";
import { patchUnixFsDirectory } from "../../../../dist/node/runtime/node/community/local-community/unixfs-directory-patch.js";
import { createPagedLists } from "./paged-list.mjs";
import { encodeCarV1 } from "../../../../dist/node/runtime/node/community/local-community/post-updates-bucket.js";
import { _signJson } from "../../../../dist/node/signer/signatures.js";
import { ed25519 } from "@noble/curves/ed25519.js";

const [apiPort, outFile] = process.argv.slice(2);
const env = (name, fallback) => (process.env[name] ? Number(process.env[name]) : fallback);
const COMMENTS = env("COMMENTS", 100_000);
const REPLIES_PER_POST = env("REPLIES_PER_POST", 20);
const MEGA_REPLIES = env("MEGA_REPLIES", 0);
const GAME_REPLIES = env("GAME_REPLIES", 0);
const SPAN_SECONDS = env("SPAN_DAYS", 1095) * 86400;
const SHAPES = process.env.SHAPES ?? "A";
const MODE = process.env.MODE ?? "build"; // build | makedb | firststart
const SOURCE_DB = process.env.SOURCE_DB;
const SIGN = MODE === "firststart" || process.env.SIGN === "1";
const FOLDER_SHARD_BYTES = env("FOLDER_SHARD_BYTES", 8000);
const INDEX_FANOUT = env("INDEX_FANOUT", 32);
const PAGE_ENTRIES = env("PAGE_ENTRIES", 50);
const PAGE_MAX = env("PAGE_MAX", 150);
const NOW = 1798000000;
const BUCKETS = [86400, 604800, 2592000, 3153600000]; // a post's update sits in the first one its age fits, as in pkc-js
const bucketOfAge = (age) => BUCKETS.find((bucket) => age <= bucket);

let seed = env("SEED", 1);
const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
// a length with a long tail: most are near the median, a few are many times it
const lengthAround = (median, spread, max) => Math.min(max, Math.max(1, Math.round(median * Math.exp(spread * normal()))));

// ---- blocks go to the node in CAR batches ----
const kubo = createKubo({ url: `http://127.0.0.1:${apiPort}/api/v0` });
let pending = [];
let pendingBytes = 0;
const totals = { blocks: 0, bytes: 0, largestBlock: 0 };
const bytesByKind = {}; // what the board's bytes are: comments, updates, pages, index nodes, folders, author records
const DRY = apiPort === "0"; // every block is built and counted, none is sent to a node
async function flush() {
    if (!pending.length) return;
    if (DRY) {
        pending = [];
        pendingBytes = 0;
        return;
    }
    const car = await encodeCarV1([pending[0].cid], pending);
    pending = [];
    pendingBytes = 0;
    for await (const _ of kubo.dag.import([car], { pinRoots: false })) void _;
}
async function putBlock(cid, bytes, kind) {
    const ofKind = (bytesByKind[kind] ??= { blocks: 0, bytes: 0 });
    ofKind.blocks++;
    ofKind.bytes += bytes.length;
    pending.push({ cid, bytes });
    pendingBytes += bytes.length;
    totals.blocks++;
    totals.bytes += bytes.length;
    if (bytes.length > totals.largestBlock) totals.largestBlock = bytes.length;
    if (pendingBytes > 24 * 1024 * 1024) await flush();
}
// A small file the way kubo's `add` stores it by default: one dag-pb UnixFS node, CIDv0
const text = new TextEncoder();
function encodeFile(json) {
    const bytes = dagPb.encode(dagPb.prepare({ Data: new UnixFS({ type: "file", data: text.encode(json) }).marshal(), Links: [] }));
    return { cid: CID.createV0(Digest.create(0x12, createHash("sha256").update(bytes).digest())), bytes, size: bytes.length };
}
async function putFile(value, kind) {
    const file = encodeFile(JSON.stringify(value));
    await putBlock(file.cid, file.bytes, kind);
    return { cid: file.cid, size: file.size };
}
// pages, index nodes and the record come through here
const putJson = async (value) => (await putFile(value, value.comments ? "pages" : value.leaf === undefined ? "record" : "indexNodes")).cid.toString();

// ---- what outlives a thread is kept on disk ----
const dbFile = outFile + ".build.sqlite";
process.env.SQLITE_TMPDIR = dirname(outFile); // sorting spills to disk beside it, never to a RAM-backed /tmp
rmSync(dbFile, { force: true });
const db = new Database(dbFile);
db.pragma("journal_mode = OFF");
db.pragma("synchronous = OFF");
db.exec(`CREATE TABLE posts (cid TEXT, updateCid TEXT, timestamp INTEGER, score REAL, lastActivity INTEGER, pinned INTEGER);
         CREATE TABLE folderEntries (folder TEXT, hash BLOB, name TEXT, cid TEXT, size INTEGER);`);
const insertPost = db.prepare("INSERT INTO posts VALUES (?, ?, ?, ?, ?, ?)");
const insertFolderEntry = db.prepare("INSERT INTO folderEntries VALUES (?, ?, ?, ?, ?)");
let uncommitted = 0;
db.exec("BEGIN");
const commit = () => {
    db.exec("COMMIT; BEGIN");
    uncommitted = 0;
};
// An entry of a folder too big to hold: kept with the hash that places it in the folder's tree
async function addFolderEntry(folder, name, cid, size) {
    const hash = (await murmur3128.encode(text.encode(name))).subarray(0, 8);
    insertFolderEntry.run(folder, Buffer.from(hash), name, cid.toString(), size);
    if (++uncommitted >= 20_000) commit();
}

// ---- folders, built block by block with pkc-js's own directory builder (never through MFS commands) ----
async function putDirectory(entries) {
    const { cid, newBlocks } = await patchUnixFsDirectory({
        directoryCid: undefined,
        entriesToPut: entries,
        getBlock: async () => undefined,
        shardSplitThresholdBytes: FOLDER_SHARD_BYTES
    });
    let size = 0;
    for (const entry of entries) size += entry.size;
    for (const block of newBlocks) {
        size += block.bytes.length;
        await putBlock(block.cid, block.bytes, "folders");
    }
    return { cid, size };
}
// A folder of any size from its entries on disk. They come ordered by hash and go in one part per first hash byte,
// which is one branch of the folder's tree, so a part rewrites the root and nothing of the parts before it. Nothing
// else touches the database while the rows are read.
async function putBigDirectory(folder) {
    let directoryCid;
    let rootBytes;
    let size = 0;
    let done = 0;
    const getBlock = async (cid) => {
        if (directoryCid && cid.equals(directoryCid)) return rootBytes;
        await flush();
        return kubo.block.get(cid);
    };
    const patch = async (part) => {
        const { cid, newBlocks } = await patchUnixFsDirectory({
            directoryCid,
            entriesToPut: part,
            getBlock,
            shardSplitThresholdBytes: FOLDER_SHARD_BYTES
        });
        for (const block of newBlocks) {
            if (block.cid.equals(cid)) rootBytes = block.bytes;
            size += block.bytes.length;
            await putBlock(block.cid, block.bytes, "folders");
        }
        directoryCid = cid;
        done += part.length;
        process.stderr.write(`\rfolder ${folder}: ${done} entries   `);
    };
    let part = [];
    let partByte = -1;
    for (const row of db.prepare("SELECT hash, name, cid, size FROM folderEntries WHERE folder = ? ORDER BY hash").iterate(folder)) {
        if (row.hash[0] !== partByte && part.length) {
            await patch(part);
            part = [];
        }
        partByte = row.hash[0];
        part.push({ name: row.name, cid: CID.parse(row.cid), size: row.size });
        size += row.size;
    }
    if (part.length || !directoryCid) await patch(part);
    return { cid: directoryCid, size, entries: done };
}

// ---- record shapes, sized like production ----
const SIGNATURE = {
    type: "ed25519",
    signature: "S".repeat(86),
    publicKey: "L".repeat(43),
    signedPropertyNames: ["a", "b", "c", "d", "e", "f"]
};
const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const authorKey = (i) => {
    const digest = createHash("sha256")
        .update("author" + i)
        .digest();
    let key = "12D3KooW";
    for (let c = 0; c < 44; c++) key += base58[digest[c % 32] % 58];
    return key;
};
const LOREM = "lorem ipsum dolor sit amet ".repeat(400);
const wordsOf = (id, length) => `${id} ${LOREM}`.slice(0, Math.max(length, id.length));
// A reply is a sentence or two and now and then an essay. Four posts in ten are a link with a title and no text.
function commentRecord({ id, author, parentCid, postCid, depth, timestamp }) {
    const isLink = depth === 0 && random() < 0.4;
    return {
        author: { displayName: "user " + author },
        ...(isLink
            ? { link: "https://example.com/" + wordsOf(id, lengthAround(50, 0.5, 300)).replaceAll(" ", "-") }
            : { content: wordsOf(id, depth === 0 ? lengthAround(400, 1.2, 10_000) : lengthAround(120, 1.1, 10_000)) }),
        ...(depth === 0 ? { title: wordsOf("post " + id, lengthAround(60, 0.5, 300)) } : { parentCid, postCid }),
        depth,
        timestamp,
        communityPublicKey: "12D3KooWCommunity" + "c".repeat(35),
        protocolVersion: "1.0.0",
        signature: SIGNATURE
    };
}
// What the host signs is signed for real when asked: the fields through cbor and ed25519, by pkc-js's own function
const privateKey = createHash("sha256").update("host key").digest();
const signer = { type: "ed25519", privateKey: privateKey.toString("base64"), publicKey: Buffer.from(ed25519.getPublicKey(privateKey)).toString("base64") };
const noLog = { error() {} };
let signatures = 0;
async function hostSigned(record) {
    const { signature: _unsigned, ...fields } = record;
    for (const name of Object.keys(fields)) if (fields[name] === undefined) delete fields[name];
    if (!SIGN) return { ...fields, signature: SIGNATURE };
    signatures++;
    return { ...fields, signature: await _signJson(Object.keys(fields), fields, signer, noLog) };
}
// Three comments in a hundred were edited by their author and one in a hundred was removed by a moderator
function updateRecord(fields, commentTimestamp) {
    const fate = random();
    return hostSigned({
        ...fields,
        ...(fate < 0.03
            ? {
                  edit: {
                      commentCid: fields.cid,
                      content: wordsOf("edited", lengthAround(120, 1.1, 10_000)),
                      reason: "typo",
                      timestamp: commentTimestamp + 600,
                      author: { displayName: "user" },
                      protocolVersion: "1.0.0",
                      signature: SIGNATURE
                  }
              }
            : fate < 0.04
              ? { removed: true, reason: "rule 3" }
              : {}),
        updatedAt: NOW + 100,
        protocolVersion: "1.0.0"
    });
}

const { put: putPagedList } = createPagedLists({ putJson, pageEntries: PAGE_ENTRIES, pageMax: PAGE_MAX, indexFanout: INDEX_FANOUT });
const THREAD_BLOCKS = SHAPES.includes("C") ? ["index", "firstPage"] : ["index"];

// ---- authors: a few write much of the board, most write a comment or two. Totals are kept as plain numbers. ----
const authors = Math.max(1, Math.round(COMMENTS / 20));
const pickAuthor = () => Math.floor(authors * Math.pow(random(), 3));
const authorPostScore = new Uint32Array(authors);
const authorReplyScore = new Uint32Array(authors);
const authorFirstTimestamp = new Uint32Array(authors);
const authorLastTimestamp = new Uint32Array(authors);
const authorLastCid = new Uint8Array(authors * 34); // a CIDv0 is 34 bytes
function noteAuthor(author, cid, timestamp, isPost) {
    if (isPost) authorPostScore[author]++;
    else authorReplyScore[author]++;
    if (!authorFirstTimestamp[author] || timestamp < authorFirstTimestamp[author]) authorFirstTimestamp[author] = timestamp;
    if (timestamp >= authorLastTimestamp[author]) {
        authorLastTimestamp[author] = timestamp;
        authorLastCid.set(cid.bytes, author * 34);
    }
}
const authorRecord = (author) => ({
    postScore: authorPostScore[author],
    replyScore: authorReplyScore[author],
    firstCommentTimestamp: authorFirstTimestamp[author],
    lastCommentCid: CID.decode(authorLastCid.subarray(author * 34, author * 34 + 34)).toString(),
    updatedAt: NOW + 100
});

// ---- the board ----
const posts = Math.max(1, Math.round(COMMENTS / (REPLIES_PER_POST + 1)));
const samples = { posts: [], recentPosts: [], replies: [], megaReplies: [], gameReplies: [], authors: [], longPosts: [], megaPostCid: undefined, gamePostCid: undefined, bucketOf: {} };
// a fair sample of a stream whose length is not known ahead
const reservoir = (list, size) => {
    let seen = 0;
    return (item) => {
        seen++;
        if (list.length < size) list.push(item);
        else if (random() < size / seen) list[Math.floor(random() * size)] = item;
    };
};
const samplePost = reservoir(samples.posts, 1200);
const sampleRecentPost = reservoir(samples.recentPosts, 600);
let frontPage = []; // the posts that may open the board: the pinned ones and the best by score, with their full records
let frontPageFloor = -Infinity; // the lowest score still on it
const trimFrontPage = () => {
    frontPage = frontPage.sort((a, b) => b.pinned - a.pinned || b.score - a.score).slice(0, PAGE_ENTRIES);
    frontPageFloor = frontPage.at(-1).score;
};
let commentCount = 0;
let postCount = 0;

let threadCount = 0;
// A thread as its comments, each with the cid its bytes give. Nothing is written here.
function generateThread(replyCount, { flat, age, postShare = 0.3 }) {
    const item = (record, fields) => {
        const json = JSON.stringify(record);
        const { cid, bytes } = encodeFile(json);
        return MODE === "makedb" ? { ...fields, cid, json } : { ...fields, cid, bytes };
    };
    const postAuthor = pickAuthor();
    const postTimestamp = NOW - Math.floor(age);
    const post = item(commentRecord({ id: "p" + commentCount, author: postAuthor, depth: 0, timestamp: postTimestamp }), {
        author: postAuthor,
        timestamp: postTimestamp,
        depth: 0,
        parentSeq: undefined,
        votes: Math.floor(random() * random() * 200)
    });
    commentCount++;
    const postCid = post.cid.toString();

    // when replies arrive: most within hours of the post, one in twenty days or weeks later, none after now
    const delays = new Float64Array(replyCount);
    for (let r = 0; r < replyCount; r++)
        delays[r] = Math.min(age, 30 + (random() < 0.95 ? -Math.log(1 - random()) * 4 * 3600 : random() * 30 * 86400));
    delays.sort();

    // replies: a share answer the post (30% unless told), the rest an earlier reply (all answer the post in a flat thread)
    const replies = [];
    for (let r = 0; r < replyCount; r++) {
        const parentIndex = flat || !replies.length || random() < postShare ? -1 : Math.floor(random() * replies.length);
        const parent = replies[parentIndex];
        const author = pickAuthor();
        const depth = (parent?.depth ?? 0) + 1;
        const timestamp = postTimestamp + Math.floor(delays[r]);
        const record = commentRecord({ id: "r" + commentCount, author, parentCid: parent?.cid.toString() ?? postCid, postCid, depth, timestamp });
        commentCount++;
        replies.push(item(record, { author, timestamp, depth, parentSeq: parentIndex + 1, votes: Math.floor(random() * random() * 40) }));
    }
    const thread = threadCount++;
    return { thread, age, pinned: thread === 10 || thread === 20, post, replies };
}

// ---- MODE=makedb and MODE=firststart: the board's comments in a SQLite file, a row per comment ----
const source = SOURCE_DB && MODE !== "build" ? new Database(SOURCE_DB, { readonly: MODE === "firststart" }) : undefined;
let insertSourceComment;
if (MODE === "makedb") {
    source.pragma("journal_mode = OFF");
    source.pragma("synchronous = OFF");
    source.exec(`CREATE TABLE comments (thread INTEGER, seq INTEGER, parentSeq INTEGER, depth INTEGER, author INTEGER, timestamp INTEGER,
        votes INTEGER, age REAL, pinned INTEGER, kind TEXT, json TEXT, PRIMARY KEY (thread, seq)) WITHOUT ROWID; BEGIN`);
    insertSourceComment = source.prepare("INSERT INTO comments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
}
let sourceUncommitted = 0;
function storeThread({ thread, age, pinned, post, replies }, kind) {
    insertSourceComment.run(thread, 0, null, 0, post.author, post.timestamp, post.votes, age, pinned ? 1 : 0, kind ?? null, post.json);
    for (let r = 0; r < replies.length; r++) {
        const reply = replies[r];
        insertSourceComment.run(thread, r + 1, reply.parentSeq, reply.depth, reply.author, reply.timestamp, reply.votes, null, null, null, reply.json);
    }
    if ((sourceUncommitted += replies.length + 1) >= 50_000) {
        source.exec("COMMIT; BEGIN");
        sourceUncommitted = 0;
    }
}
// the threads of the source database, one at a time
function* threadsOfSource() {
    let current;
    for (const row of source.prepare("SELECT * FROM comments ORDER BY thread, seq").iterate()) {
        const comment = { author: row.author, timestamp: row.timestamp, depth: row.depth, parentSeq: row.parentSeq, votes: row.votes, json: row.json };
        if (row.seq === 0) {
            if (current) yield current;
            current = { thread: row.thread, age: row.age, pinned: row.pinned === 1, kind: row.kind ?? undefined, post: comment, replies: [] };
        } else current.replies.push(comment);
    }
    if (current) yield current;
}

// Publishes one thread: its comments, their updates, its two reply lists and its folder
async function writeThread({ age, pinned, post: postItem, replies: replyItems }, keepSample) {
    const put = async (item) => {
        const file = item.bytes ? item : encodeFile(item.json);
        await putBlock(file.cid, file.bytes, "comments");
        return file.cid;
    };
    const postAuthor = postItem.author;
    const postTimestamp = postItem.timestamp;
    const bucket = bucketOfAge(age);
    const postCidObject = await put(postItem);
    const postCid = postCidObject.toString();
    noteAuthor(postAuthor, postCidObject, postTimestamp, true);
    const replies = [];
    for (const item of replyItems) {
        const cid = await put(item);
        noteAuthor(item.author, cid, item.timestamp, false);
        const parent = item.parentSeq ? replies[item.parentSeq - 1] : undefined;
        const reply = {
            cid: cid.toString(),
            depth: item.depth,
            parent,
            timestamp: item.timestamp,
            votes: item.votes,
            children: 0,
            descendants: 0,
            lastChildCid: undefined
        };
        replies.push(reply);
        if (parent) {
            parent.children++;
            parent.lastChildCid = reply.cid;
        }
        for (let ancestor = parent; ancestor; ancestor = ancestor.parent) ancestor.descendants++;
    }
    const replyFolderEntries = [];
    for (const reply of replies) {
        const file = await putFile(
            await updateRecord(
                {
                    cid: reply.cid,
                    upvoteCount: reply.votes,
                    downvoteCount: 0,
                    replyCount: reply.descendants,
                    childCount: reply.children,
                    lastChildCid: reply.lastChildCid
                },
                reply.timestamp
            ),
            "updates"
        );
        reply.updateCid = file.cid.toString();
        replyFolderEntries.push({ name: reply.cid, cid: file.cid, size: file.size });
    }
    const asEntry = (reply) => ({ cid: reply.cid, updateCid: reply.updateCid });
    const bestOrder = [...replies].sort((a, b) => b.votes - a.votes || a.timestamp - b.timestamp);
    const best = replies.length ? await putPagedList(bestOrder.map(asEntry), THREAD_BLOCKS) : undefined;
    const newest = replies.length ? await putPagedList([...replies].reverse().map(asEntry), THREAD_BLOCKS) : undefined;

    const votes = postItem.votes;
    const update = await updateRecord(
        {
            cid: postCid,
            upvoteCount: votes,
            downvoteCount: 0,
            replyCount: replies.length,
            childCount: replies.filter((reply) => reply.depth === 1).length,
            lastReplyTimestamp: replies.at(-1)?.timestamp,
            ...(pinned ? { pinned: true } : {}),
            // shape A names the index of every page. B also names the first page. C names the first page, which names
            // the index of the pages after it.
            ...(replies.length
                ? {
                      replies: {
                          pageIndexCids: { best: best.root, new: newest.root },
                          ...(SHAPES.includes("B") ? { firstPageCids: { best: best.firstPage, new: newest.firstPage } } : {}),
                          ...(SHAPES.includes("C") ? { pageCids: { best: best.firstPageWithRest, new: newest.firstPageWithRest } } : {})
                      }
                  }
                : {})
        },
        postTimestamp
    );
    const updateFile = await putFile(update, "updates");

    // the post's folder: its update, and the updates of its replies by their cid
    const folderEntries = [{ name: "update", cid: updateFile.cid, size: updateFile.size }];
    if (replies.length) folderEntries.push({ name: "replies", ...(await putDirectory(replyFolderEntries)) });
    const folder = await putDirectory(folderEntries);
    await addFolderEntry("bucket:" + bucket, postCid, folder.cid, folder.size);

    const score = Math.log10(Math.max(votes, 1)) + postTimestamp / 45000;
    insertPost.run(postCid, updateFile.cid.toString(), postTimestamp, score, replies.at(-1)?.timestamp ?? postTimestamp, pinned ? 1 : 0);
    // the front page needs the post itself: kept only for a post that could be on it
    if (pinned || frontPage.length < PAGE_ENTRIES || score > frontPageFloor) {
        const comment = JSON.parse(postItem.json ?? new TextDecoder().decode(UnixFS.unmarshal(dagPb.decode(postItem.bytes).Data).data));
        frontPage.push({ pinned, score, comment, update, author: postAuthor });
        if (frontPage.length > 400) trimFrontPage();
    }
    postCount++;

    if (keepSample) {
        samples.bucketOf[postCid] = bucket;
        samples[keepSample + "PostCid"] = postCid;
        for (let i = 0; i < 40; i++) {
            const reply = replies[Math.floor(random() * replies.length)];
            samples[keepSample + "Replies"].push({ cid: reply.cid, postCid, depth: reply.depth });
        }
        samples[keepSample + "Depth"] = replies.reduce((deepest, reply) => Math.max(deepest, reply.depth), 0);
        return;
    }
    if (replies.length < 5) return;
    samples.bucketOf[postCid] = bucket;
    samplePost(postCid);
    if (age <= 604800) sampleRecentPost(postCid);
    if (best.pages >= 3 && samples.longPosts.length < 600) samples.longPosts.push(postCid); // threads of three pages or more
    if (samples.replies.length < 400 && random() < 0.2) {
        const deepest = replies.reduce((a, b) => (b.depth > a.depth ? b : a));
        samples.replies.push({ cid: deepest.cid, postCid, depth: deepest.depth, threadReplies: replies.length });
    }
}
// a generated thread goes to the source database or straight to the node
const addThread = async (replyCount, { keepSample, ...shape }) => {
    const thread = generateThread(replyCount, shape);
    if (MODE === "makedb") storeThread(thread, keepSample);
    else await writeThread(thread, keepSample);
};

const started = performance.now();
const phaseSeconds = {};
let phaseStarted = started;
const endPhase = (name) => {
    phaseSeconds[name] = Math.round((performance.now() - phaseStarted) / 1000);
    phaseStarted = performance.now();
};
if (MODE === "firststart") {
    for (const thread of threadsOfSource()) {
        commentCount += thread.replies.length + 1;
        await writeThread(thread, thread.kind);
        if (thread.thread % 500 === 0)
            process.stderr.write(`\rthreads ${thread.thread}, comments ${commentCount}, rss ${Math.round(process.memoryUsage.rss() / 1048576)} MB   `);
    }
} else {
    for (let p = 0; p < posts; p++) {
        const u = random();
        const replyCount = Math.min(20_000, Math.floor((REPLIES_PER_POST / 9.4) * 2.7 * (Math.pow(1 - u, -0.86) - 1)));
        // the board grew: a day now sees twice the posts of an average day of its life
        await addThread(replyCount, { flat: false, age: SPAN_SECONDS * (1 - Math.sqrt(random())) });
        if (p % 500 === 0)
            process.stderr.write(`\rthreads ${p}/${posts}, comments ${commentCount}, rss ${Math.round(process.memoryUsage.rss() / 1048576)} MB   `);
    }
    if (MEGA_REPLIES > 0) await addThread(MEGA_REPLIES, { flat: true, age: 3 * 86400, keepSample: "mega" });
    // a game thread: still live, half of its replies answer the post and the rest form trees under them
    if (GAME_REPLIES > 0) await addThread(GAME_REPLIES, { flat: false, age: 6 * 3600, keepSample: "game", postShare: 0.5 });
}
if (MODE === "makedb") {
    source.exec("COMMIT");
    source.close();
    db.close();
    rmSync(dbFile, { force: true });
    console.log(JSON.stringify({ sourceDb: SOURCE_DB, comments: commentCount, threads: threadCount, seconds: Math.round((performance.now() - started) / 1000) }));
    process.exit(0);
}
commit();
endPhase("threads");

// post lists, read from disk in each order. Pinned posts open every one of them.
const listOf = (order) => putPagedList(db.prepare(`SELECT cid, updateCid FROM posts ORDER BY pinned DESC, ${order} DESC`).iterate());
const lists = { hot: await listOf("score"), new: await listOf("timestamp"), active: await listOf("lastActivity") };
endPhase("postLists");

// authors
let activeAuthors = 0;
const sampleAuthor = reservoir(samples.authors, 100);
for (let author = 0; author < authors; author++) {
    if (!authorLastTimestamp[author]) continue;
    activeAuthors++;
    const key = authorKey(author);
    const file = await putFile(authorRecord(author), "authorRecords");
    await addFolderEntry("authors", key, file.cid, file.size);
    sampleAuthor(key);
}
db.exec("COMMIT; CREATE INDEX folderEntriesByHash ON folderEntries (folder, hash)");
endPhase("authorRecords");

const bucketCids = {};
const postsPerBucket = {};
const bucketEntries = [];
for (const bucket of BUCKETS) {
    if (!db.prepare("SELECT 1 FROM folderEntries WHERE folder = ? LIMIT 1").get("bucket:" + bucket)) continue;
    const folder = await putBigDirectory("bucket:" + bucket);
    bucketCids[bucket] = folder.cid.toString();
    postsPerBucket[bucket] = folder.entries;
    bucketEntries.push({ name: String(bucket), cid: folder.cid, size: folder.size });
}
const authorsFolder = await putBigDirectory("authors");
const bucketsFolder = await putDirectory(bucketEntries);
const foldersRoot = await putDirectory([
    { name: "postUpdates", ...bucketsFolder },
    { name: "authors", cid: authorsFolder.cid, size: authorsFolder.size }
]);
endPhase("bigFolders");

trimFrontPage();
const recordOf = (nonce) => ({
    nonce,
    posts: {
        pages: {
            hot: {
                comments: frontPage.map((post) => ({ comment: post.comment, commentUpdate: post.update })),
                authors: Object.fromEntries(frontPage.map((post) => [authorKey(post.author), authorRecord(post.author)]))
            }
        },
        pageIndexCids: { hot: lists.hot.root, new: lists.new.root, active: lists.active.root }
    },
    postUpdates: bucketCids,
    authors: authorsFolder.cid.toString()
});
const recordCid = await putJson(await hostSigned(recordOf(0)));
const recordCids = [];
for (let nonce = 1; nonce <= 16; nonce++) recordCids.push(await putJson(await hostSigned(recordOf(nonce))));
await flush();
db.close();
rmSync(dbFile, { force: true });

const result = {
    recordCid,
    recordCids,
    recordBytes: { plain: JSON.stringify(recordOf(1)).length },
    bucketCids,
    postsPerBucket,
    authorsCid: authorsFolder.cid.toString(),
    foldersRootCid: foldersRoot.cid.toString(),
    shapes: [...SHAPES],
    pageEntries: PAGE_ENTRIES,
    pageMax: PAGE_MAX,
    comments: commentCount,
    posts: postCount,
    authors: activeAuthors,
    hotPages: lists.hot.pages,
    indexFanout: INDEX_FANOUT,
    folderFanout: 256,
    megaReplies: samples.megaReplies.length ? MEGA_REPLIES || Number(process.env.SOURCE_MEGA_REPLIES ?? 0) : 0,
    gameReplies: samples.gameReplies.length ? GAME_REPLIES || Number(process.env.SOURCE_GAME_REPLIES ?? 0) : 0,
    mode: MODE,
    signatures,
    blocks: totals.blocks,
    megabytes: Math.round(totals.bytes / 1048576),
    bytesByKind,
    largestBlockKB: Math.round(totals.largestBlock / 1024),
    buildSeconds: Math.round((performance.now() - started) / 1000),
    phaseSeconds,
    peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
    samples
};
writeFileSync(outFile, JSON.stringify(result));
process.stderr.write("\n");
console.log(JSON.stringify({ ...result, samples: undefined, recordCids: undefined }));
process.exit(0);
