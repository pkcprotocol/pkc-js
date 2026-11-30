// Summarizes a V8 sampling heap profile (.heapprofile, written by idle-communities-bench.mjs with
// BENCH_HEAP_PROFILE=1): the memory still alive when the profile was read, by the code that allocated it.
//
//   node test/benchmarks/heapprofile-summary.mjs <file.heapprofile> [communities] [rows]
//
// With a community count every size is also given per community, in KB. Three tables:
//   by function   the function that made the allocation
//   by pkc-js     the nearest pkc-js function on the allocating stack (dist/node, not node_modules). Only the
//                 synchronous stack is known, so an allocation made after an await is charged to the function that
//                 resumed, not to the one that started the work
//   by package    the npm package of the allocating function, or "pkc-js", "node" (builtins) or "v8" (no script)
// The sizes are estimates from samples; they add up to about the used JS heap, not to the RSS.
import { readFileSync } from "node:fs";

const [file, communitiesArgument, rowsArgument] = process.argv.slice(2);
if (!file) {
    console.error("Usage: node test/benchmarks/heapprofile-summary.mjs <file.heapprofile> [communities] [rows]");
    process.exit(1);
}
const communities = communitiesArgument ? Number(communitiesArgument) : undefined;
const rows = rowsArgument ? Number(rowsArgument) : 25;
const { head } = JSON.parse(readFileSync(file, "utf8"));

const shortUrl = (url) => {
    if (!url) return "";
    const modules = url.lastIndexOf("node_modules/");
    if (modules >= 0) return url.slice(modules);
    const dist = url.indexOf("dist/node/");
    return dist >= 0 ? url.slice(dist) : url;
};
const label = ({ functionName, url, lineNumber }) => `${functionName || "(anonymous)"} ${shortUrl(url)}${url ? `:${lineNumber + 1}` : ""}`;
const isPkc = ({ url }) => Boolean(url) && url.includes("dist/node/") && !url.includes("node_modules/");
const packageOf = ({ url }) => {
    if (!url) return "v8";
    const modules = url.lastIndexOf("node_modules/");
    if (modules >= 0) {
        const parts = url.slice(modules + "node_modules/".length).split("/");
        return parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
    }
    if (url.startsWith("node:")) return "node";
    return isPkc({ url }) ? "pkc-js" : url;
};

const byFunction = new Map();
const byPkcFrame = new Map();
const byPackage = new Map();
const add = (map, key, size) => map.set(key, (map.get(key) ?? 0) + size);
let total = 0;
// iterative: a deep stack would overflow a recursive walk
const pending = [{ node: head, pkcFrame: "(no pkc-js function on the stack)" }];
while (pending.length > 0) {
    const { node, pkcFrame } = pending.pop();
    const nearest = isPkc(node.callFrame) ? label(node.callFrame) : pkcFrame;
    if (node.selfSize > 0) {
        total += node.selfSize;
        add(byFunction, label(node.callFrame), node.selfSize);
        add(byPkcFrame, nearest, node.selfSize);
        add(byPackage, packageOf(node.callFrame), node.selfSize);
    }
    for (const child of node.children ?? []) pending.push({ node: child, pkcFrame: nearest });
}

const mb = (bytes) => (bytes / 1048576).toFixed(1).padStart(9);
const perCommunity = (bytes) => (communities ? `${(bytes / 1024 / communities).toFixed(2).padStart(8)} KB ` : "");
const print = (title, map) => {
    console.log(`\n${title}\n${"MB".padStart(9)}  ${communities ? "per community  " : ""}share`);
    for (const [key, size] of [...map].sort((a, b) => b[1] - a[1]).slice(0, rows))
        console.log(`${mb(size)}  ${perCommunity(size)}${((size / total) * 100).toFixed(1).padStart(5)}%  ${key}`);
};
console.log(
    `live sampled allocations: ${mb(total).trim()} MB${communities ? `, ${(total / 1024 / communities).toFixed(1)} KB per community over ${communities}` : ""}`
);
print("by function", byFunction);
print("by nearest pkc-js function", byPkcFrame);
print("by package", byPackage);
