// The current code as a host (issue #763): a real LocalCommunity of this checkout hosts a seeded board on the host
// Kubo node, and times one publish cycle after a single new reply with the bytes it sends to Kubo. current-read.mjs is
// the remote reader. CPU and memory of this process and of the daemon are reported per phase.
//
//   node current-host.mjs <host api port> <data dir>     then, while it waits: node current-read.mjs <reader api port> <data dir>
// The host writes <data dir>/board.json when the board is published and stops when <data dir>/reader-done appears.
// Env: COMMENTS (100000), REPLIES_PER_POST (20), MEGA_REPLIES (0), POSTS_PER_AUTHOR (1), HOST_KUBO_PID (to meter the daemon)
// REALISTIC=1 makes the database look like a real board instead of comments of a fixed 200 characters: long-tailed
// comment lengths and link posts as in proto-build.mjs, votes (VOTES_PER_COMMENT, 10 on average and skewed), author
// edits (EDIT_SHARE, 0.03) and removals by a moderator (MODERATION_SHARE, 0.01), each signed by pkc-js's own functions.
// A "db-size" line reports the SQLite database by table and index after the first record and again at the end.
import path from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import PKC from "../../../../dist/node/index.js";
import { ScalableRecords } from "../../../../dist/node/runtime/node/community/local-community/scalable-records.js";
import { createSigner } from "../../../../dist/node/signer/index.js";
import {
    signCommentEdit,
    signCommentModeration,
    verifyCommentEdit,
    verifyCommentModeration
} from "../../../../dist/node/signer/signatures.js";
import { getPKCAddressFromPublicKey } from "../../../../dist/node/signer/util.js";
import { communityIdentityPublicKey } from "../../../../dist/node/runtime/node/community/local-community/identity.js";
import version from "../../../../dist/node/version.js";
import { kuboPids, startPhase } from "./meter.mjs";

const [hostPort, dataDir] = process.argv.slice(2);
const env = (name, fallback) => (process.env[name] ? Number(process.env[name]) : fallback);
const COMMENTS = env("COMMENTS", 100_000);
const REPLIES_PER_POST = env("REPLIES_PER_POST", 20);
const MEGA_REPLIES = env("MEGA_REPLIES", 0);
// one author signer per this many posts; every comment is signed by one of them
const POSTS_PER_AUTHOR = env("POSTS_PER_AUTHOR", 1);
const REALISTIC = process.env.REALISTIC === "1";
const VOTES_PER_COMMENT = env("VOTES_PER_COMMENT", 10);
const EDIT_SHARE = env("EDIT_SHARE", 0.03);
const MODERATION_SHARE = env("MODERATION_SHARE", 0.01);

// the seeder is a TypeScript test helper: transpiled next to its source so its relative imports of dist/ still resolve
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const seederJs = path.join(repo, "test/manual-e2e/large-board-seeder.scale-sim.mjs");
execFileSync(path.join(repo, "node_modules/.bin/esbuild"), [
    path.join(repo, "test/manual-e2e/large-board-seeder.ts"),
    "--format=esm",
    "--outfile=" + seederJs,
    "--log-level=error"
]);
const { seedLargeBoard, buildSeededCommentRow } = await import(seederJs);
rmSync(seederJs);

const options = (port) => {
    const url = `http://127.0.0.1:${port}/api/v0`;
    return { kuboRpcClientsOptions: [url], pubsubKuboRpcClientsOptions: [url], httpRoutersOptions: [] };
};
const until = async (condition, label, timeoutMs = 3_600_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) throw Error("timed out waiting for " + label);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
};
const log = (event) => console.log(JSON.stringify(event));

