import { describe, it, expect, vi, afterEach } from "vitest";
import { LRUCache } from "../../dist/node/lru-cache.js";

// The cache pkc-js uses in place of the `lru-cache` package (issue #607): same options and methods, but its memory
// follows what is stored in it.
describe("LRUCache", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("stores and returns values", () => {
        const cache = new LRUCache<string, number>({ max: 3 });
        expect(cache.get("a")).to.equal(undefined);
        expect(cache.has("a")).to.equal(false);
        expect(cache.set("a", 1)).to.equal(cache);
        expect(cache.get("a")).to.equal(1);
        expect(cache.has("a")).to.equal(true);
        expect(cache.size).to.equal(1);
    });

    it("stores falsy values", () => {
        const cache = new LRUCache<string, boolean | number | string>({ max: 3 });
        cache.set("false", false).set("zero", 0).set("empty", "");
        expect(cache.get("false")).to.equal(false);
        expect(cache.get("zero")).to.equal(0);
        expect(cache.get("empty")).to.equal("");
        expect(cache.has("false")).to.equal(true);
    });

    it("removes the least recently used entry when one more than max is stored", () => {
        const cache = new LRUCache<string, number>({ max: 2 });
        cache.set("a", 1).set("b", 2).set("c", 3);
        expect(cache.has("a")).to.equal(false);
        expect(cache.get("b")).to.equal(2);
        expect(cache.get("c")).to.equal(3);
        expect(cache.size).to.equal(2);
    });

    it("a get counts as a use, a has does not", () => {
        const cache = new LRUCache<string, number>({ max: 2 });
        cache.set("a", 1).set("b", 2);
        cache.get("a");
        cache.set("c", 3); // "b" is now the least recently used
        expect(cache.has("b")).to.equal(false);
        expect(cache.has("a")).to.equal(true);

        cache.has("a");
        cache.set("d", 4); // has() did not save "a"
        expect(cache.has("a")).to.equal(false);
        expect([...cache.values()]).to.deep.equal([4, 3]);
    });

    it("setting an existing key replaces its value, counts as a use and evicts nothing", () => {
        const cache = new LRUCache<string, number>({ max: 2 });
        cache.set("a", 1).set("b", 2);
        cache.set("a", 10);
        expect(cache.size).to.equal(2);
        cache.set("c", 3);
        expect(cache.has("b")).to.equal(false);
        expect(cache.get("a")).to.equal(10);
    });

    it("deletes and clears", () => {
        const cache = new LRUCache<string, number>({ max: 3 });
        cache.set("a", 1).set("b", 2);
        expect(cache.delete("a")).to.equal(true);
        expect(cache.delete("a")).to.equal(false);
        expect(cache.has("a")).to.equal(false);
        cache.clear();
        expect(cache.size).to.equal(0);
        expect(cache.get("b")).to.equal(undefined);
    });

    it("values() and forEach() go from the most to the least recently used", () => {
        const cache = new LRUCache<string, number>({ max: 3 });
        cache.set("a", 1).set("b", 2).set("c", 3);
        cache.get("a");
        expect([...cache.values()]).to.deep.equal([1, 3, 2]);
        const seen: [number, string][] = [];
        cache.forEach((value, key, self) => {
            expect(self).to.equal(cache);
            seen.push([value, key]);
        });
        expect(seen).to.deep.equal([
            [1, "a"],
            [3, "c"],
            [2, "b"]
        ]);
    });

    it("an entry expires ttl milliseconds after it was set", () => {
        vi.useFakeTimers();
        const cache = new LRUCache<string, number>({ max: 3, ttl: 1000 });
        cache.set("a", 1);
        vi.advanceTimersByTime(1000);
        expect(cache.get("a")).to.equal(1);
        vi.advanceTimersByTime(1);
        expect(cache.has("a")).to.equal(false);
        expect([...cache.values()]).to.deep.equal([]);
        expect(cache.size).to.equal(1); // nothing removed it yet
        expect(cache.get("a")).to.equal(undefined);
        expect(cache.size).to.equal(0); // the lookup did
    });

    it("a get does not extend the life of an entry, a set does", () => {
        vi.useFakeTimers();
        const cache = new LRUCache<string, number>({ max: 3, ttl: 1000 });
        cache.set("read", 1).set("written", 2);
        vi.advanceTimersByTime(600);
        expect(cache.get("read")).to.equal(1);
        cache.set("written", 3);
        vi.advanceTimersByTime(600);
        expect(cache.get("read")).to.equal(undefined);
        expect(cache.get("written")).to.equal(3);
    });

    it("a set can give one entry its own ttl", () => {
        vi.useFakeTimers();
        const cache = new LRUCache<string, number>({ max: 3, ttl: 1000 });
        cache.set("short", 1, { ttl: 100 }).set("default", 2).set("long", 3, { ttl: 5000 });
        vi.advanceTimersByTime(101);
        expect(cache.has("short")).to.equal(false);
        expect(cache.has("default")).to.equal(true);
        vi.advanceTimersByTime(1000);
        expect(cache.has("default")).to.equal(false);
        expect(cache.get("long")).to.equal(3);

        const withoutDefault = new LRUCache<string, number>({ max: 3 });
        withoutDefault.set("a", 1, { ttl: 100 }).set("b", 2);
        vi.advanceTimersByTime(101);
        expect(withoutDefault.has("a")).to.equal(false);
        expect(withoutDefault.has("b")).to.equal(true);
    });

    it("get with allowStale returns an expired value once, and removes it", () => {
        vi.useFakeTimers();
        const cache = new LRUCache<string, number>({ max: 3, ttl: 1000 });
        cache.set("a", 1);
        expect(cache.get("a", { allowStale: true })).to.equal(1);
        vi.advanceTimersByTime(1001);
        expect(cache.get("a", { allowStale: true })).to.equal(1);
        expect(cache.size).to.equal(0);
        expect(cache.get("a", { allowStale: true })).to.equal(undefined);
    });

    it("getRemainingTTL() tells how long an entry has left", () => {
        vi.useFakeTimers();
        const cache = new LRUCache<string, number>({ max: 3, ttl: 1000 });
        cache.set("a", 1).set("b", 2, { ttl: 5000 });
        vi.advanceTimersByTime(400);
        expect(cache.getRemainingTTL("a")).to.equal(600);
        expect(cache.getRemainingTTL("b")).to.equal(4600);
        expect(cache.getRemainingTTL("absent")).to.equal(0);
        expect(new LRUCache<string, number>({ max: 3 }).set("a", 1).getRemainingTTL("a")).to.equal(Infinity);
    });

    it("without a ttl nothing expires", () => {
        vi.useFakeTimers();
        const cache = new LRUCache<string, number>({ max: 3 });
        cache.set("a", 1);
        vi.advanceTimersByTime(10 * 365 * 24 * 60 * 60 * 1000);
        expect(cache.get("a")).to.equal(1);
    });

    it("rejects a max or a ttl it cannot honour", () => {
        expect(() => new LRUCache({ max: 0 })).to.throw(TypeError);
        expect(() => new LRUCache({ max: 1.5 })).to.throw(TypeError);
        expect(() => new LRUCache({ max: -1 })).to.throw(TypeError);
        expect(() => new LRUCache({ max: 1, ttl: 0 })).to.throw(TypeError);
        expect(() => new LRUCache({ max: 1, ttl: Number.NaN })).to.throw(TypeError);
    });

    it("keeps to max over many more sets than max", () => {
        const cache = new LRUCache<number, number>({ max: 100 });
        for (let i = 0; i < 10_000; i++) cache.set(i, i);
        expect(cache.size).to.equal(100);
        expect(cache.has(9_899)).to.equal(false);
        expect(cache.get(9_900)).to.equal(9_900);
        expect(cache.get(9_999)).to.equal(9_999);
    });
});
