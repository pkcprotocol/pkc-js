import Database from "better-sqlite3";
import { describe, it, expect, beforeEach } from "vitest";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import { PagedListStore, encodeOrderKey } from "../../../dist/node/runtime/node/community/local-community/paged-list-store.js";
import type { PagedListName } from "../../../dist/node/runtime/node/community/local-community/paged-list-store.js";
import { buildPageIndex, cutIntoPages } from "../../../dist/node/pages/paged-list.js";
import { calculateIpfsCidV0 } from "../../../dist/node/util.js";

// This file needs no community and no node: the store is driven on an in-memory database and its pages and index are
// compared with the ones built from the whole list by the functions a reader uses.

type Entry = { id: number; cid: string; updateCid: string; sortValues: number[] };
const cidOf = (i: number) => "QmEntry" + String(i).padStart(39, "0");
const updateCidOf = (i: number, version: number) => "QmUpd" + String(version).padStart(8, "0") + String(i).padStart(33, "0");
const entryOf = (i: number, sortValues: number[], version = 0): Entry => ({
    id: i,
    cid: cidOf(i),
    updateCid: updateCidOf(i, version),
    sortValues
});

// xorshift32, so a failing sequence is the same sequence on the next run
function randomOf(seed: number) {
    let state = seed >>> 0 || 1;
    return () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 4294967296;
    };
}

const keyOf = (entry: Entry) => encodeOrderKey({ sortValues: entry.sortValues, id: entry.id });
const ordered = (entries: Iterable<Entry>) => [...entries].sort((a, b) => keyOf(a).compare(keyOf(b)));

// The index and every block of a list built from all of its entries, the way a reader's functions define them
async function fromScratch(entries: Iterable<Entry>): Promise<{ rootCid: string; blocks: Set<string> }> {
    const blocks = new Set<string>();
    const put = async (value: unknown) => {
        const cid = await calculateIpfsCidV0(deterministicStringify(value)!);
        blocks.add(cid);
        return cid;
    };
    const pages = [];
    for (const page of cutIntoPages(ordered(entries)))
        pages.push({ cid: await put({ comments: page.map(({ cid, updateCid }) => ({ cid, updateCid })) }), firstEntryCid: page[0].cid });
    const { rootCid } = await buildPageIndex({ pages, putNode: put });
    return { rootCid, blocks };
}