// ---- a board that looks like a real one (REALISTIC=1) ----
// the lengths and the share of link posts are proto-build.mjs's (lengthAround, commentRecord), so both designs hold the same text
const normalOf = (random) => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
const lengthAround = (random, median, spread, max) => Math.min(max, Math.max(1, Math.round(median * Math.exp(spread * normalOf(random)))));
const LOREM = "lorem ipsum dolor sit amet ".repeat(400);
const words = (length) => LOREM.slice(0, length);
const contentOf = (kind, random) => {
    if (kind === "reply") return { content: words(lengthAround(random, 120, 1.1, 10_000)) };
    const title = words(lengthAround(random, 60, 0.5, 300));
    return random() < 0.4
        ? { title, link: "https://example.com/" + words(lengthAround(random, 50, 0.5, 300)).replaceAll(" ", "-") }
        : { title, content: words(lengthAround(random, 400, 1.2, 10_000)) };
};
let mulberry = 12345;
const random = () => {
    mulberry = (mulberry + 0x6d2b79f5) >>> 0;
    let t = mulberry;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const noLog = Object.assign(() => {}, { error() {}, trace() {} });

// Votes, author edits and removals for every seeded comment, read back a batch at a time by rowid so nothing board-sized
// is held. The rows are the ones storeVote, storeCommentEdit and storeCommentModeration write (publication-store.ts).
async function seedActivity({ community, pkc, db, authorSigners, moderator }) {
    const signerOf = new Map(authorSigners.map((signer) => [signer.address, signer]));
    const comments = db._db.prepare("select count(*) from comments").pluck().get();
    // voters are a pool of key addresses; a comment's voters are a run of the pool, so no address votes on it twice
    const voters = [];
    const voterCount = Math.min(200_000, Math.max(1000, Math.round(comments / 5)));
    for (let i = 0; i < voterCount; i++) {
        const key = Buffer.alloc(32);
        for (let b = 0; b < 32; b += 4) key.writeUInt32LE(Math.floor(random() * 4294967296), b);
        voters.push(await getPKCAddressFromPublicKey(key.toString("base64")));
    }
    // most comments get a few votes and some get many: log-normal, its mean VOTES_PER_COMMENT
    const VOTE_SPREAD = 1.5;
    const voteMedian = VOTES_PER_COMMENT / Math.exp((VOTE_SPREAD * VOTE_SPREAD) / 2);
    const communityPublicKey = communityIdentityPublicKey(community);
    const publicationOf = async (toSign, sign) => {
        const signature = await sign(toSign);
        const { signer: _signer, communityAddress: _communityAddress, ...publication } = toSign;
        return { ...publication, signature };
    };
    const page = db._db.prepare(
        "select rowid, cid, authorSignerAddress, author, timestamp from comments where rowid > ? order by rowid limit 2000"
    );
    const totals = { votes: 0, upvotes: 0, edits: 0, moderations: 0, mostVotesOnOneComment: 0 };
    const clientsManager = community._clientsManager;
    for (let last = 0, rows; (rows = page.all(last)).length; last = rows.at(-1).rowid) {
        const votes = [];
        const edits = [];
        const moderations = [];
        for (const comment of rows) {
            const count =
                VOTES_PER_COMMENT > 0 ? Math.min(voterCount, Math.round(voteMedian * Math.exp(VOTE_SPREAD * normalOf(random)))) : 0;
            const first = Math.floor(random() * voterCount);
            for (let v = 0; v < count; v++) {
                const timestamp = comment.timestamp + 1 + Math.floor(random() * 86400);
                const vote = random() < 0.9 ? 1 : -1;
                if (vote === 1) totals.upvotes++;
                votes.push({
                    commentCid: comment.cid,
                    authorSignerAddress: voters[(first + v) % voterCount],
                    vote,
                    protocolVersion: version.PROTOCOL_VERSION,
                    timestamp,
                    insertedAt: timestamp
                });
            }
            totals.mostVotesOnOneComment = Math.max(totals.mostVotesOnOneComment, count);
            const fate = random();
            if (fate < EDIT_SHARE) {
                const signer = signerOf.get(comment.authorSignerAddress);
                if (!signer) throw Error("no signer for the author of " + comment.cid);
                const timestamp = comment.timestamp + 600;
                const edit = await publicationOf(
                    {
                        commentCid: comment.cid,
                        content: "edited " + words(lengthAround(random, 120, 1.1, 10_000)),
                        reason: "typo",
                        timestamp,
                        author: JSON.parse(comment.author),
                        protocolVersion: version.PROTOCOL_VERSION,
                        communityPublicKey,
                        communityAddress: community.address,
                        signer
                    },
                    (toSign) => signCommentEdit({ edit: toSign, pkc, log: noLog })
                );
                if (totals.edits < 20) {
                    const validity = await verifyCommentEdit({ edit, resolveAuthorNames: false, clientsManager });
                    if (!validity.valid) throw Error("a seeded edit does not verify: " + validity.reason);
                }
                edits.push({ ...edit, isAuthorEdit: true, authorSignerAddress: comment.authorSignerAddress, insertedAt: timestamp });
            } else if (fate < EDIT_SHARE + MODERATION_SHARE) {
                const timestamp = comment.timestamp + 900;
                const moderation = await publicationOf(
                    {
                        commentCid: comment.cid,
                        commentModeration: { removed: true, reason: "rule 3" },
                        timestamp,
                        author: { displayName: "seeded moderator" },
                        protocolVersion: version.PROTOCOL_VERSION,
                        communityPublicKey,
                        communityAddress: community.address,
                        signer: moderator
                    },
                    (toSign) => signCommentModeration({ commentMod: toSign, pkc, log: noLog })
                );
                if (totals.moderations < 20) {
                    const validity = await verifyCommentModeration({ moderation, resolveAuthorNames: false, clientsManager });
                    if (!validity.valid) throw Error("a seeded moderation does not verify: " + validity.reason);
                }
                moderations.push({ ...moderation, modSignerAddress: moderator.address, insertedAt: timestamp });
            }
        }
        db.createTransaction();
        try {
            db.insertVotes(votes);
            db.insertCommentEdits(edits);
            db.insertCommentModerations(moderations);
            db.commitTransaction();
        } catch (e) {
            db.rollbackTransaction();
            throw e;
        }
        totals.votes += votes.length;
        totals.edits += edits.length;
        totals.moderations += moderations.length;
    }
    return { ...totals, voters: voterCount };
}

// The database by table and index, from SQLite's dbstat virtual table (every page is counted once, under the b-tree it
// belongs to), and for the two big tables what their columns hold
function dbSize(db, when) {
    const sqlite = db._db;
    const one = (sql) => sqlite.prepare(sql).pluck().get();
    const comments = one("select count(*) from comments");
    const per = (bytes) => Math.round((bytes / comments) * 10) / 10;
    const kinds = Object.fromEntries(sqlite.prepare("select name, type from sqlite_schema").raw().all());
    let tables;
    let totalBytes;
    let source = "dbstat";
    try {
        tables = sqlite
            .prepare(
                "select name, sum(pgsize) as bytes, count(*) as pages, sum(unused) as unusedBytes from dbstat group by name order by bytes desc"
            )
            .all()
            .map((row) => ({
                name: row.name,
                kind: kinds[row.name] ?? "table",
                bytes: row.bytes,
                bytesPerComment: per(row.bytes),
                pages: row.pages,
                unusedBytes: row.unusedBytes
            }));
        totalBytes = tables.reduce((sum, table) => sum + table.bytes, 0);
    } catch (error) {
        source = "page_count * page_size (dbstat is not in this SQLite build: " + error.message + ")";
        tables = [];
        totalBytes = one("pragma page_count") * one("pragma page_size");
    }
    const columnsOf = (table) => {
        const names = sqlite.prepare(`select name from pragma_table_info('${table}')`).pluck().all();
        const sums = sqlite
            .prepare(`select ${names.map((name) => `sum(length(cast("${name}" as blob)))`).join(", ")} from ${table}`)
            .raw()
            .get();
        return names
            .map((name, i) => ({ name, bytes: sums[i] ?? 0, bytesPerComment: per(sums[i] ?? 0) }))
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, 10);
    };
    const rowCounts = {};
    for (const name of Object.keys(kinds)) if (kinds[name] === "table") rowCounts[name] = one(`select count(*) from "${name}"`);
    const file = sqlite.name;
    const sizeOf = (suffix) => (existsSync(file + suffix) ? statSync(file + suffix).size : 0);
    log({
        event: "db-size",
        when,
        source,
        comments,
        totalBytes,
        bytesPerComment: per(totalBytes),
        fileBytes: sizeOf(""),
        walBytes: sizeOf("-wal"),
        freelistBytes: one("pragma freelist_count") * one("pragma page_size"),
        pageSize: one("pragma page_size"),
        tables,
        columns: { comments: columnsOf("comments"), commentUpdates: columnsOf("commentUpdates") },
        rowCounts
    });
}

