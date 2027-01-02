// An ordered list of { cid, updateCid } entries as blocks (issue #763), shared by the builder and the prototype host.
//
// Pages: a page ends at an entry whose own hash says so (one in `pageEntries` on average) or at `pageMax` entries, so
// an insert, a removal or a changed entry rewrites the page it is in and, when it moves a cut, the page after it.
//
// Index: a tree over the pages. An index node ends at a child whose first entry's hash says so (one in `indexFanout`
// on average), so a page that splits or merges changes the index nodes above it and no others. A node is
// { leaf: true, pages: [page cids] } or { leaf: false, pages: [index node cids], counts: [pages under each] }; the
// counts let a reader go to the n-th page without reading the ones before it.
//
// A list is kept in memory as its pages, the way a host would keep page membership in its database. `write` cuts
// again only the pages that were touched and puts only blocks that are new.
import { createHash } from "node:crypto";

const hashOf = (cid) => createHash("sha256").update(cid).digest().readUInt32BE(0);

export function createPagedLists({ putJson, pageEntries = 50, pageMax = 150, indexFanout = 32 }) {
    const endsPage = (entry) => hashOf(entry.cid) % pageEntries === 0;
    const cut = (entries) => {
        const chunks = [];
        let chunk = [];
        for (const entry of entries) {
            chunk.push(entry);
            if (endsPage(entry) || chunk.length >= pageMax) {
                chunks.push(chunk);
                chunk = [];
            }
        }
        if (chunk.length) chunks.push(chunk);
        return chunks;
    };
    const isComplete = (entries) => entries.length >= pageMax || (entries.length > 0 && endsPage(entries[entries.length - 1]));

    const newPage = (list, entries) => {
        const page = { entries, cid: undefined };
        for (const entry of entries) list.where.set(entry.cid, page);
        return page;
    };
    // An in-memory list from its entries, in order
    function build(entries) {
        const list = { pages: [], where: new Map(), dirty: new Set() };
        for (const chunk of cut(entries)) list.pages.push(newPage(list, chunk));
        for (const page of list.pages) list.dirty.add(page);
        return list;
    }
    // An in-memory list from the blocks of one that was written, given a way to read a block as JSON
    async function load(root, getJson, onBlock = () => {}) {
        const list = { pages: [], where: new Map(), dirty: new Set() };
        const walk = async (cid) => {
            onBlock(cid);
            const node = await getJson(cid);
            if (node.comments) {
                const page = newPage(list, node.comments);
                page.cid = cid;
                list.pages.push(page);
            } else for (const child of node.pages) await walk(child);
        };
        await walk(root);
        return list;
    }

    // ---- changes, all in memory until write() ----
    function replace(list, cid, entry) {
        const page = list.where.get(cid);
        page.entries[page.entries.findIndex((other) => other.cid === cid)] = entry;
        list.where.delete(cid);
        list.where.set(entry.cid, page);
        list.dirty.add(page);
    }
    function remove(list, cid) {
        const page = list.where.get(cid);
        page.entries.splice(
            page.entries.findIndex((other) => other.cid === cid),
            1
        );
        list.where.delete(cid);
        list.dirty.add(page);
    }
    // position counts entries from the start of the list; past the end means last
    function insertAt(list, position, entry) {
        if (!list.pages.length) list.pages.push(newPage(list, []));
        let page = list.pages[list.pages.length - 1];
        let offset = page.entries.length;
        let seen = 0;
        for (const candidate of list.pages) {
            if (position <= seen + candidate.entries.length) {
                page = candidate;
                offset = position - seen;
                break;
            }
            seen += candidate.entries.length;
        }
        page.entries.splice(offset, 0, entry);
        list.where.set(entry.cid, page);
        list.dirty.add(page);
    }
    const positionOf = (list, cid) => {
        const page = list.where.get(cid);
        let seen = 0;
        for (const candidate of list.pages) {
            if (candidate === page) return seen + page.entries.findIndex((other) => other.cid === cid);
            seen += candidate.entries.length;
        }
        return -1;
    };
    const entryAt = (list, position) => {
        let seen = 0;
        for (const page of list.pages) {
            if (position < seen + page.entries.length) return page.entries[position - seen];
            seen += page.entries.length;
        }
        return undefined;
    };
    const length = (list) => list.pages.reduce((sum, page) => sum + page.entries.length, 0);

    // Cuts the touched pages again, puts what is new, and returns { root, pages, firstPage }
    async function write(list, shapes = ["index"]) {
        for (const touched of [...list.dirty]) {
            let index = list.pages.indexOf(touched);
            if (index === -1) continue; // merged into the page before it by an earlier pass
            // A touched page is cut again together with the pages after it, for as long as the last piece does not
            // end where a cut belongs: a cut forced by the maximum length moves when an entry before it comes or goes
            let entries = touched.entries;
            let end = index + 1;
            let chunks = cut(entries);
            while (end < list.pages.length && (!chunks.length || !isComplete(chunks[chunks.length - 1]))) {
                entries = entries.concat(list.pages[end++].entries);
                chunks = cut(entries);
            }
            const pages = chunks.map((chunk) => newPage(list, chunk));
            list.pages.splice(index, end - index, ...pages);
        }
        list.dirty.clear();
        if (!list.pages.length) list.pages.push(newPage(list, []));
        for (const page of list.pages) page.cid ??= await putJson({ comments: page.entries });

        return describe(list.pages, shapes);
    }
    // Which blocks list the pages depends on how a record names the list (issue #763, the three thread shapes):
    //   "index"     the record names an index of every page (shapes A and B; B also names the first page)
    //   "firstPage" the record names the first page, which carries the index of the pages after it (shape C)
    // A page here needs its cid and its first entry, and the first page all of its entries.
    async function describe(pages, shapes) {
        const result = { pages: pages.length, firstPage: pages[0].cid };
        if (shapes.includes("index")) result.root = await indexOver(pages);
        if (shapes.includes("firstPage")) {
            const rest = pages.slice(1);
            const restIndexCid = rest.length ? await indexOver(rest) : undefined;
            result.firstPageWithRest = await putJson({ comments: pages[0].entries, ...(restIndexCid ? { restIndexCid } : {}) });
        }
        return result;
    }
    // A whole list written from its entries as they come, in order, holding one page at a time: what a host does on
    // its first build, and the same blocks as build() then write()
    async function put(entries, shapes = ["index"]) {
        const pages = [];
        let chunk = [];
        const close = async () => {
            pages.push({ cid: await putJson({ comments: chunk }), entries: pages.length ? chunk.slice(0, 1) : chunk });
            chunk = [];
        };
        for (const entry of entries) {
            chunk.push(entry);
            if (endsPage(entry) || chunk.length >= pageMax) await close();
        }
        if (chunk.length || !pages.length) await close();
        return describe(pages, shapes);
    }
    // The index over some pages: walked again from their cids, but a node whose children did not change is not built
    // or hashed again, and neither is the answer to where a node starts. So a change costs the nodes above it.
    const startOfNode = new Map();
    const cidOfNode = new Map();
    async function indexOver(pages) {
        let level = pages.map((page) => ({ cid: page.cid, first: page.entries[0]?.cid ?? "", pages: 1 }));
        let leaf = true;
        for (let depth = 0; ; depth++) {
            const next = [];
            let group = [];
            const close = async () => {
                const key = (leaf ? "L" : "N") + group.map((child) => (leaf ? child.cid : child.cid + ":" + child.pages)).join(",");
                let cid = cidOfNode.get(key);
                if (!cid) {
                    const node = leaf
                        ? { leaf, pages: group.map((child) => child.cid) }
                        : { leaf, pages: group.map((child) => child.cid), counts: group.map((child) => child.pages) };
                    cid = await putJson(node);
                    cidOfNode.set(key, cid);
                }
                next.push({ cid, first: group[0].first, pages: group.reduce((sum, child) => sum + child.pages, 0) });
                group = [];
            };
            // A node is closed before a child that starts one, so the cut depends on that child alone. The depth is in
            // the hash: a child that starts a node at one level must not start one at every level above it.
            const startsNode = (child) => {
                const key = `index:${depth}:${child.first}`;
                let starts = startOfNode.get(key);
                if (starts === undefined) startOfNode.set(key, (starts = hashOf(key) % indexFanout === 0));
                return starts;
            };
            // few enough children for one node: the root
            const single = level.length <= indexFanout;
            for (const child of level) {
                if (group.length && !single && (startsNode(child) || group.length >= indexFanout * 4)) await close();
                group.push(child);
            }
            await close();
            if (next.length === 1) return next[0].cid;
            level = next;
            leaf = false;
        }
    }
    return { build, load, write, put, replace, remove, insertAt, positionOf, entryAt, length };
}

// For a reader: the page number `pageNumber` of a list, read through its index with one block per level
export async function readPageAt(root, pageNumber, getJson) {
    let node = await getJson(root);
    let remaining = pageNumber;
    while (!node.leaf) {
        let child = node.pages.length - 1;
        for (let i = 0; i < node.counts.length; i++) {
            if (remaining < node.counts[i]) {
                child = i;
                break;
            }
            remaining -= node.counts[i];
        }
        if (child === node.pages.length - 1 && remaining >= node.counts[child]) remaining = node.counts[child] - 1;
        node = await getJson(node.pages[child]);
    }
    return getJson(node.pages[Math.min(node.pages.length - 1, remaining)]);
}
