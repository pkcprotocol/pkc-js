import { describe, it, expect } from "vitest";
import { sha256 } from "js-sha256";
import {
    PAGE_ENTRIES,
    PAGE_MAX_ENTRIES,
    INDEX_FANOUT,
    buildPageIndex,
    cutIntoPages,
    entryEndsPage,
    findPageCid,
    isCompletePage,
    recutTouchedPages
} from "../../../dist/node/pages/paged-list.js";
import type { PageIndexNode } from "../../../dist/node/pages/paged-list.js";

// The cuts of a list are decided by its entries' cids, so the tests use fixed cids and can name where the cuts fall
type Entry = { cid: string; updateCid: string };
const cidOf = (i: number) => "QmEntry" + String(i).padStart(39, "0");
const entryOf = (i: number, version = 0): Entry => ({
    cid: cidOf(i),
    updateCid: "QmUpd" + String(version).padStart(8, "0") + String(i).padStart(33, "0")
});
const entries = (count: number): Entry[] => Array.from({ length: count }, (_, i) => entryOf(i));

// xorshift32, so a failing sequence is the same sequence on the next run
function seededRandom(seed: number): () => number {
    let state = seed;
    return () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return ((state >>> 0) % 1_000_000) / 1_000_000;
    };
}

// A stand-in for storing a block: the cid is the hash of the JSON, so equal content has an equal cid
function createStore() {
    const nodes = new Map<string, PageIndexNode>();
    let puts = 0;
    const cidOfJson = (value: unknown) => "Qm" + sha256(JSON.stringify(value)).slice(0, 44);
    return {
        cidOfJson,
        putNode: async (node: PageIndexNode) => {
            const cid = cidOfJson(node);
            if (!nodes.has(cid)) {
                nodes.set(cid, node);
                puts++;
            }
            return cid;
        },
        getNode: async (cid: string) => {
            const node = nodes.get(cid);
            if (!node) throw Error(`No index node ${cid}`);
            return node;
        },
        putCount: () => puts
    };
}
async function indexOf(pages: Entry[][], store = createStore()) {
    const pageCids = pages.map((page) => store.cidOfJson({ comments: page }));
    const { rootCid } = await buildPageIndex({
        pages: pages.map((page, i) => ({ cid: pageCids[i], firstEntryCid: page[0].cid })),
        putNode: store.putNode
    });
    return { rootCid, pageCids, store };
}

describe("paged list: where pages end", () => {
    it("a page ends at an entry whose cid hashes to a multiple of PAGE_ENTRIES", () => {
        // sha256 of these cids, first 32 bits, modulo 50: fixed by the format, not by this implementation
        const ending = Array.from({ length: 400 }, (_, i) => i).filter((i) => entryEndsPage(cidOf(i)));
        expect(ending.slice(0, 6)).to.deep.equal([31, 127, 168, 185, 198, 319]);
    });

    it("cuts a list after each such entry, and the last page takes what is left", () => {
        const pages = cutIntoPages(entries(400));
        expect(pages.map((page) => page.length).reduce((a, b) => a + b, 0)).to.equal(400);
        expect(pages[0]).to.have.length(32); // entries 0 to 31
        expect(pages[0][31].cid).to.equal(cidOf(31));
        expect(pages[1][0].cid).to.equal(cidOf(32));
        for (const page of pages.slice(0, -1)) expect(isCompletePage(page)).to.equal(true);
        expect(cutIntoPages(entries(5000))).to.have.length(102);
    });

    it("ends a page at PAGE_MAX_ENTRIES entries when no entry ended it", () => {
        const neverEnding = Array.from({ length: 4000 }, (_, i) => i)
            .filter((i) => !entryEndsPage(cidOf(i)))
            .slice(0, PAGE_MAX_ENTRIES * 2 + 10)
            .map((i) => entryOf(i));
        const pages = cutIntoPages(neverEnding);
        expect(pages.map((page) => page.length)).to.deep.equal([PAGE_MAX_ENTRIES, PAGE_MAX_ENTRIES, 10]);
        expect(isCompletePage(pages[0])).to.equal(true);
        expect(isCompletePage(pages[2])).to.equal(false);
    });

    it("an empty list has no page", () => {
        expect(cutIntoPages([])).to.deep.equal([]);
        expect(isCompletePage([])).to.equal(false);
    });

    it("the average page is about PAGE_ENTRIES entries", () => {
        const pages = cutIntoPages(entries(100_000));
        const mean = 100_000 / pages.length;
        expect(mean).to.be.greaterThan(PAGE_ENTRIES * 0.8);
        expect(mean).to.be.lessThan(PAGE_ENTRIES * 1.2);
    });
});