// What the first publish cycle made of the seeded votes, edits and removals: counts from commentUpdates next to the
// counts the seeded rows call for. A mismatch means the cycle ignored rows, so the database is not a real board's.
function verifyCycleUsedActivity(db) {
    const one = (sql) => db._db.prepare(sql).pluck().get();
    const found = {
        comments: one("select count(*) from comments"),
        commentUpdates: one("select count(*) from commentUpdates"),
        commentsWithoutUpdate: one("select count(*) from comments c where not exists (select 1 from commentUpdates u where u.cid = c.cid)"),
        updatesWithUpvotes: one("select count(*) from commentUpdates where upvoteCount > 0"),
        upvotesInUpdates: one("select sum(upvoteCount) from commentUpdates"),
        upvotesInVotes: one("select count(*) from votes where vote = 1"),
        downvotesInUpdates: one("select sum(downvoteCount) from commentUpdates"),
        downvotesInVotes: one("select count(*) from votes where vote = -1"),
        commentsWithWrongVoteCounts: one(
            `select count(*) from commentUpdates u where u.upvoteCount != (select count(*) from votes v where v.commentCid = u.cid and v.vote = 1)
             or u.downvoteCount != (select count(*) from votes v where v.commentCid = u.cid and v.vote = -1)`
        ),
        editedComments: one("select count(distinct commentCid) from commentEdits"),
        updatesWithEdit: one("select count(*) from commentUpdates where edit is not null"),
        editedCommentsWithoutEditInUpdate: one(
            "select count(*) from commentEdits e where not exists (select 1 from commentUpdates u where u.cid = e.commentCid and json_extract(u.edit, '$.signature.signature') = json_extract(e.signature, '$.signature'))"
        ),
        removedComments: one("select count(distinct commentCid) from commentModerations"),
        updatesWithRemoved: one("select count(*) from commentUpdates where removed = 1"),
        removedCommentsNotRemovedInUpdate: one(
            "select count(*) from commentModerations m where not exists (select 1 from commentUpdates u where u.cid = m.commentCid and u.removed = 1 and u.reason = 'rule 3')"
        )
    };
    const ok =
        found.commentsWithoutUpdate === 0 &&
        found.commentsWithWrongVoteCounts === 0 &&
        found.editedCommentsWithoutEditInUpdate === 0 &&
        found.removedCommentsNotRemovedInUpdate === 0 &&
        (VOTES_PER_COMMENT === 0 || found.updatesWithUpvotes > 0);
    log({ event: "activity-in-updates", ok, ...found });
    if (!ok) console.error("the publish cycle did not use every seeded vote, edit or removal: see activity-in-updates");
}

