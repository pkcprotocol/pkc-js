import { createHash } from "node:crypto";
import type { Database as BetterSqlite3Database } from "better-sqlite3";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import type { LocalCommunity } from "../local-community.js";
import type { CommentUpdateType, CommentsTableRow, CommunityAuthor } from "../../../../publications/comment/types.js";
import type { PageIpfs } from "../../../../pages/types.js";
import { activeScore, bestScore, hotScore, topScore } from "../../../../pages/util.js";
import { getAuthorNameFromWire } from "../../../../publications/publication-author.js";
import { deriveCommentIpfsFromCommentTableRow } from "../../util.js";
import { PagedListStore, type PagedListName } from "./paged-list-store.js";
import { encodeCarV1 } from "./post-updates-bucket.js";
import { lookupUnixFsDirectoryEntries } from "./unixfs-directory-patch.js";
import { patchUnixFsTree, type UnixFsTreeChange } from "./unixfs-tree-patch.js";

// The publish cycle of the scalable record format (issue #778), beside the cycle of today's format until the reader
// exists. PROVISIONAL scaffolding: it is switched on by PKC_SCALABLE_RECORDS=1, so the host can be run and measured
// at size while clients still read today's format, and the switch goes when the format is cut over.
//
// With it on, a comment's update carries its own data only, every thread and every post sort is a list kept by
// PagedListStore, and everything a reader reaches by path hangs off one folder:
//
//   postUpdates/<bucket>/<postCid>/update            the post's update
//   postUpdates/<bucket>/<postCid>/replies/<cid>     the update of each reply under the post, at any depth
//   authors/<12D3KooW key>                           an author's totals in the community
//   pages/<cid>                                      every page and index node, so the folder keeps them on the node
//
// The folder is built block by block (patchUnixFsTree) and kept on the node by one MFS entry naming its root.
//
// Not done yet, and marked where it matters: purged comments are not taken out of lists, time-window sorts and custom
// sort files are not written, the options of settings.pages are not read, and the swap of the folder's root is not
// protected against a repo gc running between the import and the MFS entry.

export const scalableRecordsEnabled = (): boolean => process.env["PKC_SCALABLE_RECORDS"] === "1";

const TABLE_QUEUE = "scalableCommentsToUpdate";
const TABLE_UPDATE_CIDS = "scalableCommentUpdateCids";
const KEYV_TREE_ROOT = "scalableTreeRoot";
// Folders of the tree are sharded early: a folder rewritten whole on every change is what a thread of a few thousand
// replies would otherwise be
const TREE_SHARD_SPLIT_THRESHOLD_BYTES = 8000;
const KUBO_TIMEOUT_MS = 10 * 60 * 1000;
const CAR_BATCH_BYTES = 24 * 1024 * 1024;
const POST_SORTS = ["hot", "new", "active", "topAll"] as const;
const REPLY_SORTS = ["best", "new", "old"] as const;
const PRELOADED_POST_SORT = "hot";
const POSTS_LIST = (sort: string): PagedListName => ({ kind: "posts", ownerCid: "", sort });
const REPLIES_LIST = (postCid: string, sort: string): PagedListName => ({ kind: "replies", ownerCid: postCid, sort });

// The block Kubo makes of a small file added with its defaults: one dag-pb UnixFS node, CIDv0
function fileBlock(content: string): { cid: CID; bytes: Uint8Array } {
    const bytes = dagPb.encode(
        dagPb.prepare({ Data: new UnixFS({ type: "file", data: Buffer.from(content, "utf8") }).marshal(), Links: [] })
    );
    return { cid: CID.createV0(Digest.create(0x12, createHash("sha256").update(bytes).digest())), bytes };
}

type Block = { cid: CID; bytes: Uint8Array };
type QueuedComment = { cid: string; depth: number; direct: number };