describe("paged list store (issue #778)", () => {
    let db: Database.Database;
    let store: PagedListStore;
    const list: PagedListName = { kind: "posts", ownerCid: "", sort: "new" };
    const flush = (name: PagedListName = list) => db.transaction(() => store.flush(name))();
    // the blocks the node would hold: everything flushed and not since removed
    const held = new Set<string>();
    const flushAndHold = (name: PagedListName = list) => {
        const result = flush(name);
        const sent = store.queryBlocksToPut(1_000_000).map((block) => block.cid);
        for (const cid of sent) held.add(cid);
        store.deleteBlocksToPut(sent);
        for (const cid of result.removedCids) held.delete(cid);
        return { ...result, sent };
    };

    // what the database knows of each comment: the store asks for it when it writes a page
    const known = new Map<number, { cid: string; updateCid: string }>();
    const put = (name: PagedListName, entry: Entry) => {
        known.set(entry.id, { cid: entry.cid, updateCid: entry.updateCid });
        store.putEntry({ list: name, id: entry.id, cid: entry.cid, sortValues: entry.sortValues });
    };

    beforeEach(() => {
        db = new Database(":memory:");
        known.clear();
        store = new PagedListStore({ db, resolveEntries: (ids) => new Map(ids.map((id) => [id, known.get(id)!])) });
        store.createTablesIfNeeded();
        held.clear();
    });

    it("orders keys like the sort values, then the id", () => {
        const values = [-1e12, -3.5, -1, -0.001, 0, 0.001, 1, 2, 1e12];
        const keys = values.map((value) => encodeOrderKey({ sortValues: [value], id: 7 }));
        for (let i = 1; i < keys.length; i++) expect(keys[i - 1].compare(keys[i])).to.be.lessThan(0);
        expect(encodeOrderKey({ sortValues: [-0], id: 7 }).equals(encodeOrderKey({ sortValues: [0], id: 7 }))).to.equal(true);
        expect(encodeOrderKey({ sortValues: [1, 5], id: 7 }).compare(encodeOrderKey({ sortValues: [1, 6], id: 7 }))).to.be.lessThan(0);
        expect(encodeOrderKey({ sortValues: [1], id: 7 }).compare(encodeOrderKey({ sortValues: [1], id: 300 }))).to.be.lessThan(0);
        expect(() => encodeOrderKey({ sortValues: [NaN], id: 7 })).to.throw();
        expect(() => encodeOrderKey({ sortValues: [1], id: -1 })).to.throw();
    });

    it("gives an empty list an index that names no page", async () => {
        const { rootCid } = flushAndHold();
        expect(rootCid).to.equal((await fromScratch([])).rootCid);
        expect(store.queryRootCid(list)).to.equal(rootCid);
    });

    it("makes the blocks Kubo makes of the same JSON", async () => {
        put(list, entryOf(1, [1]));
        flush();
        for (const block of store.queryBlocksToPut(10)) {
            const bytes = Buffer.from(block.bytes);
            // the JSON is the file's data inside the block
            const json = bytes
                .subarray(bytes.indexOf("{"))
                .toString("utf8")
                .replace(/[^}\]]*$/, "");
            expect(await calculateIpfsCidV0(json)).to.equal(block.cid);
        }
    });

    it("builds the same pages and index as a build from the whole list, at several sizes", async () => {
        for (const size of [1, 2, 49, 400, 5000]) {
            const name: PagedListName = { kind: "replies", ownerCid: cidOf(size), sort: "best" };
            const entries: Entry[] = Array.from({ length: size }, (_, i) => entryOf(size * 10 + i, [i % 97, i]));
            db.transaction(() => entries.forEach((entry) => put(name, entry)))();
            const expected = await fromScratch(entries);
            expect(flush(name).rootCid, `size ${size}`).to.equal(expected.rootCid);
        }
    });

    it("stays equal to a build from the whole list through inserts, moves, new updates and removals", async () => {
        const random = randomOf(7);
        const entries = new Map<string, Entry>();
        let next = 0;
        const add = () => {
            const entry = entryOf(next, [Math.floor(random() * 1000)]);
            next++;
            entries.set(entry.cid, entry);
            put(list, entry);
        };
        db.transaction(() => {
            for (let i = 0; i < 6000; i++) add();
        })();
        expect(flushAndHold().rootCid).to.equal((await fromScratch(entries.values())).rootCid);

        for (let round = 0; round < 150; round++) {
            db.transaction(() => {
                const changes = 1 + Math.floor(random() * 4);
                for (let c = 0; c < changes; c++) {
                    const kind = random();
                    const cids = [...entries.keys()];
                    const cid = cids[Math.floor(random() * cids.length)];
                    const entry = entries.get(cid)!;
                    if (kind < 0.3) add();
                    else if (kind < 0.55) {
                        entries.delete(cid);
                        store.removeEntry({ list, id: entry.id });
                    } else if (kind < 0.8) {
                        entry.sortValues = [Math.floor(random() * 1000)]; // it moves
                        entry.updateCid = updateCidOf(entry.id, round + 1);
                        put(list, entry);
                    } else {
                        entry.updateCid = updateCidOf(entry.id, round + 1); // same place, new update
                        put(list, entry);
                    }
                }
            })();
            const { rootCid } = flushAndHold();
            const expected = await fromScratch(entries.values());
            expect(rootCid, `round ${round}`).to.equal(expected.rootCid);
            // what the node holds is exactly the list's blocks: nothing missing, nothing left behind
            expect([...held].sort(), `round ${round}`).to.deep.equal([...expected.blocks].sort());
        }
    });

    it("writes a handful of blocks for one change, whatever the size of the list", async () => {
        const costs: Record<number, number> = {};
        for (const size of [2000, 60000]) {
            const name: PagedListName = { kind: "posts", ownerCid: "", sort: "size" + size };
            db.transaction(() => {
                for (let i = 0; i < size; i++) put(name, entryOf(i, [i]));
            })();
            flushAndHold(name);
            let most = 0;
            for (let change = 0; change < 30; change++) {
                const i = (change * 7919) % size;
                put(name, entryOf(i, [i], change + 1));
                most = Math.max(most, flushAndHold(name).sent.length);
            }
            costs[size] = most;
        }
        // the page, and one index node per level: two levels at 2,000 entries, three at 60,000
        expect(costs[2000]).to.be.at.most(3);
        expect(costs[60000]).to.be.at.most(4);
    });

    it("empties again: a list whose entries are all removed has the index of an empty list", async () => {
        db.transaction(() => {
            for (let i = 0; i < 300; i++) put(list, entryOf(i, [i]));
        })();
        flushAndHold();
        db.transaction(() => {
            for (let i = 0; i < 300; i++) store.removeEntry({ list, id: i });
        })();
        const { rootCid } = flushAndHold();
        const expected = await fromScratch([]);
        expect(rootCid).to.equal(expected.rootCid);
        expect([...held]).to.deep.equal([...expected.blocks]);
    });

    it("keeps a block two lists share until neither names it", async () => {
        const best: PagedListName = { kind: "replies", ownerCid: cidOf(9), sort: "best" };
        const newest: PagedListName = { kind: "replies", ownerCid: cidOf(9), sort: "new" };
        // one reply: both sorts are the same one page under the same index
        for (const name of [best, newest]) put(name, entryOf(1, [1]));
        const first = flushAndHold(best);
        expect(flushAndHold(newest).rootCid).to.equal(first.rootCid);
        put(best, entryOf(1, [1], 1));
        expect(flushAndHold(best).removedCids).to.deep.equal([]);
        expect(held.has(first.rootCid)).to.equal(true);
        put(newest, entryOf(1, [1], 1));
        expect(flushAndHold(newest).removedCids).to.include(first.rootCid);
    });

    it("lists what is left to flush", () => {
        expect(store.queryListsToFlush()).to.deep.equal([]);
        put(list, entryOf(1, [1]));
        expect(store.queryListsToFlush()).to.deep.equal([list]);
        flush();
        expect(store.queryListsToFlush()).to.deep.equal([]);
    });
});
