// Host write path: the block/page/MFS/IPNS operations a LocalCommunity update cycle does, done through a Kubo
// daemon over its RPC (how pkc-js does it today) vs in-process with Helia's building blocks (how a Helia-backed
// host would do it). Measures wall time and CPU: for Kubo, CPU is this process + the daemon (utime+stime from
// /proc), for Helia it is this process only (everything happens here).
//
// Not part of any CI glob. Needs a dedicated kubo daemon (not the test server's, whose load skews CPU numbers)
// and dist/ built:
//
//   BENCH_KUBO_URL=http://127.0.0.1:25101/api/v0 BENCH_KUBO_PID=<pid> node test/benchmarks/helia-vs-kubo/write-path-bench.mjs
//
// Env: BENCH_ROUNDS (default 5, median reported), BENCH_OUT (default .tmp/bench/helia-vs-kubo/write-path.json),
// BENCH_SECTIONS (comma list of blocks,pages,mfs,ipns; default all).

import fs from "node:fs";
import path from "node:path";
import { create as createKuboRpcClient } from "@pkcprotocol/kubo-rpc-client";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";
import { FsBlockstore } from "blockstore-fs";
import { MemoryDatastore } from "datastore-core";
import { Key } from "interface-datastore";
import { createHeliaLight } from "helia";
import { unixfs } from "@helia/unixfs";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { createIPNSRecord, marshalIPNSRecord } from "ipns";
import { writePostUpdatesToBucket } from "../../../dist/node/runtime/node/community/local-community/post-updates-bucket.js";
import { patchUnixFsDirectory } from "../../../dist/node/runtime/node/community/local-community/unixfs-directory-patch.js";
import { importer } from "ipfs-unixfs-importer";

const kuboUrl = process.env.BENCH_KUBO_URL || "http://127.0.0.1:25101/api/v0";
const kuboPid = Number(process.env.BENCH_KUBO_PID);
if (!kuboPid) throw Error("BENCH_KUBO_PID is required (the pid of the daemon behind BENCH_KUBO_URL)");
const rounds = Number(process.env.BENCH_ROUNDS || 5);
const outPath = process.env.BENCH_OUT || ".tmp/bench/helia-vs-kubo/write-path.json";
const sections = (process.env.BENCH_SECTIONS || "blocks,pages,mfs,ipns").split(",");
const workDir = path.resolve(".tmp/bench/helia-vs-kubo/write-path-helia");
fs.rmSync(workDir, { recursive: true, force: true });

const kubo = createKuboRpcClient({ url: kuboUrl });
const blockstore = new FsBlockstore(path.join(workDir, "blocks"));
await blockstore.open();
const datastore = new MemoryDatastore();
const helia = createHeliaLight({ blockstore, datastore });
await helia.start();
const heliaFs = unixfs(helia);

const clockTicks = 100; // USER_HZ on Linux
const daemonCpuMs = () => {
    const fields = fs.readFileSync(`/proc/${kuboPid}/stat`, "utf8").split(") ")[1].split(" ");
    return ((Number(fields[11]) + Number(fields[12])) / clockTicks) * 1000; // utime, stime
};
const selfCpuMs = () => {
    const usage = process.cpuUsage();
    return (usage.user + usage.system) / 1000;
};
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const measure = async (fn) => {
    const daemon0 = daemonCpuMs();
    const self0 = selfCpuMs();
    const t0 = performance.now();
    await fn();
    const wallMs = performance.now() - t0;
    return { wallMs, nodeCpuMs: selfCpuMs() - self0, daemonCpuMs: daemonCpuMs() - daemon0 };
};

const results = [];
const run = async ({ section, op, backend, fn, setup }) => {
    const samples = [];
    for (let round = 0; round < rounds; round++) {
        const input = setup ? await setup(round) : undefined;
        samples.push(await measure(() => fn(input, round)));
    }
    const row = {
        section,
        op,
        backend,
        wallMs: Number(median(samples.map((s) => s.wallMs)).toFixed(1)),
        nodeCpuMs: Number(median(samples.map((s) => s.nodeCpuMs)).toFixed(1)),
        daemonCpuMs: backend === "kubo" ? Number(median(samples.map((s) => s.daemonCpuMs)).toFixed(1)) : 0
    };
    row.totalCpuMs = Number((row.nodeCpuMs + row.daemonCpuMs).toFixed(1));
    results.push(row);
    console.log(JSON.stringify(row));
};