describe("paged list: a change rewrites the pages it touches and no others", () => {
    it("an entry added at the front changes the first page only", () => {
        const before = cutIntoPages(entries(5000));
        const first = [entryOf(900_001), ...before[0]];
        const after = recutTouchedPages({ pages: [first, ...before.slice(1)], touched: new Set([first]) });
        expect(after).to.have.length(before.length);
        for (let i = 1; i < before.length; i++) expect(after[i]).to.equal(before[i]); // the same arrays: not cut again
        expect(after[0].map((entry) => entry.cid)).to.deep.equal(first.map((entry) => entry.cid));
    });

    it("removing the entry that ended a page merges it with the page after it", () => {
        const before = cutIntoPages(entries(5000));
        const withoutItsEnd = before[2].slice(0, -1);
        const pages = [...before.slice(0, 2), withoutItsEnd, ...before.slice(3)];
        const after = recutTouchedPages({ pages, touched: new Set([withoutItsEnd]) });
        expect(after).to.have.length(before.length - 1);
        expect(after[2].map((entry) => entry.cid)).to.deep.equal([...withoutItsEnd, ...before[3]].map((entry) => entry.cid));
        expect(after[3]).to.equal(before[4]);
    });

    it("gives the pages of a cut from scratch after any sequence of changes, and puts few index nodes for each", async () => {
        for (const size of [3, 400, 20_000]) {
            const random = seededRandom(size + 7);
            let order = entries(size);
            let pages = cutIntoPages(order);
            let nextId = size;
            const store = createStore();
            await indexOf(pages, store);
            let mostNodesPut = 0;
            for (let step = 0; step < 300; step++) {
                // change the pages in place, as a host changes the rows of one page, and say which pages changed
                const touched = new Set<Entry[]>();
                const pageOfPosition = (position: number) => {
                    let seen = 0;
                    for (const page of pages) {
                        if (position < seen + page.length) return { page, offset: position - seen };
                        seen += page.length;
                    }
                    return { page: pages[pages.length - 1], offset: pages[pages.length - 1].length };
                };
                const change = (position: number, edit: (page: Entry[], offset: number) => void) => {
                    if (pages.length === 0) pages = [[]];
                    const { page, offset } = pageOfPosition(position);
                    const index = pages.indexOf(page);
                    const copy = [...page];
                    edit(copy, offset);
                    // a page changed twice in one step is one touched page
                    touched.delete(page);
                    touched.add(copy);
                    pages = [...pages.slice(0, index), copy, ...pages.slice(index + 1)];
                };
                const kind = order.length < 2 ? 0 : Math.floor(random() * 4);
                const at = Math.floor(random() * order.length);
                if (kind === 0) {
                    const entry = entryOf(nextId++);
                    order.splice(at, 0, entry);
                    change(at, (page, offset) => page.splice(offset, 0, entry));
                } else if (kind === 1) {
                    order.splice(at, 1);
                    change(at, (page, offset) => page.splice(offset, 1));
                } else if (kind === 2) {
                    const entry = entryOf(Number(order[at].cid.slice(7)), step + 1); // the same comment, a new update
                    order[at] = entry;
                    change(at, (page, offset) => (page[offset] = entry));
                } else {
                    const [entry] = order.splice(at, 1);
                    change(at, (page, offset) => page.splice(offset, 1));
                    const to = Math.floor(random() * order.length);
                    order.splice(to, 0, entry);
                    change(to, (page, offset) => page.splice(offset, 0, entry));
                }
                pages = recutTouchedPages({ pages, touched });

                const fromScratch = cutIntoPages(order);
                expect(
                    pages.map((page) => page.map((entry) => entry.cid + entry.updateCid)),
                    `pages after step ${step} of a list of ${size}`
                ).to.deep.equal(fromScratch.map((page) => page.map((entry) => entry.cid + entry.updateCid)));

                const putsBefore = store.putCount();
                const incremental = await indexOf(pages, store);
                mostNodesPut = Math.max(mostNodesPut, store.putCount() - putsBefore);
                expect(incremental.rootCid, `index root after step ${step}`).to.equal((await indexOf(fromScratch)).rootCid);
            }
            // a change touches the index nodes above its pages: a handful, however many pages the list has
            expect(mostNodesPut, `index nodes put by one change to a list of ${size}`).to.be.lessThan(8);
        }
    });
});

