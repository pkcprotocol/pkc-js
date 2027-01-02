// How an ordered list of comments (the posts of a sort, the replies of a thread) is cut into pages and how those pages
// are listed by an index, for the record format of issue #778. Shared by the community that writes the pages and the
// readers that load them, so it is dependency-free apart from the hash and runs in a browser.
//
// A page is an array of links to comments. Where a page ends is decided by the entries themselves: a page ends at an
// entry whose own cid hashes to a multiple of PAGE_ENTRIES (one entry in PAGE_ENTRIES does), or at PAGE_MAX_ENTRIES
// entries. The cuts therefore travel with the entries. An entry that comes, goes or moves changes the page it is in,
// and the page after it when it moved a cut, and no other page: every other page holds the same entries as before and
// keeps its cid.
//
// The pages are listed by an index, a tree of nodes cut the same way: a node starts at a child whose first entry
// hashes to a multiple of INDEX_FANOUT, or after INDEX_NODE_MAX_CHILDREN children. A page that splits or merges
// therefore changes the nodes above it and leaves the nodes beside them alone. A node above the leaves counts the
// pages under each of its children, so a reader can go to the n-th page without reading the ones before it.

import { sha256 } from "js-sha256";

// A page ends at an entry whose hash is a multiple of this: the average page has this many entries
export const PAGE_ENTRIES = 50;
// A page that has not met such an entry ends here. One page in twenty does, so most cuts are the entries' own.
export const PAGE_MAX_ENTRIES = 150;
// An index node starts at a child whose hash is a multiple of this: the average node has this many children
export const INDEX_FANOUT = 32;
export const INDEX_NODE_MAX_CHILDREN = INDEX_FANOUT * 4;

// The first 32 bits of the sha256 of a string, as an unsigned integer
function hashOf(text: string): number {
    const digest = sha256.array(text);
    return ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
}

// Whether a page ends at the entry of this comment
export const entryEndsPage = (cid: string): boolean => hashOf(cid) % PAGE_ENTRIES === 0;

type WithCid = { cid: string };

// Whether nothing can be appended to a page of these entries: it ends at an entry that ends a page, or it is full.
// The last page of a list is the only one that may be incomplete.
export function isCompletePage(entries: readonly WithCid[]): boolean {
    return entries.length >= PAGE_MAX_ENTRIES || (entries.length > 0 && entryEndsPage(entries[entries.length - 1].cid));
}

// The pages of a list of entries, in order. An empty list has no page.
export function cutIntoPages<Entry extends WithCid>(entries: readonly Entry[]): Entry[][] {
    const pages: Entry[][] = [];
    let page: Entry[] = [];
    for (const entry of entries) {
        page.push(entry);
        if (page.length >= PAGE_MAX_ENTRIES || entryEndsPage(entry.cid)) {
            pages.push(page);
            page = [];
        }
    }
    if (page.length > 0) pages.push(page);
    return pages;
}

// The pages of a list after some of its pages were changed in place (entries added to them, removed from them or
// replaced in them), without cutting the whole list again. `pages` is the list's pages in order, the changed ones among
// them holding their new entries; `touched` says which those are. A page that was not touched and that no cut moved
// into is returned as the same array, so the caller can tell which pages are new.
//
// A touched page is cut again together with the pages after it for as long as the last piece does not end where a page
// ends: a cut forced by the maximum length moves when an entry before it comes or goes. The result is what
// cutIntoPages gives for the whole list.
export function recutTouchedPages<Entry extends WithCid>({
    pages,
    touched
}: {
    pages: readonly Entry[][];
    touched: ReadonlySet<Entry[]>;
}): Entry[][] {
    const result: Entry[][] = [];
    for (let index = 0; index < pages.length; ) {
        const page = pages[index];
        if (!touched.has(page)) {
            result.push(page);
            index++;
            continue;
        }
        let entries: Entry[] = page;
        let end = index + 1;
        let pieces = cutIntoPages(entries);
        while (end < pages.length && (pieces.length === 0 || !isCompletePage(pieces[pieces.length - 1]))) {
            entries = entries.concat(pages[end++]);
            pieces = cutIntoPages(entries);
        }
        result.push(...pieces);
        index = end;
    }
    return result;
}

