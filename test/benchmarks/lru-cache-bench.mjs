// What pkc-js's own LRUCache (src/lru-cache.ts, issue #607) costs in memory and time, next to the `lru-cache` package
// it replaced when that package can still be imported (it is no longer a dependency; `npm i --no-save lru-cache@10.1.0`
// brings it back for a comparison). NOT part of any CI glob; run manually with dist/ freshly built:
//
//   node --expose-gc test/benchmarks/lru-cache-bench.mjs
//
// It prints, per implementation:
//   emptyKb     heap held by one empty cache of max 1,000 with a ttl, which is what a started community holds five of
//   fullKb      heap held by one such cache once it stores 1,000 entries
//   setMs/getMs/missMs  one million sets of new keys, hits and misses on a cache of max 100,000, the size of the
//               largest cache of a PKC instance
// With both implementations present it also replays random operations on the two and fails if they ever disagree.
import { setTimeout as delay } from "node:timers/promises";
import { LRUCache as OwnLRUCache } from "../../dist/node/lru-cache.js";

const packageLRUCache = await import("lru-cache").then(
    (module) => module.LRUCache,
    () => undefined
);
if (!global.gc) {
    console.error("Run with --expose-gc");
    process.exit(1);
}
const heapUsed = () => {
    global.gc();
    return process.memoryUsage().heapUsed;
};
const round = (value) => Number(value.toFixed(1));

const measure = (name, Cache) => {
    const count = 2000;
    const before = heapUsed();
    const caches = Array.from({ length: count }, () => new Cache({ max: 1000, ttl: 600_000 }));
    const empty = heapUsed();
    for (const cache of caches.slice(0, 100)) for (let i = 0; i < 1000; i++) cache.set(`key-${i}`, true);
    const filled = heapUsed();

    const large = new Cache({ max: 100_000 });
    const keys = Array.from({ length: 1_000_000 }, (_, i) => `Qm${i.toString(36)}`);
    let start = performance.now();
    for (const key of keys) large.set(key, true);
    const setMs = performance.now() - start;
    const present = keys.slice(-100_000);
    let hits = 0;
    start = performance.now();
    for (let round = 0; round < 10; round++) for (const key of present) if (large.get(key)) hits++;
    const getMs = performance.now() - start;
    const absent = keys.slice(0, 100_000);
    start = performance.now();
    for (let round = 0; round < 10; round++) for (const key of absent) if (large.get(key)) hits++;
    const missMs = performance.now() - start;
    if (hits !== 1_000_000) throw new Error(`${name}: expected 1,000,000 hits, got ${hits}`);
    console.log(
        JSON.stringify({
            name,
            emptyKb: round((empty - before) / 1024 / count),
            fullKb: round((filled - empty) / 1024 / 100 + (empty - before) / 1024 / count),
            setMs: round(setMs),
            getMs: round(getMs),
            missMs: round(missMs)
        })
    );
    return caches.length;
};

// Random operations on both, every answer compared
const compare = async () => {
    let seed = 42;
    const random = (below) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % below;
    };
    const own = new OwnLRUCache({ max: 50 });
    const theirs = new packageLRUCache({ max: 50 });
    for (let step = 0; step < 200_000; step++) {
        const key = `k${random(120)}`;
        const operation = random(10);
        let answers;
        if (operation < 4) answers = [own.set(key, step) === own, theirs.set(key, step) === theirs];
        else if (operation < 7) answers = [own.get(key), theirs.get(key)];
        else if (operation < 8) answers = [own.has(key), theirs.has(key)];
        else if (operation < 9) answers = [own.delete(key), theirs.delete(key)];
        else answers = [[...own.values()].join(), [...theirs.values()].join()];
        if (answers[0] !== answers[1] || own.size !== theirs.size)
            throw new Error(
                `step ${step}, operation ${operation} on ${key}: own ${answers[0]} (size ${own.size}), lru-cache ${answers[1]} (size ${theirs.size})`
            );
    }
    // expiry, in real time: both read performance.now()
    const ownTimed = new OwnLRUCache({ max: 50, ttl: 200 });
    const theirsTimed = new packageLRUCache({ max: 50, ttl: 200 });
    const observe = (cache) => [cache.has("a"), cache.has("b"), cache.has("c"), [...cache.values()].join(), cache.size].join("|");
    for (const cache of [ownTimed, theirsTimed]) cache.set("a", 1).set("b", 2, { ttl: 1000 }).set("c", 3);
    const timeline = [];
    for (const waitMs of [100, 150, 0]) {
        await delay(waitMs);
        if (waitMs === 100) for (const cache of [ownTimed, theirsTimed]) cache.get("a"), cache.set("c", 4);
        const pair = [observe(ownTimed), observe(theirsTimed)];
        if (waitMs === 0)
            pair.push(
                String(ownTimed.get("a", { allowStale: true })),
                String(theirsTimed.get("a", { allowStale: true })),
                observe(ownTimed),
                observe(theirsTimed)
            );
        timeline.push(pair);
    }
    for (const pair of timeline)
        for (let i = 0; i < pair.length; i += 2)
            if (pair[i] !== pair[i + 1]) throw new Error(`expiry differs: own ${pair[i]}, lru-cache ${pair[i + 1]}`);
    console.log("200,000 random operations and the expiry timeline gave the same answers on both");
};

measure("own", OwnLRUCache);
if (packageLRUCache) {
    measure("lru-cache", packageLRUCache);
    await compare();
} else console.log("lru-cache is not installed: nothing to compare with");