describe("paged list: the index", () => {
    it("a list of one page has a leaf node naming it, and an empty list a leaf node naming nothing", async () => {
        const one = await indexOf(cutIntoPages(entries(10)));
        expect(await one.store.getNode(one.rootCid)).to.deep.equal({ leaf: true, pages: one.pageCids });

        const store = createStore();
        const empty = await buildPageIndex({ pages: [], putNode: store.putNode });
        expect(await store.getNode(empty.rootCid)).to.deep.equal({ leaf: true, pages: [] });
        expect(await findPageCid({ rootCid: empty.rootCid, pageNumber: 0, getNode: store.getNode })).to.equal(undefined);
    });

    it("up to INDEX_FANOUT pages are listed by one node", async () => {
        const pages = cutIntoPages(entries(5000)).slice(0, INDEX_FANOUT);
        const { rootCid, pageCids, store } = await indexOf(pages);
        expect(await store.getNode(rootCid)).to.deep.equal({ leaf: true, pages: pageCids });
    });

    it("a larger list has a tree whose upper nodes count the pages under each child", async () => {
        const pages = cutIntoPages(entries(60_000));
        const { rootCid, pageCids, store } = await indexOf(pages);
        expect(pages).to.have.length(1305);
        const root = await store.getNode(rootCid);
        if (root.leaf !== false) throw Error("The root of a list of 1,305 pages is a leaf node");
        expect(root.counts.reduce((a, b) => a + b, 0)).to.equal(pages.length);

        // every page, in order, through the leaves
        const listed: string[] = [];
        const walk = async (cid: string) => {
            const node = await store.getNode(cid);
            if (node.leaf) listed.push(...node.pages);
            else for (const child of node.pages) await walk(child);
        };
        await walk(rootCid);
        expect(listed).to.deep.equal(pageCids);
    });

    it("finds the n-th page by reading one node per level", async () => {
        const pages = cutIntoPages(entries(60_000));
        const { rootCid, pageCids, store } = await indexOf(pages);
        for (const pageNumber of [0, 1, 31, 32, 500, 1303, 1304]) {
            let reads = 0;
            const cid = await findPageCid({
                rootCid,
                pageNumber,
                getNode: async (nodeCid) => {
                    reads++;
                    return store.getNode(nodeCid);
                }
            });
            expect(cid, `page ${pageNumber}`).to.equal(pageCids[pageNumber]);
            expect(reads, `nodes read for page ${pageNumber}`).to.be.lessThan(4);
        }
        // past the end: the last page
        expect(await findPageCid({ rootCid, pageNumber: 99_999, getNode: store.getNode })).to.equal(pageCids[pageCids.length - 1]);
    });
});
