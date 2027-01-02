// Checks the sampled structures of structures.mjs against exact builds (issue #763):
//   node test/benchmarks/scale-sim/validate.mjs
// 1. Folder: a real HAMT over sha256 of n names, against the sampled one: mean bytes and depth of a lookup path.
// 2. PagedList: a real ordered list with hash-defined page cuts: how many pages one insert and one move change.
import { createHash } from "node:crypto";
import { BYTES, Folder, mulberry32 } from "./structures.mjs";

function exactHamtPathStats(n, fanout, samples) {
    const bits = Math.log2(fanout);
    const digitsOf = (i) => {
        const digest = createHash("sha256")
            .update("name" + i)
            .digest();
        const digits = [];
        let acc = 0n;
        for (const byte of digest.subarray(0, 12)) acc = (acc << 8n) | BigInt(byte);
        for (let level = 0; level < Math.min(8, Math.floor(96 / bits)); level++)
            digits.push(Number((acc >> BigInt(96 - bits * (level + 1))) & BigInt(fanout - 1)));
        return digits;
    };
    // trie: prefix -> Map(digit -> count of keys)
    const nodes = new Map([["", new Map()]]);
    const all = [];
    for (let i = 0; i < n; i++) {
        const digits = digitsOf(i);
        all.push(digits);
        let prefix = "";
        for (let level = 0; level < digits.length; level++) {
            let node = nodes.get(prefix);
            if (!node) nodes.set(prefix, (node = new Map()));
            node.set(digits[level], (node.get(digits[level]) ?? 0) + 1);
            prefix += digits[level] + ".";
        }
    }
    let bytes = 0;
    let depth = 0;
    const random = mulberry32(5);
    for (let s = 0; s < samples; s++) {
        const digits = all[Math.floor(random() * n)];
        let prefix = "";
        for (let level = 0; level < digits.length; level++) {
            const node = nodes.get(prefix);
            bytes += BYTES.dirNode + node.size * BYTES.dirEntry;
            depth++;
            if (node.get(digits[level]) < 2) break;
            prefix += digits[level] + ".";
        }
    }
    return { bytes: bytes / samples, depth: depth / samples };
}

function sampledHamtPathStats(n, fanout, samples) {
    const folder = new Folder({ id: "v" + n, entries: n, fanout, shardAtBytes: 0 });
    let bytes = 0;
    let depth = 0;
    for (let s = 0; s < samples; s++) {
        const path = folder.path("name" + s * 7919);
        depth += path.length;
        for (const node of path) bytes += node.bytes;
    }
    return { bytes: bytes / samples, depth: depth / samples };
}

console.log("Folder (HAMT): mean lookup path, exact build against the sampled model");
console.log("entries  fanout  exact bytes  model bytes  exact depth  model depth");
for (const fanout of [256, 16])
    for (const n of fanout === 16 ? [1_000, 10_000, 100_000] : [1_000, 10_000, 100_000, 1_000_000]) {
        const exact = exactHamtPathStats(n, fanout, 2000);
        const model = sampledHamtPathStats(n, fanout, 2000);
        console.log(
            [n, fanout, Math.round(exact.bytes), Math.round(model.bytes), exact.depth.toFixed(2), model.depth.toFixed(2)]
                .map((v) => String(v).padStart(11))
                .join(" ")
        );
    }

// ---- pages with hash-defined cuts ----
const PAGE = 50;
const endsPage = (id) =>
    createHash("sha256")
        .update("entry" + id)
        .digest()
        .readUInt32BE(0) %
        PAGE ===
    0;
const pagesOf = (order) => {
    const pages = new Set();
    let current = [];
    for (const id of order) {
        current.push(id);
        if (endsPage(id)) {
            pages.add(current.join(","));
            current = [];
        }
    }
    if (current.length) pages.add(current.join(","));
    return pages;
};
const changed = (before, after) => {
    let count = 0;
    for (const page of after) if (!before.has(page)) count++;
    return count;
};

const random = mulberry32(9);
let order = Array.from({ length: 20_000 }, (_, i) => i);
let nextId = order.length;
let pages = pagesOf(order);
const lengths = [...pages].map((page) => page.split(",").length).sort((a, b) => a - b);
const tally = { insertFront: [], insertRandom: [], move: [] };
for (let i = 0; i < 300; i++) {
    for (const kind of Object.keys(tally)) {
        if (kind === "insertFront") order.unshift(nextId++);
        else if (kind === "insertRandom") order.splice(Math.floor(random() * order.length), 0, nextId++);
        else {
            const [id] = order.splice(Math.floor(random() * order.length), 1);
            order.splice(Math.floor(random() * order.length), 0, id);
        }
        const after = pagesOf(order);
        tally[kind].push(changed(pages, after));
        pages = after;
    }
}
console.log("\nPagedList: pages rewritten by one change, exact build of 20,000 entries, 300 changes of each kind");
for (const [kind, counts] of Object.entries(tally))
    console.log(
        kind.padEnd(13),
        "mean",
        (counts.reduce((a, b) => a + b, 0) / counts.length).toFixed(2),
        "max",
        Math.max(...counts),
        "of",
        pages.size,
        "pages"
    );
console.log(
    "page length: mean",
    (lengths.reduce((a, b) => a + b, 0) / lengths.length).toFixed(1),
    "median",
    lengths[lengths.length >> 1],
    "p99",
    lengths[Math.floor(lengths.length * 0.99)],
    "max",
    lengths[lengths.length - 1]
);