// A page as the index sees it
export type PageOfIndex = {
    cid: string;
    // The cid of the first comment of the page: what decides where index nodes start
    firstEntryCid: string;
};

export type PageIndexLeafNode = { leaf: true; pages: string[] };
export type PageIndexBranchNode = { leaf: false; pages: string[]; counts: number[] };
export type PageIndexNode = PageIndexLeafNode | PageIndexBranchNode;

type IndexChild = { cid: string; firstEntryCid: string; pageCount: number };

// Whether an index node starts at this child. The level is part of the hash: a child that starts a node at one level
// must not start one at every level above it, or the tree would never narrow to a root.
export const childStartsIndexNode = (level: number, firstEntryCid: string): boolean =>
    hashOf(`index:${level}:${firstEntryCid}`) % INDEX_FANOUT === 0;

// The index of a list's pages. `putNode` stores a node and gives its cid; it is called for every node of the tree, and
// is expected to do nothing for a node it already stored. A list always has an index: a list of one page has a leaf
// node naming it, and an empty list a leaf node naming nothing.
export async function buildPageIndex({
    pages,
    putNode
}: {
    pages: readonly PageOfIndex[];
    putNode: (node: PageIndexNode) => Promise<string>;
}): Promise<{ rootCid: string }> {
    let children: IndexChild[] = pages.map((page) => ({ ...page, pageCount: 1 }));
    for (let level = 0; ; level++) {
        const leaf = level === 0;
        const nodes: IndexChild[] = [];
        let group: IndexChild[] = [];
        const closeGroup = async () => {
            const node: PageIndexNode = leaf
                ? { leaf: true, pages: group.map((child) => child.cid) }
                : { leaf: false, pages: group.map((child) => child.cid), counts: group.map((child) => child.pageCount) };
            nodes.push({
                cid: await putNode(node),
                firstEntryCid: group[0]?.firstEntryCid ?? "",
                pageCount: group.reduce((sum, child) => sum + child.pageCount, 0)
            });
            group = [];
        };
        // few enough children for one node: this level is the root
        const fitsOneNode = children.length <= INDEX_FANOUT;
        for (const child of children) {
            const startsNode = childStartsIndexNode(level, child.firstEntryCid) || group.length >= INDEX_NODE_MAX_CHILDREN;
            if (group.length > 0 && !fitsOneNode && startsNode) await closeGroup();
            group.push(child);
        }
        await closeGroup();
        if (nodes.length === 1) return { rootCid: nodes[0].cid };
        children = nodes;
    }
}

// The cid of the page number `pageNumber` (0 is the first) of a list, read through its index with one node per level.
// A number past the end gives the last page; an empty list gives undefined.
export async function findPageCid({
    rootCid,
    pageNumber,
    getNode
}: {
    rootCid: string;
    pageNumber: number;
    getNode: (cid: string) => Promise<PageIndexNode>;
}): Promise<string | undefined> {
    let node = await getNode(rootCid);
    let remaining = Math.max(0, pageNumber);
    while (!node.leaf) {
        if (node.pages.length === 0) return undefined;
        let child = -1;
        let pagesBefore = 0;
        for (let i = 0; i < node.counts.length; i++) {
            if (remaining < pagesBefore + node.counts[i]) {
                child = i;
                break;
            }
            pagesBefore += node.counts[i];
        }
        if (child === -1) {
            // past the end: the last page under the last child
            child = node.pages.length - 1;
            remaining = node.counts[child] - 1;
        } else remaining -= pagesBefore;
        node = await getNode(node.pages[child]);
    }
    if (node.pages.length === 0) return undefined;
    return node.pages[Math.min(node.pages.length - 1, remaining)];
}
