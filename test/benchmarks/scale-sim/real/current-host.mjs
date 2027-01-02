// The current code as a host (issue #763): a real LocalCommunity of this checkout hosts a seeded board on the host
// Kubo node, and times one publish cycle after a single new reply with the bytes it sends to Kubo. current-read.mjs is
// the remote reader. CPU and memory of this process and of the daemon are reported per phase.
//
//   node current-host.mjs <host api port> <data dir>     then, while it waits: node current-read.mjs <reader api port> <data dir>
// The host writes <data dir>/board.json when the board is published and stops when <data dir>/reader-done appears.
// Env: COMMENTS (100000), REPLIES_PER_POST (20), MEGA_REPLIES (0), POSTS_PER_AUTHOR (1), HOST_KUBO_PID (to meter the daemon)
import path from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import PKC from "../../../../dist/node/index.js";
import { createSigner } from "../../../../dist/node/signer/index.js";
import { kuboPids, startPhase } from "./meter.mjs";

const [hostPort, dataDir] = process.argv.slice(2);
const env = (name, fallback) => (process.env[name] ? Number(process.env[name]) : fallback);
const COMMENTS = env("COMMENTS", 100_000);
const REPLIES_PER_POST = env("REPLIES_PER_POST", 20);
const MEGA_REPLIES = env("MEGA_REPLIES", 0);
// one author signer per this many posts; every comment is signed by one of them
const POSTS_PER_AUTHOR = env("POSTS_PER_AUTHOR", 1);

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

// ---- host ----
const host = await PKC({ ...options(hostPort), dataPath: path.join(dataDir, "host") });
host.on("error", (error) => console.error("host pkc", error.message));
const community = await host.createCommunity({});
community.on("error", (error) => console.error("host community", error.message));
await community.edit({ settings: { ...community.settings, challenges: [] } });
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
    firstPostTimestamp: now - 30 * 86400 - posts * 60
});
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
        firstPostTimestamp: now - 20 * 86400
    });
    megaPostCid = mega.newestPostCid;
    seeded = { ...seeded, comments: seeded.comments + mega.comments };
}
db._backfillApprovedCommentNumbers?.();
log({ event: "seeded", comments: seeded.comments, posts, megaReplies: MEGA_REPLIES, usage: endPhase() });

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

endPhase = startPhase("start and first record", kuboPids());
await community.start();
await until(() => cycles >= 1 && typeof community.updatedAt === "number", "the first record", 10_800_000);
log({ event: "first-record", sentMB: Math.round(sentBytes / 1048576), usage: endPhase() });

// ---- one publish cycle after one new reply ----
const target = db._db
    .prepare("select cid from comments where depth = 0 order by rowid desc limit 1 offset ?")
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
    community._communityUpdateTrigger = true;
    await until(() => cycles > before.cycles, "the cycle after a new reply");
    log({ event: "host-new-reply", sentMB: Math.round(((sentBytes - before.sentBytes) / 1048576) * 10) / 10, usage: endPhase() });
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
await community.stop();
await host.destroy();
process.exit(0);
