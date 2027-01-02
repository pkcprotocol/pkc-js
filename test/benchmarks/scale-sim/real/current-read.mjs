// The current code as a remote reader (issue #763): a real pkc-js client on the reader node, behind the latency proxy,
// performs the actions proto-read.mjs times against the new design, on the board current-host.mjs published.
//
//   node current-read.mjs <reader api port> <data dir>
// Env: SAMPLES (12), READER_KUBO_PID and HOST_KUBO_PID (to meter the daemons)
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import PKC from "../../../../dist/node/index.js";
import { kuboPids, startPhase } from "./meter.mjs";

const [readerPort, dataDir] = process.argv.slice(2);
const SAMPLES = process.env.SAMPLES ? Number(process.env.SAMPLES) : 12;
const board = JSON.parse(readFileSync(path.join(dataDir, "board.json"), "utf8"));
const url = `http://127.0.0.1:${readerPort}/api/v0`;
const until = async (condition, label, timeoutMs = 600_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) throw Error("timed out waiting for " + label);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
};
const log = (event) => console.log(JSON.stringify(event));
const endPhase = startPhase("reader actions, current code", kuboPids());
let started;

const reader = await PKC({
    kuboRpcClientsOptions: [url],
    pubsubKuboRpcClientsOptions: [url],
    httpRoutersOptions: [],
    dataPath: undefined,
    noData: true
});
reader.on("error", (error) => console.error("reader pkc", error.message));
const measure = async (name, run) => {
    const times = [];
    for (let i = 0; i < SAMPLES; i++) {
        const begin = performance.now();
        if ((await run(i)) === false) break;
        times.push(performance.now() - begin);
    }
    const first = Math.round(times[0]);
    times.sort((a, b) => a - b);
    log({
        event: "reader",
        action: name,
        medianMs: Math.round(times[times.length >> 1]),
        p90Ms: Math.round(times[Math.floor(times.length * 0.9)]),
        firstMs: first,
        samples: times.length
    });
};
const loadComment = async (cid) => {
    const comment = await reader.createComment({ cid });
    comment.on("error", () => {});
    await comment.update();
    await until(() => typeof comment.updatedAt === "number", "the update of " + cid, 300_000);
    await comment.stop();
};

started = performance.now();
const remote = await reader.createCommunity({ address: board.address });
remote.on("error", (error) => console.error("reader community", error.message));
await remote.update();
await until(() => typeof remote.updatedAt === "number", "the community on the reader");
log({
    event: "reader",
    action: "first load of the community, IPNS included",
    medianMs: Math.round(performance.now() - started),
    samples: 1
});

const sortName = Object.keys(remote.posts.pages)[0] ?? Object.keys(remote.posts.pageCids)[0];
let nextCid = remote.posts.pages[sortName]?.nextCid ?? remote.posts.pageCids[sortName];
await measure(`the next page of ${sortName} after the front page`, async () => {
    if (!nextCid) return false;
    const page = await remote.posts.getPage({ cid: nextCid });
    nextCid = page.nextCid;
});

const { postCids, replyCids, megaPostCid, megaReplyCids: megaReplies, megaReplies: MEGA_REPLIES } = board;
await measure("a post by its cid, with its update and its first replies", (i) => loadComment(postCids[i]));
await measure("direct link to a reply: the reply and its update", (i) => loadComment(replyCids[i]));
if (megaPostCid) {
    await measure(`the ${MEGA_REPLIES}-reply post by its cid, with its update and first replies`, () => loadComment(megaPostCid));
    await measure(`direct link to a reply in the ${MEGA_REPLIES}-reply thread`, (i) => loadComment(megaReplies[i]));
}

await remote.stop();
await reader.destroy();
log({ event: "reader-usage", usage: endPhase() });
writeFileSync(path.join(dataDir, "reader-done"), "");
process.exit(0);
