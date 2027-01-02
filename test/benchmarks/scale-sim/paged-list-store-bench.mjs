// What one change costs in the database-backed page store of issue #778, at several list sizes: a list is loaded into
// an on-disk database and flushed, then single entries are moved one at a time, each in its own transaction with its
// own flush, the way a publication reaches a post list. Reports time and blocks per change and database bytes per entry.
//
//   node paged-list-store-bench.mjs <work dir> [sizes, default 100000,1000000,10000000] [changes, default 2000]
// Run `npm run build` first.
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { PagedListStore } from "../../../dist/node/runtime/node/community/local-community/paged-list-store.js";

const [workDir, sizesArg, changesArg] = process.argv.slice(2);
const sizes = (sizesArg ?? "100000,1000000,10000000").split(",").map(Number);
const CHANGES = Number(changesArg ?? 2000);
mkdirSync(workDir, { recursive: true });
const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
// 46 characters like a CIDv0, different for every number
const cidOf = (prefix, n) => {
    let text = "";
    for (let value = n; text.length < 10; value = Math.floor(value / 58)) text += base58[value % 58];
    return ("Qm" + prefix + text).padEnd(46, "x");
};
let seed = 1;
const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

for (const size of sizes) {
    const file = path.join(workDir, `store-${size}.sqlite`);
    rmSync(file, { force: true });
    const db = new Database(file);
    db.pragma("journal_mode = WAL");
    // the cid of a comment's current update, as the comments' own tables would give it
    const updateVersion = new Map();
    const store = new PagedListStore({
        db,
        resolveEntries: (ids) =>
            new Map(ids.map((id) => [id, { cid: cidOf("E", id), updateCid: cidOf("V" + (updateVersion.get(id) ?? ""), id) }]))
    });
    store.createTablesIfNeeded();
    const list = { kind: "posts", ownerCid: "", sort: "hot" };

    let started = performance.now();
    for (let from = 0; from < size; from += 50_000)
        db.transaction(() => {
            for (let i = from; i < Math.min(size, from + 50_000); i++)
                store.putEntry({ list, id: i, cid: cidOf("E", i), sortValues: [random() * 1e6] });
        })();
    const loadSeconds = (performance.now() - started) / 1000;
    started = performance.now();
    db.transaction(() => store.flush(list))();
    const firstFlushSeconds = (performance.now() - started) / 1000;
    const firstBlocks = db.prepare("SELECT COUNT(*) AS n, SUM(LENGTH(bytes)) AS bytes FROM pagedListBlocksToPut").get();
    db.exec("DELETE FROM pagedListBlocksToPut");
    db.pragma("wal_checkpoint(TRUNCATE)");
    // the store's own tables and indexes, without the pages the sent blocks and the flushed changes left free
    const storeBytes = db
        .prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat WHERE name LIKE '%pagedList%' GROUP BY name ORDER BY bytes DESC")
        .all();
    const levels = db.prepare("SELECT MAX(level) AS top FROM pagedListNodes").get().top;

    const times = [];
    const blocks = [];
    const bytes = [];
    const cpuBefore = process.cpuUsage();
    for (let change = 0; change < CHANGES; change++) {
        const i = Math.floor(random() * size);
        const begin = performance.now();
        db.transaction(() => {
            // a vote: the entry gets a new update and moves in the order
            updateVersion.set(i, change % 50);
            store.putEntry({ list, id: i, cid: cidOf("E", i), sortValues: [random() * 1e6] });
            store.flush(list);
        })();
        times.push(performance.now() - begin);
        const sent = db.prepare("SELECT COUNT(*) AS n, SUM(LENGTH(bytes)) AS bytes FROM pagedListBlocksToPut").get();
        blocks.push(sent.n);
        bytes.push(sent.bytes ?? 0);
        db.exec("DELETE FROM pagedListBlocksToPut");
    }
    const cpu = process.cpuUsage(cpuBefore);
    console.log(
        JSON.stringify({
            entries: size,
            loadSeconds: Math.round(loadSeconds * 10) / 10,
            firstFlushSeconds: Math.round(firstFlushSeconds * 10) / 10,
            firstFlushBlocks: firstBlocks.n,
            firstFlushMB: Math.round(firstBlocks.bytes / 1048576),
            indexLevels: levels,
            databaseBytesPerEntry: Math.round(storeBytes.reduce((sum, table) => sum + table.bytes, 0) / size),
            databaseBytesPerEntryByTable: Object.fromEntries(storeBytes.map((table) => [table.name, Math.round(table.bytes / size)])),
            changes: CHANGES,
            medianMsPerChange: Math.round(median(times) * 100) / 100,
            p99MsPerChange: Math.round([...times].sort((a, b) => a - b)[Math.floor(CHANGES * 0.99)] * 100) / 100,
            maxMsPerChange: Math.round(Math.max(...times) * 100) / 100,
            cpuMsPerChange: Math.round(((cpu.user + cpu.system) / 1000 / CHANGES) * 100) / 100,
            medianBlocksPerChange: median(blocks),
            maxBlocksPerChange: Math.max(...blocks),
            medianKBPerChange: Math.round(median(bytes) / 102.4) / 10,
            rssMB: Math.round(process.memoryUsage.rss() / 1048576)
        })
    );
    db.close();
    rmSync(file, { force: true });
    rmSync(file + "-wal", { force: true });
    rmSync(file + "-shm", { force: true });
}