export class ScalableRecords {
    private _community: LocalCommunity;
    private _db: BetterSqlite3Database;
    private _store: PagedListStore;
    // what this cycle has to put in the folder, gathered as its updates are written
    private _updateBlocks: Block[] = [];
    private _postUpdateFiles = new Map<string, { file: Block; bucket: number; bucketBefore: number | undefined }>();
    private _replyUpdateFiles = new Map<string, { postCid: string; file: Block }>();
    private _writtenCids: string[] = [];
    private _authorsToWrite = new Map<string, string | undefined>(); // signer address -> the name on the comment
    private _queueSnapshot = 0;
    // comments and updates read back for the record's embedded page, by cid: both never change under a cid
    private _jsonByCid = new Map<string, unknown>();

    constructor(community: LocalCommunity) {
        this._community = community;
        this._db = community._dbHandler._db;
        this._store = new PagedListStore({ db: this._db, resolveEntries: (ids) => this._resolveEntries(ids) });
    }

    usesAnotherDatabase(): boolean {
        return this._db !== this._community._dbHandler._db;
    }

    createTablesIfNeeded(): void {
        this._store.createTablesIfNeeded();
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${TABLE_QUEUE} (
                id INTEGER PRIMARY KEY AUTOINCREMENT, -- later changes get higher ids
                cid TEXT NOT NULL UNIQUE,
                direct INTEGER NOT NULL -- 1 when the comment itself changed, 0 when only something under it did
            );
            CREATE TABLE IF NOT EXISTS ${TABLE_UPDATE_CIDS} (
                number INTEGER PRIMARY KEY, -- the comment's number in the community
                cid TEXT NOT NULL,
                updateCid TEXT NOT NULL
            );
        `);
        // A database that has comments and nothing in this format yet: every comment is queued, once. The cycle
        // writes them slice by slice and takes each out of the queue as it lands, so a restart goes on from there.
        const started =
            this._db.prepare(`SELECT 1 FROM ${TABLE_UPDATE_CIDS} LIMIT 1`).get() !== undefined || this._treeRoot() !== undefined;
        if (!started && this._db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'comments'`).get())
            this._db.exec(
                `INSERT OR IGNORE INTO ${TABLE_QUEUE} (cid, direct)
                 SELECT cid, 1 FROM comments WHERE pendingApproval IS NULL OR pendingApproval != 1 ORDER BY rowid`
            );
    }

    private _resolveEntries(ids: readonly number[]): Map<number, { cid: string; updateCid: string }> {
        const found = new Map<number, { cid: string; updateCid: string }>();
        const read = this._db.prepare(`SELECT cid, updateCid FROM ${TABLE_UPDATE_CIDS} WHERE number = ?`);
        for (const id of ids) {
            const row = <{ cid: string; updateCid: string } | undefined>read.get(id);
            if (row) found.set(id, row);
        }
        return found;
    }

    // ---- the queue: filled where a publication is written, so no cycle has to look for what changed ----

    // A comment that changed, and the comments above it, whose counts read it
    enqueueCommentAndAncestors(cid: string): void {
        const parentOf = this._db.prepare(`SELECT parentCid FROM comments WHERE cid = ?`);
        const queued = this._db.prepare(`SELECT direct FROM ${TABLE_QUEUE} WHERE cid = ?`);
        const remove = this._db.prepare(`DELETE FROM ${TABLE_QUEUE} WHERE cid = ?`);
        const add = this._db.prepare(`INSERT INTO ${TABLE_QUEUE} (cid, direct) VALUES (?, ?)`);
        let direct = 1;
        for (let current: string | null | undefined = cid; current; ) {
            const before = <{ direct: number } | undefined>queued.get(current);
            // taken out and put back, so it gets an id above the snapshot of a cycle that is running
            if (before) remove.run(current);
            add.run(current, Math.max(direct, before?.direct ?? 0));
            direct = 0;
            current = (<{ parentCid: string | null } | undefined>parentOf.get(current))?.parentCid;
        }
        this._community._communityUpdateTrigger = true;
    }

    hasQueuedComments(): boolean {
        return this._db.prepare(`SELECT 1 FROM ${TABLE_QUEUE} LIMIT 1`).get() !== undefined;
    }

    // What this cycle updates: everything queued up to now, by depth. Pending comments wait for their approval.
    takeQueuedCidsByDepth(): Map<number, string[]> {
        this._queueSnapshot = (<{ top: number | null }>this._db.prepare(`SELECT MAX(id) AS top FROM ${TABLE_QUEUE}`).get()).top ?? 0;
        const rows = <QueuedComment[]>this._db
            .prepare(
                `SELECT q.cid, c.depth, q.direct FROM ${TABLE_QUEUE} q JOIN comments c ON c.cid = q.cid
                 WHERE q.id <= ? AND (c.pendingApproval IS NULL OR c.pendingApproval != 1)`
            )
            .all(this._queueSnapshot);
        const byDepth = new Map<number, string[]>();
        for (const row of rows) {
            const atDepth = byDepth.get(row.depth);
            if (atDepth) atDepth.push(row.cid);
            else byDepth.set(row.depth, [row.cid]);
        }
        this._forgetGathered();
        return byDepth;
    }

    // ---- per comment, as its update is written ----

    // The lists of a post's thread as its update names them. Called when the post's update is calculated, after the
    // replies under it were written.
    flushThreadAndGetReplies(postCid: string): CommentUpdateType["replies"] {
        const pageIndexCids: Record<string, string> = {};
        this._db.transaction(() => {
            for (const sort of REPLY_SORTS) {
                const list = REPLIES_LIST(postCid, sort);
                if (this._store.queryRootCid(list) === undefined && !this._store.hasEntries(list)) continue;
                pageIndexCids[sort] = this._flush(list);
            }
        })();
        if (Object.keys(pageIndexCids).length === 0) return undefined;
        // `pages` stays while today's schema asks for it; the scalable format names the index only
        return <CommentUpdateType["replies"]>(<unknown>{ pages: {}, pageIndexCids });
    }

    private _removedPageCids = new Set<string>();
    private _flush(list: PagedListName): string {
        const { rootCid, removedCids } = this._store.flush(list);
        for (const cid of removedCids) this._removedPageCids.add(cid);
        return rootCid;
    }

    // A comment's new update was signed and stored: its file, its place in its lists, its author
    noteCommentUpdateWritten({
        comment,
        update,
        bucket,
        bucketBefore
    }: {
        comment: CommentsTableRow;
        update: CommentUpdateType;
        bucket: number | undefined;
        bucketBefore: number | undefined;
    }): void {
        // the comment's number in the community is its id in every list
        const number = update.number ?? comment.number;
        if (typeof number !== "number") throw Error(`Comment ${comment.cid} has an update and no number`);
        const json = deterministicStringify(update);
        if (json === undefined) throw Error(`The update of ${comment.cid} is not JSON`);
        const file = fileBlock(json);
        this._updateBlocks.push(file);
        this._writtenCids.push(comment.cid);
        this._db
            .prepare(
                `INSERT INTO ${TABLE_UPDATE_CIDS} (number, cid, updateCid) VALUES (?, ?, ?)
                 ON CONFLICT(number) DO UPDATE SET cid = excluded.cid, updateCid = excluded.updateCid`
            )
            .run(number, comment.cid, file.cid.toString());

        const entry = <PageIpfs["comments"][number]>(<unknown>{ comment, commentUpdate: update });
        const pinnedFirst = update.pinned === true ? 0 : 1;
        if (comment.depth === 0) {
            if (typeof bucket !== "number") throw Error(`Post ${comment.cid} has no postUpdates bucket`);
            this._postUpdateFiles.set(comment.cid, { file, bucket, bucketBefore });
            // a post that is removed, deleted by its author or disapproved is in no sort
            const listed = update.removed !== true && update.edit?.deleted !== true && update.approved !== false;
            const sortValues: Record<(typeof POST_SORTS)[number], number[]> = {
                hot: [pinnedFirst, -hotScore(entry)],
                new: [pinnedFirst, -comment.timestamp],
                active: [pinnedFirst, -activeScore(entry)],
                topAll: [pinnedFirst, -topScore(entry)]
            };
            for (const sort of POST_SORTS) {
                if (listed) this._store.putEntry({ list: POSTS_LIST(sort), id: number, cid: comment.cid, sortValues: sortValues[sort] });
                else this._store.removeEntry({ list: POSTS_LIST(sort), id: number });
            }
        } else {
            this._replyUpdateFiles.set(comment.cid, { postCid: comment.postCid, file });
            // a removed or deleted reply stays in its thread: the replies under it still hang off it
            const sortValues: Record<(typeof REPLY_SORTS)[number], number[]> = {
                best: [pinnedFirst, -bestScore(entry)],
                new: [pinnedFirst, -comment.timestamp],
                old: [pinnedFirst, comment.timestamp]
            };
            for (const sort of REPLY_SORTS)
                this._store.putEntry({
                    list: REPLIES_LIST(comment.postCid, sort),
                    id: number,
                    cid: comment.cid,
                    sortValues: sortValues[sort]
                });
        }
    }

    noteAuthorToWrite(comment: Pick<CommentsTableRow, "authorSignerAddress" | "author">): void {
        this._authorsToWrite.set(comment.authorSignerAddress, getAuthorNameFromWire(comment.author));
    }

    isDirectlyQueued(cid: string): boolean {
        return (<{ direct: number } | undefined>this._db.prepare(`SELECT direct FROM ${TABLE_QUEUE} WHERE cid = ?`).get(cid))?.direct === 1;
    }

    // ---- once per cycle: the folder ----

    private _treeRoot(): CID | undefined {
        const root = this._community._dbHandler.keyvGet<string>(KEYV_TREE_ROOT);
        return root ? CID.parse(root) : undefined;
    }

    private _mfsPath(): string {
        return `/${this._community.address}/scalable`;
    }

    // The bucket a post's folder is in: the one its stored update says, else the one its age gives now
    private _bucketOfPost(postCid: string): number | undefined {
        const gathered = this._postUpdateFiles.get(postCid)?.bucket;
        if (gathered !== undefined) return gathered;
        const stored = <{ postUpdatesBucket: number | null } | undefined>(
            this._db.prepare(`SELECT postUpdatesBucket FROM commentUpdates WHERE cid = ?`).get(postCid)
        );
        if (typeof stored?.postUpdatesBucket === "number") return stored.postUpdatesBucket;
        const post = <{ timestamp: number } | undefined>this._db.prepare(`SELECT timestamp FROM comments WHERE cid = ?`).get(postCid);
        if (!post) return undefined;
        const now = Math.floor(Date.now() / 1000);
        return this._community._postUpdatesBuckets.find((bucket) => now - bucket <= post.timestamp);
    }

    // Writes what was gathered since the last call into the folder and onto the node, and forgets the queue entries
    // it covered. Called after every slice of a cycle, so a cycle over a whole board holds one slice at a time and a
    // restart goes on from the last slice written. `last` also writes the lists no post's update flushed: the post
    // sorts. Returns whether the folder changed.
    async writeFolder({ last }: { last: boolean }): Promise<boolean> {
        const kubo = this._community._clientsManager.getDefaultKuboRpcClient()._client;
        const handler = this._community._dbHandler;

        if (last)
            this._db.transaction(() => {
                for (const list of this._store.queryListsToFlush()) this._flush(list);
            })();

        const changes: UnixFsTreeChange[] = [];
        const repliesOfPost = this._db.prepare(
            `SELECT u.cid, u.updateCid FROM comments c JOIN ${TABLE_UPDATE_CIDS} u ON u.number = c.number WHERE c.postCid = ? AND c.depth > 0`
        );
        const movedPosts = new Set<string>();
        for (const [postCid, { file, bucket, bucketBefore }] of this._postUpdateFiles) {
            changes.push({ path: ["postUpdates", String(bucket), postCid, "update"], file: { cid: file.cid, size: file.bytes.length } });
            if (bucketBefore !== undefined && bucketBefore !== bucket) {
                // the post aged into another bucket: its folder goes there whole. The updates of its replies are
                // already on the node, so only their links are written again.
                movedPosts.add(postCid);
                changes.push({ path: ["postUpdates", String(bucketBefore), postCid] });
                for (const reply of <{ cid: string; updateCid: string }[]>repliesOfPost.all(postCid)) {
                    const replyCid = CID.parse(reply.updateCid);
                    // an update written in this same slice is not on the node yet: its size is known here
                    const size =
                        this._replyUpdateFiles.get(reply.cid)?.file.bytes.length ??
                        Number((await kubo.block.stat(replyCid, { timeout: KUBO_TIMEOUT_MS })).size);
                    changes.push({ path: ["postUpdates", String(bucket), postCid, "replies", reply.cid], file: { cid: replyCid, size } });
                }
            }
        }
        for (const [replyCid, { postCid, file }] of this._replyUpdateFiles) {
            if (movedPosts.has(postCid)) continue; // written with its post above, from the stored cid, which is this one
            const bucket = this._bucketOfPost(postCid);
            if (typeof bucket !== "number") throw Error(`Reply ${replyCid} is under post ${postCid}, which has no postUpdates bucket`);
            changes.push({
                path: ["postUpdates", String(bucket), postCid, "replies", replyCid],
                file: { cid: file.cid, size: file.bytes.length }
            });
        }
        const authorBlocks: Block[] = [];
        for (const [address, name] of this._authorsToWrite) {
            const totals: CommunityAuthor | undefined = handler.queryCommunityAuthor(address, name);
            if (!totals) continue;
            const json = deterministicStringify(totals);
            if (json === undefined) continue;
            const file = fileBlock(json);
            authorBlocks.push(file);
            changes.push({ path: ["authors", address], file: { cid: file.cid, size: file.bytes.length } });
        }
        // pages and index nodes are JSON, which the node cannot follow to the next block: each is an entry of `pages`
        const pageBlocks = this._store.queryBlocksToPut(1_000_000_000).map((block) => ({ cid: CID.parse(block.cid), bytes: block.bytes }));
        for (const block of pageBlocks)
            changes.push({ path: ["pages", block.cid.toString()], file: { cid: block.cid, size: block.bytes.length } });
        const newPages = new Set(pageBlocks.map((block) => block.cid.toString()));
        for (const cid of this._removedPageCids) if (!newPages.has(cid)) changes.push({ path: ["pages", cid] });

        const rootBefore = this._treeRoot();
        if (changes.length === 0 && (rootBefore || !last)) {
            this._forgetQueued();
            return false;
        }
        const read = new Map<string, Uint8Array>();
        const patched = await patchUnixFsTree({
            rootCid: rootBefore,
            changes,
            shardSplitThresholdBytes: TREE_SHARD_SPLIT_THRESHOLD_BYTES,
            getBlock: async (cid) => {
                const key = cid.toString();
                let bytes = read.get(key);
                if (!bytes) read.set(key, (bytes = await kubo.block.get(cid, { timeout: KUBO_TIMEOUT_MS })));
                return bytes;
            }
        });

        // TODO(#778): a repo gc between this import and the MFS entry below can take the new blocks
        let batch: Block[] = [];
        let batchBytes = 0;
        const importBatch = async () => {
            if (batch.length === 0) return;
            const car = await encodeCarV1([batch[0].cid], batch);
            batch = [];
            batchBytes = 0;
            for await (const _result of kubo.dag.import([car], { pinRoots: false, timeout: KUBO_TIMEOUT_MS })) void _result;
        };
        for (const block of [...this._updateBlocks, ...authorBlocks, ...pageBlocks, ...patched.newBlocks]) {
            batch.push(block);
            batchBytes += block.bytes.length;
            if (batchBytes >= CAR_BATCH_BYTES) await importBatch();
        }
        await importBatch();
        // The new root goes in beside the old one, which is then removed and the new one given its name. A leftover
        // from a swap that did not finish is removed first.
        const path = this._mfsPath();
        const nextPath = path + ".next";
        const options = { timeout: KUBO_TIMEOUT_MS };
        const removeIfThere = (mfsPath: string) =>
            kubo.files.rm(mfsPath, { recursive: true, ...options }).catch((error: unknown) => {
                if (!(error instanceof Error && error.message.includes("file does not exist"))) throw error;
            });
        await removeIfThere(nextPath);
        await kubo.files.cp(`/ipfs/${patched.cid.toString()}`, nextPath, { parents: true, flush: true, ...options });
        await removeIfThere(path);
        await kubo.files.mv(nextPath, path, { flush: true, ...options });

        await handler.keyvSet(KEYV_TREE_ROOT, patched.cid.toString());
        this._store.deleteBlocksToPut(pageBlocks.map((block) => block.cid.toString()));
        this._removedPageCids.clear();
        this._forgetQueued();
        return true;
    }

    // The comments written since the last call leave the queue, unless they were queued again while the cycle ran
    private _forgetQueued(): void {
        const remove = this._db.prepare(`DELETE FROM ${TABLE_QUEUE} WHERE cid = ? AND id <= ?`);
        this._db.transaction(() => {
            for (const cid of this._writtenCids) remove.run(cid, this._queueSnapshot);
        })();
        this._forgetGathered();
    }

    private _forgetGathered(): void {
        this._updateBlocks = [];
        this._postUpdateFiles.clear();
        this._replyUpdateFiles.clear();
        this._authorsToWrite.clear();
        this._writtenCids = [];
    }

    // ---- posts ageing from one postUpdates bucket into the next ----

    private _postBuckets: { checkedAtMs: number; nextChangeAtSeconds: number | undefined } | undefined;
    // When it is next worth looking for posts that changed bucket, in seconds since the epoch: when the next post is
    // due to, and no sooner than a minute after the last look. With no post due, an hour after it, for posts written since.
    postBucketsNextCheckAtSeconds(): number {
        if (!this._postBuckets) return 0;
        const checkedAt = this._postBuckets.checkedAtMs / 1000;
        const nextChangeAt = this._postBuckets.nextChangeAtSeconds;
        return nextChangeAt === undefined ? checkedAt + 3600 : Math.max(nextChangeAt, checkedAt + 60);
    }
    postBucketsCheckDue(): boolean {
        return Date.now() / 1000 >= this.postBucketsNextCheckAtSeconds();
    }
    notePostBucketsChecked(nextChangeAtSeconds: number | undefined): void {
        this._postBuckets = { checkedAtMs: Date.now(), nextChangeAtSeconds };
    }

    // ---- the community record ----

    private _stats: { value: ReturnType<LocalCommunity["_dbHandler"]["queryCommunityStats"]>; countedAtMs: number } | undefined;
    statsCountedAtMostEvery(maxAgeMs: number): ReturnType<LocalCommunity["_dbHandler"]["queryCommunityStats"]> {
        if (!this._stats || Date.now() - this._stats.countedAtMs > maxAgeMs)
            this._stats = { value: this._community._dbHandler.queryCommunityStats(), countedAtMs: Date.now() };
        return this._stats.value;
    }

    private async _readJson<Value>(cid: string): Promise<Value> {
        const cached = this._jsonByCid.get(cid);
        if (cached !== undefined) return <Value>cached;
        const kubo = this._community._clientsManager.getDefaultKuboRpcClient()._client;
        const chunks: Uint8Array[] = [];
        for await (const chunk of kubo.cat(cid, { timeout: KUBO_TIMEOUT_MS })) chunks.push(chunk);
        const value = <Value>JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (this._jsonByCid.size >= 2000) this._jsonByCid.clear();
        this._jsonByCid.set(cid, value);
        return value;
    }

    // The folders the record names by their cids
    async recordFolders(): Promise<{ postUpdates: Record<string, string> | undefined; authors: string | undefined }> {
        const root = this._treeRoot();
        if (!root) return { postUpdates: undefined, authors: undefined };
        const kubo = this._community._clientsManager.getDefaultKuboRpcClient()._client;
        const getBlock = (cid: CID) => kubo.block.get(cid, { timeout: KUBO_TIMEOUT_MS });
        const top = await lookupUnixFsDirectoryEntries({ directoryCid: root, names: ["postUpdates", "authors"], getBlock });
        const postUpdatesFolder = top.get("postUpdates");
        const buckets = postUpdatesFolder
            ? await lookupUnixFsDirectoryEntries({
                  directoryCid: postUpdatesFolder.cid,
                  names: this._community._postUpdatesBuckets.map(String),
                  getBlock
              })
            : new Map<string, { cid: CID }>();
        const postUpdates = Object.fromEntries([...buckets].map(([bucket, entry]) => [bucket, entry.cid.toString()]));
        return { postUpdates: Object.keys(postUpdates).length > 0 ? postUpdates : undefined, authors: top.get("authors")?.cid.toString() };
    }

    // What the record says of posts: the index of each post sort, and the first posts of the preloaded sort in full,
    // as many as fit in `preloadedPageSizeBytes`, with the totals of their authors
    async recordPosts(
        preloadedPageSizeBytes: number
    ): Promise<{ pages: Record<string, PageIpfs>; pageIndexCids: Record<string, string> } | undefined> {
        const pageIndexCids: Record<string, string> = {};
        for (const sort of POST_SORTS) {
            const rootCid = this._store.queryRootCid(POSTS_LIST(sort));
            if (rootCid) pageIndexCids[sort] = rootCid;
        }
        const comments: PageIpfs["comments"] = [];
        const authors: Record<string, CommunityAuthor> = {};
        let bytes = 0;
        for (const id of this._store.queryFirstEntryIds(POSTS_LIST(PRELOADED_POST_SORT), 200)) {
            const cids = this._resolveEntries([id]).get(id);
            if (!cids) continue;
            // The comment comes from its row, as every page of today's format builds it. Its update is read back by
            // cid: the file this community wrote, byte for byte what it signed.
            const [row] = this._community._dbHandler.queryCommentsByCids([cids.cid]);
            if (!row) continue;
            const comment = deriveCommentIpfsFromCommentTableRow(row);
            const commentUpdate = await this._readJson<CommentUpdateType>(cids.updateCid);
            const author = this._community._dbHandler.queryCommunityAuthor(row.authorSignerAddress, getAuthorNameFromWire(row.author));
            const entryBytes =
                Buffer.byteLength(JSON.stringify({ comment, commentUpdate }), "utf8") +
                (author ? Buffer.byteLength(JSON.stringify(author)) + 60 : 0);
            if (bytes + entryBytes > preloadedPageSizeBytes) break;
            bytes += entryBytes;
            comments.push({ comment, commentUpdate });
            if (author) authors[row.authorSignerAddress] = author;
        }
        if (Object.keys(pageIndexCids).length === 0) return undefined;
        return { pages: { [PRELOADED_POST_SORT]: <PageIpfs>(<unknown>{ comments, authors }) }, pageIndexCids };
    }
}

const instances = new WeakMap<LocalCommunity, ScalableRecords>();
// The community's scalable records, when the format is switched on
export function scalableRecordsOf(community: LocalCommunity): ScalableRecords | undefined {
    if (!scalableRecordsEnabled()) return undefined;
    let records = instances.get(community);
    // a community that was stopped and started again has a new database connection
    if (!records || records.usesAnotherDatabase()) {
        records = new ScalableRecords(community);
        records.createTablesIfNeeded();
        instances.set(community, records);
    }
    return records;
}