// ---- host ----
const host = await PKC({ ...options(hostPort), dataPath: path.join(dataDir, "host") });
host.on("error", (error) => console.error("host pkc", error.message));
const community = await host.createCommunity({});
community.on("error", (error) => console.error("host community", error.message));
await community.edit({ settings: { ...community.settings, challenges: [] } });
const moderator = REALISTIC ? await createSigner() : undefined;
if (moderator) await community.edit({ roles: { [moderator.address]: { role: "moderator" } } });
const db = community._dbHandler;
await db.initDbIfNeeded();
await db.createOrMigrateTablesIfNeeded();
const posts = Math.max(1, Math.round(COMMENTS / (REPLIES_PER_POST + 1)));
let endPhase = startPhase("seeding", kuboPids());
const now = Math.floor(Date.now() / 1000);
let seeded = await seedLargeBoard({
    community,
    pkc: host,
    posts,
    minReplies: 0,
    maxReplies: REPLIES_PER_POST * 2,
    postsPerAuthor: POSTS_PER_AUTHOR,
    firstPostTimestamp: now - 30 * 86400 - posts * 60,
    ...(REALISTIC ? { contentOf } : {})
});
const authorSigners = [...seeded.authorSigners];
let megaPostCid;
if (MEGA_REPLIES > 0) {
    const mega = await seedLargeBoard({
        community,
        pkc: host,
        posts: 1,
        minReplies: MEGA_REPLIES,
        maxReplies: MEGA_REPLIES,
        postsPerAuthor: POSTS_PER_AUTHOR,
        seed: 7,
        firstPostTimestamp: now - 20 * 86400,
        ...(REALISTIC ? { contentOf } : {})
    });
    authorSigners.push(...mega.authorSigners);
    megaPostCid = mega.newestPostCid;
    seeded = { ...seeded, comments: seeded.comments + mega.comments };
}
db._backfillApprovedCommentNumbers?.();
log({ event: "seeded", comments: seeded.comments, posts, megaReplies: MEGA_REPLIES, usage: endPhase() });
if (REALISTIC) {
    endPhase = startPhase("seeding votes, edits and moderations", kuboPids());
    const activity = await seedActivity({ community, pkc: host, db, authorSigners, moderator });
    log({ event: "seeded-activity", ...activity, usage: endPhase() });
}