const textEncoder = new TextEncoder();
let uniq = 0;
const randomishBytes = (size) => {
    const head = textEncoder.encode(`${Date.now()}-${process.pid}-${++uniq}-${Math.random()}`);
    const bytes = new Uint8Array(size);
    bytes.set(head);
    for (let i = head.length; i < size; i++) bytes[i] = (i * 31 + uniq) & 0xff;
    return bytes;
};
const pLimitMap = async (items, concurrency, fn) => {
    let next = 0;
    await Promise.all(
        Array.from({ length: concurrency }, async () => {
            while (next < items.length) {
                const index = next++;
                await fn(items[index], index);
            }
        })
    );
};

// 1. Small blocks (CommentUpdate-sized), raw codec, hashed by whoever stores them
if (sections.includes("blocks")) {
    for (const [count, concurrency] of [
        [2000, 1],
        [2000, 16]
    ]) {
        const op = `put ${count} x 2KB blocks, concurrency ${concurrency}`;
        const setup = () => Array.from({ length: count }, () => randomishBytes(2000));
        await run({
            section: "blocks",
            op,
            backend: "kubo",
            setup,
            fn: (blocks) => pLimitMap(blocks, concurrency, (bytes) => kubo.block.put(bytes, { format: "raw", pin: false }))
        });
        await run({
            section: "blocks",
            op,
            backend: "helia",
            setup,
            fn: (blocks) =>
                pLimitMap(blocks, concurrency, async (bytes) => {
                    const cid = CID.createV1(raw.code, await sha256.digest(bytes));
                    await helia.blockstore.put(cid, bytes);
                })
        });
    }
    // reads back: what serving a page/comment from the local store costs
    const op = "get 2000 x 2KB blocks, concurrency 16";
    const stored = { kubo: [], helia: [] };
    for (let i = 0; i < 2000; i++) {
        const bytes = randomishBytes(2000);
        const cid = CID.createV1(raw.code, await sha256.digest(bytes));
        await kubo.block.put(bytes, { format: "raw", pin: false });
        await helia.blockstore.put(cid, bytes);
        stored.kubo.push(cid);
        stored.helia.push(cid);
    }
    await run({ section: "blocks", op, backend: "kubo", fn: () => pLimitMap(stored.kubo, 16, (cid) => kubo.block.get(cid)) });
    await run({
        section: "blocks",
        op,
        backend: "helia",
        fn: () =>
            pLimitMap(stored.helia, 16, async (cid) => {
                // blockstore-fs 4 / interface-blockstore 6 return an async iterable of chunks
                const result = helia.blockstore.get(cid);
                if (result && typeof result[Symbol.asyncIterator] === "function") for await (const chunk of result) void chunk;
                else await result;
            })
    });
}

// 2. Pages: JSON files added as UnixFS (CIDv0, dag-pb leaves, like kubo add's defaults pkc-js uses)
if (sections.includes("pages")) {
    for (const [count, size] of [
        [50, 50_000],
        [10, 1_000_000]
    ]) {
        const op = `add ${count} x ${size / 1000}KB pages`;
        const setup = () => Array.from({ length: count }, () => randomishBytes(size));
        await run({
            section: "pages",
            op,
            backend: "kubo",
            setup,
            fn: (pages) => pLimitMap(pages, 4, (bytes) => kubo.add(bytes, { pin: false, cidVersion: 0 }))
        });
        await run({
            section: "pages",
            op,
            backend: "helia",
            setup,
            fn: (pages) => pLimitMap(pages, 4, (bytes) => heliaFs.addBytes(bytes, { cidVersion: 0, rawLeaves: false }))
        });
    }
}

