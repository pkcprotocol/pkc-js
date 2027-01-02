import { createHash } from "node:crypto";
import type { Database as BetterSqlite3Database, Statement } from "better-sqlite3";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import {
    INDEX_FANOUT,
    INDEX_NODE_MAX_CHILDREN,
    PAGE_MAX_ENTRIES,
    childStartsIndexNode,
    entryEndsPage,
    type PageIndexNode
} from "../../../../pages/paged-list.js";

// The ordered lists of a community (the posts of a sort, the replies of a thread in a sort) kept in its database, and
// their pages and index written from it (issue #778).
//
// A list is its entries in order. Where its pages are cut, and where the nodes of the index over them start, is decided
// by the entries themselves (pages/paged-list.ts), so a change only reaches the page it is in and the index nodes above
// that page. This store finds those by indexed lookups and never walks a list: a change costs the same on a list of a
// hundred entries and on one of a hundred million.
//
// Nothing here waits. flush() is one synchronous pass meant to run inside a transaction: it writes the new pages and
// nodes as rows, and leaves their blocks in a table for the caller to send to the node and then clear, so a crash
// between the two loses nothing.

export type PagedListName = {
    kind: "posts" | "replies";
    // the post whose thread this is; empty for a list of the community's posts
    ownerCid: string;
    sort: string;
};

const TABLE_LISTS = "pagedLists";
const TABLE_ENTRIES = "pagedListEntries";
const TABLE_NODES = "pagedListNodes";
const TABLE_DIRTY = "pagedListDirtyKeys";
const TABLE_BLOCKS = "pagedListBlocksToPut";

// An entry's place in its list, as bytes that compare the way the list is ordered: the sort values in order, each as
// eight bytes that compare like the number, then the comment's id so no two entries share a place and entries with
// equal values keep the order of their ids. Values sort ascending; a list that shows the highest first stores the
// value negated.
export function encodeOrderKey({ sortValues, id }: { sortValues: readonly number[]; id: number }): Buffer {
    if (!Number.isSafeInteger(id) || id < 0) throw Error(`The id of a list entry has to be a whole number from zero up, got ${id}`);
    const key = Buffer.alloc(sortValues.length * 8 + 8);
    key.writeBigUInt64BE(BigInt(id), sortValues.length * 8);
    sortValues.forEach((value, i) => {
        if (Number.isNaN(value)) throw Error(`A sort value of entry ${id} is not a number`);
        const offset = i * 8;
        key.writeDoubleBE(value === 0 ? 0 : value, offset); // no negative zero: it would sort apart from zero
        if (key[offset] & 0x80) for (let b = offset; b < offset + 8; b++) key[b] = ~key[b] & 0xff;
        else key[offset] |= 0x80;
    });
    return key;
}

// What a page says of an entry. The store keeps neither: the database already has a comment's cid and the cid of its
// current update, and a list entry is only the comment's id and its place.
export type PagedListEntryCids = { cid: string; updateCid: string };

// The block Kubo makes of a small file added with its defaults: one dag-pb UnixFS node, CIDv0
function fileBlock(content: string): { cid: string; bytes: Uint8Array } {
    const bytes = dagPb.encode(
        dagPb.prepare({ Data: new UnixFS({ type: "file", data: Buffer.from(content, "utf8") }).marshal(), Links: [] })
    );
    return { cid: CID.createV0(Digest.create(0x12, createHash("sha256").update(bytes).digest())).toString(), bytes };
}

// The smallest key greater than `key`: turns "after this key" into "from this key on", and "up to and including" into
// "before"
const justAfter = (key: Buffer): Buffer => Buffer.concat([key, Buffer.from([0])]);

type NodeRow = { firstKey: Buffer; lastKey: Buffer; cid: string; firstEntryCid: string; pageCount: number; startsNode: number };
// rows whose firstKey is in [from, to); undefined is the start or the end of the list
type KeyRange = { from: Buffer | undefined; to: Buffer | undefined };