// bytes this process sends to the host node
let sentBytes = 0;
const kubo = Object.values(host.clients.kuboRpcClients)[0]._client;
const add = kubo.add.bind(kubo);
kubo.add = (content, ...rest) => {
    sentBytes += Buffer.byteLength(typeof content === "string" ? content : content.content ?? content);
    return add(content, ...rest);
};
const dagImport = kubo.dag.import.bind(kubo.dag);
kubo.dag.import = (cars, ...rest) => {
    for (const car of cars) sentBytes += car.length;
    return dagImport(cars, ...rest);
};
let cycles = 0;
const leftover = db.queryHasCommentsToBeUpdated.bind(db); // asked once after every publish cycle
db.queryHasCommentsToBeUpdated = () => {
    try {
        return leftover();
    } finally {
        cycles++;
    }
};
// with PKC_SCALABLE_RECORDS=1 the loop asks the queue of the scalable format instead (issue #778)
const queued = ScalableRecords.prototype.hasQueuedComments;
ScalableRecords.prototype.hasQueuedComments = function () {
    try {
        return queued.call(this);
    } finally {
        cycles++;
    }
};
const sentSince = (bytesBefore) => ({
    sentMB: Math.round(((sentBytes - bytesBefore) / 1048576) * 10) / 10,
    sentKB: Math.round((sentBytes - bytesBefore) / 1024)
});

endPhase = startPhase("start and first record", kuboPids());
await community.start();
await until(() => cycles >= 1 && typeof community.updatedAt === "number", "the first record", 10_800_000);
log({ event: "first-record", sentMB: Math.round(sentBytes / 1048576), usage: endPhase() });
dbSize(db, "after first record");
if (REALISTIC) verifyCycleUsedActivity(db);

// ---- one publish cycle after one new reply ----
const target = db._db
    .prepare(
        "select cid from comments where depth = 0 and cid not in (select commentCid from commentModerations) order by rowid desc limit 1 offset ?"
    )
    .get(Math.min(20, posts - 1)).cid;
for (let i = 0; i < 2; i++) {
    const built = await buildSeededCommentRow({
        pkc: host,
        community,
        signer: await createSigner(),
        depth: 1,
        fields: { content: "a new reply " + i, parentCid: target, postCid: target, timestamp: Math.floor(Date.now() / 1000) }
    });
    const before = { cycles, sentBytes };
    endPhase = startPhase("cycle after one new reply", kuboPids());
    db.insertComments([{ ...built.row, insertedAt: Math.floor(Date.now() / 1000) }]);
    // a comment stored through the challenge flow gets its number in the community: the seeder's row has none
    db._db.prepare("update comments set number = (select coalesce(max(number), 0) + 1 from comments) where cid = ?").run(built.cid);
    community._communityUpdateTrigger = true;
    await until(() => cycles > before.cycles, "the cycle after a new reply");
    log({ event: "host-new-reply", ...sentSince(before.sentBytes), usage: endPhase() });
}

// ---- one publish cycle after one vote on a reply ----
const votedReplies = db._db.prepare("select cid from comments where postCid = ? and depth = 1 order by rowid limit 2").all(target);
for (const reply of votedReplies) {
    const voter = await createSigner();
    const now = Math.floor(Date.now() / 1000);
    const before = { cycles, sentBytes };
    endPhase = startPhase("cycle after one vote on a reply", kuboPids());
    db.createTransaction();
    db.insertVotes([
        { commentCid: reply.cid, authorSignerAddress: voter.address, vote: 1, protocolVersion: "1.0.0", timestamp: now, insertedAt: now }
    ]);
    db.commitTransaction();
    community._communityUpdateTrigger = true;
    await until(() => cycles > before.cycles, "the cycle after a vote");
    log({ event: "host-vote", ...sentSince(before.sentBytes), usage: endPhase() });
}

// ---- hand over to the reader ----
const sample = (sql, ...params) =>
    db._db
        .prepare(sql)
        .pluck()
        .all(...params);
writeFileSync(
    path.join(dataDir, "board.json"),
    JSON.stringify({
        address: community.address,
        megaPostCid,
        megaReplies: MEGA_REPLIES,
        postCids: sample(
            "select c.cid from comments c join commentUpdates u using (cid) where c.depth = 0 and u.replyCount >= 5 order by random() limit 60"
        ),
        replyCids: sample("select cid from comments where depth >= 2 and postCid != ? order by random() limit 40", megaPostCid ?? ""),
        megaReplyCids: megaPostCid
            ? sample("select cid from comments where postCid = ? and depth = 1 order by random() limit 40", megaPostCid)
            : []
    })
);
endPhase = startPhase("idle while the reader loads", kuboPids());
await until(() => existsSync(path.join(dataDir, "reader-done")), "the reader");
log({ event: "host-while-read", usage: endPhase() });
dbSize(db, "end");
await community.stop();
await host.destroy();
process.exit(0);