// 3. MFS postUpdates bucket: <root>/postUpdates/86400/<postCid>/update, `changed` posts rewritten per cycle.
//    Kubo: writePostUpdatesToBucket from dist (the production path: patch in node, CAR import, cp/rm/mv, stat).
//    Helia: @helia/unixfs cp on immutable directory CIDs up to a new root, plus one datastore put of the root
//    (what @helia/mfs does to remember it). Same files, same layout, same HAMT sharding (both shard >256KiB dirs).
if (sections.includes("mfs")) {
    const postCid = async (index) => CID.createV0(await sha256.digest(textEncoder.encode(`bench post ${index}`))).toString();
    let generation = 0;
    const updateFile = (cid) => textEncoder.encode(JSON.stringify({ cid, updatedAt: ++generation }).padEnd(2000, " "));
    const benchRoot = `helia-vs-kubo-bench-${Date.now()}`;
    const silentLog = Object.assign(() => {}, { trace: () => {}, error: () => {} });
    silentLog.child = () => silentLog;
    const makeCommunity = (address) => ({
        address,
        _log: silentLog,
        _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: kubo, url: kuboUrl, _clientOptions: { url: kuboUrl } }) },
        _dbHandler: { queryPublishedPostCidsOfBucket: () => [], forceUpdateOnAllCommentsWithCid: () => {}, commentExistsInDb: () => true },
        _postUpdatesBucketCids: new Map(),
        _postUpdatesBucketPendingCids: new Map(),
        _postUpdatesBucketsWithUnconfirmedRemovals: new Set()
    });
    const emptyDir = await heliaFs.addDirectory();
    const rootKey = new Key("/local/filesroot");
    const heliaState = {};
    // helia-cp: @helia/unixfs's own immutable-directory cp, one call per changed post
    const heliaCpWrite = async (bucketSize, posts) => {
        const state = heliaState[`cp${bucketSize}`];
        let bucket = state.bucket;
        for (const post of posts) {
            const fileCid = await heliaFs.addBytes(post.updateFileBytes, { cidVersion: 0, rawLeaves: false });
            const postDir = await heliaFs.cp(fileCid, emptyDir, "update", { force: true });
            bucket = await heliaFs.cp(postDir, bucket, post.postCid, { force: true });
        }
        const postUpdates = await heliaFs.cp(bucket, emptyDir, "86400", { force: true });
        const root = await heliaFs.cp(postUpdates, state.root, "postUpdates", { force: true });
        await datastore.put(rootKey, root.bytes);
        heliaState[`cp${bucketSize}`] = { bucket, root };
    };
    // helia-patch: pkc-js's own path (same importer settings, same in-node HAMT patcher) with the blocks put into
    // an in-process blockstore instead of CAR-imported into kubo and swapped in with cp/rm/mv/stat
    const getBytes = async (cid) => {
        const result = helia.blockstore.get(cid);
        if (result && typeof result[Symbol.asyncIterator] === "function") {
            const chunks = [];
            for await (const chunk of result) chunks.push(chunk);
            if (chunks.length === 1) return chunks[0];
            const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
            let offset = 0;
            for (const c of chunks) out.set(c, offset), (offset += c.length);
            return out;
        }
        return await result;
    };
    const putAll = (blocks) => Promise.all(blocks.map(({ cid, bytes }) => helia.blockstore.put(cid, bytes)));
    const heliaPatchWrite = async (bucketSize, posts) => {
        const state = heliaState[`patch${bucketSize}`];
        const entries = [];
        for await (const entry of importer(
            posts.map((post) => ({ path: `${post.postCid}/update`, content: post.updateFileBytes })),
            helia.blockstore,
            {
                profile: "unixfs-v0-2015",
                cidVersion: 0,
                rawLeaves: false,
                reduceSingleLeafToSelf: true,
                shardSplitThresholdBytes: 256 * 1024,
                wrapWithDirectory: false
            }
        ))
            if (entry.path && !entry.path.includes("/")) entries.push({ name: entry.path, cid: entry.cid, size: Number(entry.size) });
        const bucket = await patchUnixFsDirectory({
            directoryCid: state.bucket,
            entriesToPut: entries,
            getBlock: getBytes,
            shardSplitThresholdBytes: 256 * 1024
        });
        await putAll(bucket.newBlocks);
        const postUpdates = await patchUnixFsDirectory({
            directoryCid: undefined,
            entriesToPut: [{ name: "86400", cid: bucket.cid, size: 0 }],
            getBlock: getBytes,
            shardSplitThresholdBytes: 256 * 1024
        });
        await putAll(postUpdates.newBlocks);
        const root = await patchUnixFsDirectory({
            directoryCid: state.root,
            entriesToPut: [{ name: "postUpdates", cid: postUpdates.cid, size: 0 }],
            getBlock: getBytes,
            shardSplitThresholdBytes: 256 * 1024
        });
        await putAll(root.newBlocks);
        await datastore.put(rootKey, root.cid.bytes);
        heliaState[`patch${bucketSize}`] = { bucket: bucket.cid, root: root.cid };
    };
    try {
        for (const bucketSize of [1000, 5000]) {
            const cids = await Promise.all(Array.from({ length: bucketSize }, (_, index) => postCid(index)));
            const community = makeCommunity(`${benchRoot}-b${bucketSize}`);
            const bucketPath = `/${community.address}/postUpdates/86400`;
            const fresh = () => cids.map((cid) => ({ postCid: cid, updateFileBytes: updateFile(cid) }));
            // Build both buckets untimed first
            await writePostUpdatesToBucket({ community, bucketPath, posts: fresh() });
            heliaState[`cp${bucketSize}`] = { bucket: emptyDir, root: emptyDir };
            await heliaCpWrite(bucketSize, fresh());
            heliaState[`patch${bucketSize}`] = { bucket: undefined, root: undefined };
            await heliaPatchWrite(bucketSize, fresh());
            for (const changed of [1, 50, 500]) {
                const op = `bucket of ${bucketSize}, ${changed} posts changed`;
                const setup = (round) =>
                    Array.from({ length: changed }, (_, index) => {
                        const cid = cids[(round * 7919 + index * Math.max(1, Math.floor(bucketSize / changed))) % bucketSize];
                        return { postCid: cid, updateFileBytes: updateFile(cid) };
                    });
                await run({
                    section: "mfs",
                    op,
                    backend: "kubo",
                    setup,
                    fn: (posts) => writePostUpdatesToBucket({ community, bucketPath, posts })
                });
                await run({ section: "mfs", op, backend: "helia-patch", setup, fn: (posts) => heliaPatchWrite(bucketSize, posts) });
                await run({ section: "mfs", op, backend: "helia-cp", setup, fn: (posts) => heliaCpWrite(bucketSize, posts) });
            }
        }
    } finally {
        for (const size of [1000, 5000]) await kubo.files.rm(`/${benchRoot}-b${size}`, { recursive: true }).catch(() => undefined);
    }
}