export class PagedListStore {
    private _db: BetterSqlite3Database;
    private _resolveEntries: (ids: readonly number[]) => Map<number, PagedListEntryCids>;

    constructor({
        db,
        resolveEntries
    }: {
        db: BetterSqlite3Database;
        // The cid and current update cid of the comments with these ids, read when a page holding them is written
        resolveEntries: (ids: readonly number[]) => Map<number, PagedListEntryCids>;
    }) {
        this._db = db;
        this._resolveEntries = resolveEntries;
    }

    // every statement is compiled once: a flush runs the same few statements many times
    private _statements = new Map<string, Statement>();
    private _prepare(sql: string): Statement {
        let statement = this._statements.get(sql);
        if (!statement) this._statements.set(sql, (statement = this._db.prepare(sql)));
        return statement;
    }

    createTablesIfNeeded(): void {
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${TABLE_LISTS} (
                id INTEGER PRIMARY KEY,
                kind TEXT NOT NULL,
                ownerCid TEXT NOT NULL,
                sort TEXT NOT NULL,
                rootCid TEXT NULLABLE, -- the index of the list as last flushed
                UNIQUE (kind, ownerCid, sort)
            );
            CREATE TABLE IF NOT EXISTS ${TABLE_ENTRIES} (
                listId INTEGER NOT NULL,
                orderKey BLOB NOT NULL, -- the sort values, then the comment's id
                commentId INTEGER NOT NULL,
                endsPage INTEGER NOT NULL, -- 1 when a page ends at this entry by the hash of the comment's cid
                PRIMARY KEY (listId, orderKey)
            ) WITHOUT ROWID;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_${TABLE_ENTRIES}_comment ON ${TABLE_ENTRIES} (listId, commentId);
            -- level 0: the pages. level n: the index nodes whose children are the rows of level n - 1.
            CREATE TABLE IF NOT EXISTS ${TABLE_NODES} (
                listId INTEGER NOT NULL,
                level INTEGER NOT NULL,
                firstKey BLOB NOT NULL, -- the place of the first entry under this row
                lastKey BLOB NOT NULL, -- and of the last
                cid TEXT NOT NULL,
                firstEntryCid TEXT NOT NULL,
                pageCount INTEGER NOT NULL,
                startsNode INTEGER NOT NULL, -- 1 when an index node starts at this row by its first entry's hash
                PRIMARY KEY (listId, level, firstKey)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS idx_${TABLE_NODES}_cid ON ${TABLE_NODES} (cid);
            CREATE INDEX IF NOT EXISTS idx_${TABLE_LISTS}_rootCid ON ${TABLE_LISTS} (rootCid);
            CREATE TABLE IF NOT EXISTS ${TABLE_DIRTY} (
                listId INTEGER NOT NULL,
                orderKey BLOB NOT NULL,
                PRIMARY KEY (listId, orderKey)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS ${TABLE_BLOCKS} (cid TEXT NOT NULL PRIMARY KEY, bytes BLOB NOT NULL) WITHOUT ROWID;
        `);
    }

    private _listId(list: PagedListName, create: boolean): number | undefined {
        const found = <{ id: number } | undefined>(
            this._db
                .prepare(`SELECT id FROM ${TABLE_LISTS} WHERE kind = ? AND ownerCid = ? AND sort = ?`)
                .get(list.kind, list.ownerCid, list.sort)
        );
        if (found || !create) return found?.id;
        return Number(
            this._prepare(`INSERT INTO ${TABLE_LISTS} (kind, ownerCid, sort) VALUES (?, ?, ?)`).run(list.kind, list.ownerCid, list.sort)
                .lastInsertRowid
        );
    }

    // Puts a comment in a list or moves it when its sort values changed. Either way the page it is in is written
    // again, so this is also what to call when only the comment's update changed.
    putEntry({ list, id, cid, sortValues }: { list: PagedListName; id: number; cid: string; sortValues: readonly number[] }): void {
        const listId = this._listId(list, true)!;
        const orderKey = encodeOrderKey({ sortValues, id });
        const existing = <{ orderKey: Buffer } | undefined>(
            this._prepare(`SELECT orderKey FROM ${TABLE_ENTRIES} WHERE listId = ? AND commentId = ?`).get(listId, id)
        );
        if (existing && !existing.orderKey.equals(orderKey)) {
            this._prepare(`DELETE FROM ${TABLE_ENTRIES} WHERE listId = ? AND orderKey = ?`).run(listId, existing.orderKey);
            this._markDirty(listId, existing.orderKey);
        }
        if (!existing || !existing.orderKey.equals(orderKey))
            this._prepare(`INSERT INTO ${TABLE_ENTRIES} (listId, orderKey, commentId, endsPage) VALUES (?, ?, ?, ?)`).run(
                listId,
                orderKey,
                id,
                entryEndsPage(cid) ? 1 : 0
            );
        this._markDirty(listId, orderKey);
    }

    removeEntry({ list, id }: { list: PagedListName; id: number }): void {
        const listId = this._listId(list, false);
        if (listId === undefined) return;
        const existing = <{ orderKey: Buffer } | undefined>(
            this._prepare(`SELECT orderKey FROM ${TABLE_ENTRIES} WHERE listId = ? AND commentId = ?`).get(listId, id)
        );
        if (!existing) return;
        this._prepare(`DELETE FROM ${TABLE_ENTRIES} WHERE listId = ? AND orderKey = ?`).run(listId, existing.orderKey);
        this._markDirty(listId, existing.orderKey);
    }

    private _markDirty(listId: number, orderKey: Buffer): void {
        this._prepare(`INSERT OR IGNORE INTO ${TABLE_DIRTY} (listId, orderKey) VALUES (?, ?)`).run(listId, orderKey);
    }

    // The lists with changes that flush() has not written yet
    queryListsToFlush(): PagedListName[] {
        return <PagedListName[]>(
            this._db
                .prepare(
                    `SELECT kind, ownerCid, sort FROM ${TABLE_LISTS} WHERE rootCid IS NULL OR id IN (SELECT DISTINCT listId FROM ${TABLE_DIRTY})`
                )
                .all()
        );
    }

    queryRootCid(list: PagedListName): string | undefined {
        const row = <{ rootCid: string | null } | undefined>(
            this._db
                .prepare(`SELECT rootCid FROM ${TABLE_LISTS} WHERE kind = ? AND ownerCid = ? AND sort = ?`)
                .get(list.kind, list.ownerCid, list.sort)
        );
        return row?.rootCid ?? undefined;
    }

    hasEntries(list: PagedListName): boolean {
        const listId = this._listId(list, false);
        return listId !== undefined && this._prepare(`SELECT 1 FROM ${TABLE_ENTRIES} WHERE listId = ? LIMIT 1`).get(listId) !== undefined;
    }

    // The ids of the first entries of a list, in its order
    queryFirstEntryIds(list: PagedListName, limit: number): number[] {
        const listId = this._listId(list, false);
        if (listId === undefined) return [];
        return (<{ commentId: number }[]>(
            this._prepare(`SELECT commentId FROM ${TABLE_ENTRIES} WHERE listId = ? ORDER BY orderKey LIMIT ?`).all(listId, limit)
        )).map((row) => row.commentId);
    }

    // The blocks flush() made that the node does not have yet, oldest call first
    queryBlocksToPut(limit: number): { cid: string; bytes: Uint8Array }[] {
        return <{ cid: string; bytes: Uint8Array }[]>this._prepare(`SELECT cid, bytes FROM ${TABLE_BLOCKS} LIMIT ?`).all(limit);
    }

    deleteBlocksToPut(cids: readonly string[]): void {
        const remove = this._prepare(`DELETE FROM ${TABLE_BLOCKS} WHERE cid = ?`);
        for (const cid of cids) remove.run(cid);
    }

    // `replaced` holds the cids of the rows this flush took out. A block that comes out the same as one of them was
    // queued when that row was written, so it is not queued again.
    private _putBlock(value: unknown, replaced: ReadonlySet<string>): string {
        const json = deterministicStringify(value);
        if (json === undefined) throw Error("A page or index node has to be a JSON value");
        const { cid, bytes } = fileBlock(json);
        if (replaced.has(cid)) return cid;
        this._prepare(`INSERT OR IGNORE INTO ${TABLE_BLOCKS} (cid, bytes) VALUES (?, ?)`).run(cid, bytes);
        return cid;
    }

    // Writes the pages and index nodes that the changes since the last flush touched. Returns the list's index and the
    // cids no list of this community names any more. Call it inside a transaction.
    flush(list: PagedListName): { rootCid: string; removedCids: string[] } {
        const listId = this._listId(list, true)!;
        const dirtyKeys = (<{ orderKey: Buffer }[]>(
            this._prepare(`SELECT orderKey FROM ${TABLE_DIRTY} WHERE listId = ? ORDER BY orderKey`).all(listId)
        )).map((row) => row.orderKey);
        const currentRoot = this.queryRootCid(list);
        if (dirtyKeys.length === 0 && currentRoot) return { rootCid: currentRoot, removedCids: [] };

        const replaced = new Set<string>();
        let ranges = this._writePages(listId, dirtyKeys, replaced);
        let rootCid: string | undefined;
        for (let level = 0; rootCid === undefined; level++) {
            const result = this._writeIndexLevel(listId, level, ranges, replaced);
            rootCid = result.rootCid;
            ranges = result.ranges;
        }
        if (currentRoot && currentRoot !== rootCid) replaced.add(currentRoot);
        this._prepare(`UPDATE ${TABLE_LISTS} SET rootCid = ? WHERE id = ?`).run(rootCid, listId);
        this._prepare(`DELETE FROM ${TABLE_DIRTY} WHERE listId = ?`).run(listId);

        // a replaced block may be one another page, node or list still names: those stay
        const stillNode = this._prepare(`SELECT 1 FROM ${TABLE_NODES} WHERE cid = ? LIMIT 1`);
        const stillRoot = this._prepare(`SELECT 1 FROM ${TABLE_LISTS} WHERE rootCid = ? LIMIT 1`);
        const removedCids = [...replaced].filter((cid) => !stillNode.get(cid) && !stillRoot.get(cid));
        const dropBlock = this._prepare(`DELETE FROM ${TABLE_BLOCKS} WHERE cid = ?`);
        for (const cid of removedCids) dropBlock.run(cid); // never sent and no longer wanted
        return { rootCid, removedCids };
    }

    // ---- pages ----

    // The entries that can share a page with the entry at `key` are the ones between the entries that end a page
    // around it. Returns that stretch as a range of keys.
    private _pageStretch(listId: number, from: Buffer, to: Buffer): KeyRange {
        const endBefore = <{ orderKey: Buffer } | undefined>(
            this._db
                .prepare(
                    `SELECT orderKey FROM ${TABLE_ENTRIES} WHERE listId = ? AND orderKey < ? AND endsPage = 1 ORDER BY orderKey DESC LIMIT 1`
                )
                .get(listId, from)
        );
        const endAfter = <{ orderKey: Buffer } | undefined>(
            this._db
                .prepare(
                    `SELECT orderKey FROM ${TABLE_ENTRIES} WHERE listId = ? AND orderKey >= ? AND endsPage = 1 ORDER BY orderKey ASC LIMIT 1`
                )
                .get(listId, to)
        );
        return { from: endBefore ? justAfter(endBefore.orderKey) : undefined, to: endAfter ? justAfter(endAfter.orderKey) : undefined };
    }

    // The rows of a level that hold an entry placed in [from, to). The rows of a level follow each other without
    // overlap, so these are the rows that start inside the range and the one row before them when it reaches into it:
    // two lookups by key, never a scan of the level.
    private _rowsOverlapping(listId: number, level: number, range: KeyRange): NodeRow[] {
        const columns = "firstKey, lastKey, cid, firstEntryCid, pageCount, startsNode";
        const rows: NodeRow[] = [];
        if (range.from) {
            const before = <NodeRow | undefined>(
                this._prepare(
                    `SELECT ${columns} FROM ${TABLE_NODES} WHERE listId = ? AND level = ? AND firstKey < ? ORDER BY firstKey DESC LIMIT 1`
                ).get(listId, level, range.from)
            );
            if (before && before.lastKey.compare(range.from) >= 0) rows.push(before);
        }
        const conditions = ["listId = ?", "level = ?"];
        const params: (number | Buffer)[] = [listId, level];
        if (range.from) {
            conditions.push("firstKey >= ?");
            params.push(range.from);
        }
        if (range.to) {
            conditions.push("firstKey < ?");
            params.push(range.to);
        }
        rows.push(
            ...(<NodeRow[]>(
                this._prepare(`SELECT ${columns} FROM ${TABLE_NODES} WHERE ${conditions.join(" AND ")} ORDER BY firstKey`).all(...params)
            ))
        );
        return rows;
    }

    private _deleteRows(listId: number, level: number, rows: readonly NodeRow[], replaced: Set<string>): void {
        const remove = this._prepare(`DELETE FROM ${TABLE_NODES} WHERE listId = ? AND level = ? AND firstKey = ?`);
        for (const row of rows) {
            remove.run(listId, level, row.firstKey);
            replaced.add(row.cid);
        }
    }

    private _insertRow(listId: number, level: number, row: Omit<NodeRow, "startsNode">): void {
        this._db
            .prepare(
                `INSERT INTO ${TABLE_NODES} (listId, level, firstKey, lastKey, cid, firstEntryCid, pageCount, startsNode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
                listId,
                level,
                row.firstKey,
                row.lastKey,
                row.cid,
                row.firstEntryCid,
                row.pageCount,
                childStartsIndexNode(level, row.firstEntryCid) ? 1 : 0
            );
    }

    // Cuts again the stretches of entries the changed places are in, and returns those stretches
    private _writePages(listId: number, dirtyKeys: readonly Buffer[], replaced: Set<string>): KeyRange[] {
        const done: KeyRange[] = [];
        const within = (key: Buffer, range: KeyRange) =>
            (!range.from || key.compare(range.from) >= 0) && (!range.to || key.compare(range.to) < 0);
        for (const key of dirtyKeys) {
            // the keys come in order and the stretches do not overlap, so only the last one can hold this key
            if (done.length > 0 && within(key, done[done.length - 1])) continue;
            // the stretch grows until no page written before reaches out of it: a page that did was cut by an entry
            // that has since gone, or holds entries that a new cut now separates
            let low = key;
            let high = key;
            let stretch: KeyRange;
            let pagesBefore: NodeRow[];
            for (;;) {
                stretch = this._pageStretch(listId, low, high);
                pagesBefore = this._rowsOverlapping(listId, 0, stretch);
                if (pagesBefore.length === 0) break;
                const first = pagesBefore[0].firstKey;
                const last = pagesBefore[pagesBefore.length - 1].lastKey;
                const reachesBefore = first.compare(low) < 0;
                const reachesAfter = last.compare(high) > 0;
                if (!reachesBefore && !reachesAfter) break;
                if (reachesBefore) low = first;
                if (reachesAfter) high = last;
            }
            this._deleteRows(listId, 0, pagesBefore, replaced);
            const conditions = ["listId = ?"];
            const params: (number | Buffer)[] = [listId];
            if (stretch.from) {
                conditions.push("orderKey >= ?");
                params.push(stretch.from);
            }
            if (stretch.to) {
                conditions.push("orderKey < ?");
                params.push(stretch.to);
            }
            const entries = <{ orderKey: Buffer; commentId: number; endsPage: number }[]>(
                this._prepare(
                    `SELECT orderKey, commentId, endsPage FROM ${TABLE_ENTRIES} WHERE ${conditions.join(" AND ")} ORDER BY orderKey`
                ).all(...params)
            );
            const cids = this._resolveEntries(entries.map((entry) => entry.commentId));
            // cut as cutIntoPages cuts, by the flag stored with each entry instead of hashing its cid again
            let page: typeof entries = [];
            const writePage = () => {
                const comments = page.map((entry) => {
                    const ofEntry = cids.get(entry.commentId);
                    if (!ofEntry)
                        throw Error(`The comment with id ${entry.commentId} is in a list and has no cid and update to put in its page`);
                    return { cid: ofEntry.cid, updateCid: ofEntry.updateCid };
                });
                this._insertRow(listId, 0, {
                    firstKey: page[0].orderKey,
                    lastKey: page[page.length - 1].orderKey,
                    cid: this._putBlock({ comments }, replaced),
                    firstEntryCid: comments[0].cid,
                    pageCount: 1
                });
                page = [];
            };
            for (const entry of entries) {
                page.push(entry);
                if (entry.endsPage === 1 || page.length >= PAGE_MAX_ENTRIES) writePage();
            }
            if (page.length > 0) writePage();
            done.push(stretch);
        }
        return done;
    }

    // ---- index ----

    // The children that can share a node with a child placed in [from, to): from the child that starts a node at or
    // before `from` up to the next child that starts one after `to`
    private _nodeStretch(listId: number, level: number, range: KeyRange): KeyRange {
        const startBefore = range.from
            ? <{ firstKey: Buffer } | undefined>(
                  this._db
                      .prepare(
                          `SELECT firstKey FROM ${TABLE_NODES} WHERE listId = ? AND level = ? AND firstKey <= ? AND startsNode = 1 ORDER BY firstKey DESC LIMIT 1`
                      )
                      .get(listId, level, range.from)
              )
            : undefined;
        const startAfter = range.to
            ? <{ firstKey: Buffer } | undefined>(
                  this._db
                      .prepare(
                          `SELECT firstKey FROM ${TABLE_NODES} WHERE listId = ? AND level = ? AND firstKey >= ? AND startsNode = 1 ORDER BY firstKey ASC LIMIT 1`
                      )
                      .get(listId, level, range.to)
              )
            : undefined;
        return { from: startBefore?.firstKey, to: startAfter?.firstKey };
    }

    private _rowsIn(listId: number, level: number, range: KeyRange): NodeRow[] {
        const conditions = ["listId = ?", "level = ?"];
        const params: (number | Buffer)[] = [listId, level];
        if (range.from) {
            conditions.push("firstKey >= ?");
            params.push(range.from);
        }
        if (range.to) {
            conditions.push("firstKey < ?");
            params.push(range.to);
        }
        return <NodeRow[]>(
            this._db
                .prepare(
                    `SELECT firstKey, lastKey, cid, firstEntryCid, pageCount, startsNode FROM ${TABLE_NODES} WHERE ${conditions.join(" AND ")} ORDER BY firstKey`
                )
                .all(...params)
        );
    }

    private _putNode(leaf: boolean, children: readonly NodeRow[], replaced: ReadonlySet<string>): string {
        const node: PageIndexNode = leaf
            ? { leaf: true, pages: children.map((child) => child.cid) }
            : { leaf: false, pages: children.map((child) => child.cid), counts: children.map((child) => child.pageCount) };
        return this._putBlock(node, replaced);
    }

    private _insertNode(listId: number, level: number, children: readonly NodeRow[], replaced: ReadonlySet<string>): string {
        const cid = this._putNode(level === 1, children, replaced);
        this._insertRow(listId, level, {
            firstKey: children[0].firstKey,
            lastKey: children[children.length - 1].lastKey,
            cid,
            firstEntryCid: children[0].firstEntryCid,
            pageCount: children.reduce((sum, child) => sum + child.pageCount, 0)
        });
        return cid;
    }

    private _deleteLevelsFrom(listId: number, level: number, replaced: Set<string>): void {
        const rows = <{ cid: string }[]>this._prepare(`SELECT cid FROM ${TABLE_NODES} WHERE listId = ? AND level >= ?`).all(listId, level);
        for (const row of rows) replaced.add(row.cid);
        this._prepare(`DELETE FROM ${TABLE_NODES} WHERE listId = ? AND level >= ?`).run(listId, level);
    }

    // Writes the nodes over the rows of `level` that changed in `ranges`. Returns the list's index when the level above
    // came out as one node, otherwise the ranges that changed in the level above.
    private _writeIndexLevel(
        listId: number,
        level: number,
        ranges: readonly KeyRange[],
        replaced: Set<string>
    ): { rootCid: string | undefined; ranges: KeyRange[] } {
        const countUpTo = (max: number) =>
            (<{ count: number }>(
                this._db
                    .prepare(`SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${TABLE_NODES} WHERE listId = ? AND level = ? LIMIT ?)`)
                    .get(listId, level, max)
            )).count;
        const children = countUpTo(INDEX_FANOUT + 1);
        if (children <= INDEX_FANOUT) {
            // few enough for one node, which is the index: an empty list is a leaf that names no page
            this._deleteLevelsFrom(listId, level + 1, replaced);
            if (children === 0) return { rootCid: this._putNode(true, [], replaced), ranges: [] };
            return {
                rootCid: this._insertNode(listId, level + 1, this._rowsIn(listId, level, { from: undefined, to: undefined }), replaced),
                ranges: []
            };
        }
        const done: KeyRange[] = [];
        const covers = (outer: KeyRange, inner: KeyRange) =>
            (!outer.from || (inner.from !== undefined && inner.from.compare(outer.from) >= 0)) &&
            (!outer.to || (inner.to !== undefined && inner.to.compare(outer.to) <= 0));
        for (const range of ranges) {
            if (done.length > 0 && covers(done[done.length - 1], range)) continue; // in order, as for pages
            // grown until no node written before reaches out of it, as for pages
            let stretch = this._nodeStretch(listId, level, range);
            let nodesBefore: NodeRow[];
            for (;;) {
                nodesBefore = this._rowsOverlapping(listId, level + 1, stretch);
                if (nodesBefore.length === 0) break;
                const first = nodesBefore[0].firstKey;
                const last = nodesBefore[nodesBefore.length - 1].lastKey;
                const reachesBefore = stretch.from !== undefined && first.compare(stretch.from) < 0;
                const reachesAfter = stretch.to !== undefined && last.compare(stretch.to) >= 0;
                if (!reachesBefore && !reachesAfter) break;
                stretch = this._nodeStretch(listId, level, {
                    from: reachesBefore ? first : stretch.from,
                    to: reachesAfter ? justAfter(last) : stretch.to
                });
            }
            this._deleteRows(listId, level + 1, nodesBefore, replaced);
            let group: NodeRow[] = [];
            for (const child of this._rowsIn(listId, level, stretch)) {
                if (group.length > 0 && (child.startsNode === 1 || group.length >= INDEX_NODE_MAX_CHILDREN)) {
                    this._insertNode(listId, level + 1, group, replaced);
                    group = [];
                }
                group.push(child);
            }
            if (group.length > 0) this._insertNode(listId, level + 1, group, replaced);
            done.push(stretch);
        }
        const above = <{ cid: string }[]>(
            this._prepare(`SELECT cid FROM ${TABLE_NODES} WHERE listId = ? AND level = ? LIMIT 2`).all(listId, level + 1)
        );
        if (above.length === 1) {
            this._deleteLevelsFrom(listId, level + 2, replaced);
            return { rootCid: above[0].cid, ranges: [] };
        }
        return { rootCid: undefined, ranges: done };
    }
}