// 4. IPNS publish of a community record (offline: routing is not part of this comparison)
if (sections.includes("ipns")) {
    const count = 50;
    const keyName = `helia-vs-kubo-bench-${Date.now()}`;
    await kubo.key.gen(keyName, { type: "ed25519" });
    const privateKey = await generateKeyPair("Ed25519");
    const value = CID.parse("QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn");
    let sequence = 0n;
    try {
        await run({
            section: "ipns",
            op: `publish ${count} records sequentially`,
            backend: "kubo",
            fn: async () => {
                for (let i = 0; i < count; i++)
                    await kubo.name.publish(`/ipfs/${value}`, { key: keyName, allowOffline: true, resolve: false, lifetime: "72h" });
            }
        });
        await run({
            section: "ipns",
            op: `publish ${count} records sequentially`,
            backend: "helia",
            fn: async () => {
                for (let i = 0; i < count; i++) {
                    const record = await createIPNSRecord(privateKey, `/ipfs/${value}`, ++sequence, 72 * 60 * 60 * 1000);
                    await datastore.put(new Key(`/ipns/${privateKey.publicKey.toString()}`), marshalIPNSRecord(record));
                }
            }
        });
    } finally {
        await kubo.key.rm(keyName).catch(() => undefined);
    }
}

await helia.stop();
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ kuboUrl, rounds, results }, null, 2));
console.table(results);
console.log(`Results written to ${outPath}`);
