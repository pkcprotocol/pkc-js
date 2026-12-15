import { hideClassPrivateProps, retryKuboIpfsAddAndProvide, timestamp } from "../../../util.js";
import { calculateIpfsCid } from "../../../ipfs-cid.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import v8 from "node:v8";
import { createHash } from "node:crypto";
import QuickLRU from "quick-lru";
import { Buffer } from "buffer";
import { LocalCommunity } from "./local-community.js";
import assert from "assert";
import type {
    AllPageCids,
    ModQueueCommentInPage,
    ModQueuePageIpfs,
    PageIpfs,
    PageSortReplyEntry,
    PageSortExclusionOptionName,
    PostSortName,
    PostsPagesTypeIpfs,
    RepliesPagesTypeIpfs,
    ReplySortName
} from "../../../pages/types.js";
import type { CommentsTableRow, CommentUpdateType } from "../../../publications/comment/types.js";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import env from "../../../version.js";
import { PKCError } from "../../../pkc-error.js";
import { isBuiltInScorer, type ResolvedPageSort } from "./page-sorts/index.js";
import {
    createDescendantsLookup,
    filterRepliesForPageSort,
    orderPageCommentsByScore,
    partitionPageCommentsForSort,
    scorePageCommentsWithFile,
    stripRepliesFromPageComment
} from "../../../pages/page-sort-scoring.js";
import { MAX_PAGE_SIZE_BYTES } from "../../../pages/page-size.js";
import type { PageSortScope } from "../../../community/types.js";
import type { CommunityIpfsType } from "../../../community/types.js";
import { cleanUpBeforePublishing, signCommentUpdateForChallengeVerification } from "../../../signer/signatures.js";
import { allSettledThenThrowFirst, deriveCommentIpfsFromCommentTableRow } from "../util.js";
import { sha256 } from "js-sha256";

export type PageOptions = {
    excludeRemovedComments: boolean;
    excludeDeletedComments: boolean;
    excludeCommentPendingApproval: boolean; // Exclude comments waiting in mod queue for approval or disapproval
    excludeCommentWithApprovedFalse: boolean; // comment has only {approved: false}
    commentUpdateFieldsToExclude?: (keyof CommentUpdateType)[];
    parentCid: string | null;
    preloadedPage?: PostSortName | ReplySortName; // informational; which sorts embed is decided by settings.pages (issue #73)
    baseTimestamp: number;
    firstPageSizeBytes: number;
};

type SinglePreloadedPageRes = Record<PostSortName | ReplySortName, PageIpfs>;

type PageCidUndefinedIfPreloadedPage = [undefined, ...string[]] | string[];

// One sort's added pages: every chunk's CID (the embedded first page of a preloaded sort has none) and, for a
// preloaded sort, the first page as an object, the only page object a generation builds (issue #351).
type AddedPageChunksToIpfsRes = Partial<
    Record<PostSortName | ReplySortName, { firstPage?: PageIpfs; cids: PageCidUndefinedIfPreloadedPage }>
>;

// Sorts whose file threw during this generation, keyed by sortName. They are skipped so the remaining sorts still
// publish; the publish paths turn each entry into an error event (ERR_PAGE_SORT_FAILED_TO_GENERATE).
export type FailedPageSorts = Record<string, PKCError>;

export type MultiPageGenerationResult<T extends PostsPagesTypeIpfs | RepliesPagesTypeIpfs> = T & {
    allPageCids: AllPageCids;
    failedSorts: FailedPageSorts;
    flatSortNames: string[]; // what the sorts of this generation are, for the DB row of what it produced (deriveDbReplies)
};

export type PageGenerationResult<T extends PostsPagesTypeIpfs | RepliesPagesTypeIpfs> =
    | MultiPageGenerationResult<T>
    | { singlePreloadedPage: SinglePreloadedPageRes; failedSorts: FailedPageSorts; flatSortNames: string[] } // every preloaded sort fit in one chunk, nothing else generated
    | undefined; // nothing to paginate

type PageComment = PageIpfs["comments"][number];

type SortedPageSort = { sort: ResolvedPageSort; chunks: PageComment[][] };

// The wire shape (`{ pages, pageCids? }`) of either generation result. `pages` holds only the preloaded sorts'
// embedded first pages; a preloaded sort that overflowed into more chunks continues through pages[sort].nextCid,
// and a sort that is not embedded is reachable through pageCids only.
export function wirePagesFromGeneration<T extends PostsPagesTypeIpfs | RepliesPagesTypeIpfs>(
    generated: NonNullable<PageGenerationResult<T>>
): T {
    if ("singlePreloadedPage" in generated) return { pages: generated.singlePreloadedPage } as T;
    return { pages: generated.pages, ...(generated.pageCids ? { pageCids: generated.pageCids } : {}) } as T;
}

const MB = 1024 * 1024;
const NON_PRELOADED_FIRST_PAGE_SIZE = MB; // pageCids first pages are always capped at 1mib, regardless of the preload budget
const SAFETY_MARGIN = 1024; // 1KiB under every page limit when chunking
const NEXT_CID_PLACEHOLDER = "QmXsYKgNH7XoZXdLko5uDvtWSRNE2AXuQ4u8KxVpCacrZx"; // any CIDv0: what a nextCid costs

// A page is its entries' canonical JSON joined inside this wrapper: keys sorted, and "comments" sorts before
// "nextCid", so the join is byte-identical to safe-stable-stringify of the page object (issue #351).
const PAGE_OPEN = '{"comments":[';
const PAGE_CLOSE = "]}";
const pageCloseWithNextCid = (nextCid: string): string => `],"nextCid":${JSON.stringify(nextCid)}}`;
const PAGE_OPEN_BYTES = Buffer.byteLength(PAGE_OPEN);
const PAGE_CLOSE_BYTES = Buffer.byteLength(PAGE_CLOSE);
const PAGE_CLOSE_WITH_CID_BYTES = Buffer.byteLength(pageCloseWithNextCid(NEXT_CID_PLACEHOLDER));

// The UTF-8 size of a page holding entries of the given sizes
function pageBytes(entrySizes: number[], hasNextCid: boolean): number {
    let bytes = PAGE_OPEN_BYTES + (hasNextCid ? PAGE_CLOSE_WITH_CID_BYTES : PAGE_CLOSE_BYTES) + Math.max(entrySizes.length - 1, 0);
    for (const size of entrySizes) bytes += size;
    return bytes;
}

const SERIALIZE_BATCH = 256; // entries resolved and serialized per database round trip

// How many bytes of serialized entries a community keeps between generations: an eighth of the heap limit (so
// --max-old-space-size scales it), never under 32 MiB or over 512 MiB. Past it, pages re-serialize what they need.
function serializedEntryCacheBudgetBytes(): number {
    const heapLimit = v8.getHeapStatistics().heap_size_limit;
    return Math.min(Math.max(Math.floor(heapLimit / 8), 32 * MB), 512 * MB);
}

// Where a generation's page entries come from once the comment set is loaded: the JSON a page holds for each entry
// (nested reply pages resolved from the database), and the wire object of each (for an embedded page). Both are
// called per bounded batch, so the reply rows a board holds are streamed through, never held at once (issue #351).
export type PageEntrySource = {
    serialize: (entries: PageComment[]) => string[];
    resolve: (entries: PageComment[]) => PageComment[];
};

// Serialized entries kept across generations, by cid and shape, valid while the CommentUpdate's updatedAt is
// unchanged: a CommentUpdate is recalculated (new updatedAt) whenever anything under the comment changes, so the
// same (cid, updatedAt) serializes to the same bytes. The shape is whether the entry carries `replies`: one
// generation loads the same reply twice when a post has nested and flat sorts, with its reply tree for the nested
// sorts and without `replies` for the flat ones (queryFlattenedPageReplies excludes the column), and the two must
// not share bytes, or a flat page would embed the nested JSON. Bounded by a byte budget; a changed entry replaces
// its old bytes, a new entry is kept only while the budget allows, and entries a generation did not see are
// dropped after it, so a steady board costs a serialization per changed post and the budget's worth of memory
// (issue #351).
class EntryJsonCache {
    private _byKey = new Map<string, { cid: string; updatedAt: number; json: string; bytes: number; id: number }>();
    private _bytes = 0;
    private _nextId = 0;

    constructor(private readonly _budgetBytes: number) {}

    private static _key(entry: PageComment): string {
        return entry.commentUpdate.replies === undefined ? entry.commentUpdate.cid : `${entry.commentUpdate.cid}+replies`;
    }

    get(entry: PageComment): { json: string; bytes: number; id: number } | undefined {
        const cached = this._byKey.get(EntryJsonCache._key(entry));
        return cached && cached.updatedAt === entry.commentUpdate.updatedAt ? cached : undefined;
    }

    offer(entry: PageComment, json: string, bytes: number): void {
        const key = EntryJsonCache._key(entry);
        const previous = this._byKey.get(key);
        const budgetAfter = this._bytes - (previous?.bytes ?? 0) + bytes;
        if (budgetAfter > this._budgetBytes) {
            if (previous) this._drop(key);
            return;
        }
        this._byKey.set(key, { cid: entry.commentUpdate.cid, updatedAt: entry.commentUpdate.updatedAt, json, bytes, id: ++this._nextId });
        this._bytes = budgetAfter;
    }

    // Keep only the cids a generation listed (a purged or excluded post frees its bytes)
    retainOnly(cids: Set<string>): void {
        for (const [key, cached] of [...this._byKey.entries()]) if (!cids.has(cached.cid)) this._drop(key);
    }

    private _drop(key: string): void {
        const cached = this._byKey.get(key);
        if (!cached) return;
        this._byKey.delete(key);
        this._bytes -= cached.bytes;
    }
}

// Admission by bytes for the pages being built at once: sorts add their pages in parallel, but a page's string (its
// entries fetched plus the join) lives in memory until its add returns, and the doubling page sizes make late pages
// of a large board hundreds of MiB. A page waits until the bytes in flight fit the budget; one that exceeds the
// budget alone runs when nothing else is in flight, so generation always makes progress (issue #351).
class PageBytesBudget {
    private _inFlight = 0;
    private _waiting: { bytes: number; resume: () => void }[] = [];

    constructor(private readonly _budgetBytes: number) {}

    private _fits(bytes: number): boolean {
        return this._inFlight === 0 || this._inFlight + bytes <= this._budgetBytes;
    }

    async acquire(bytes: number): Promise<() => void> {
        if (this._fits(bytes)) this._inFlight += bytes;
        else await new Promise<void>((resume) => this._waiting.push({ bytes, resume })); // counted by the release that admits it
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this._inFlight -= bytes;
            // Admit waiters in arrival order while they fit, counting each before it resumes so a caller that
            // releases and acquires again in the same tick cannot slip in ahead of it
            for (let i = 0; i < this._waiting.length; ) {
                if (!this._fits(this._waiting[i].bytes)) {
                    i++;
                    continue;
                }
                const [next] = this._waiting.splice(i, 1);
                this._inFlight += next.bytes;
                next.resume();
            }
        };
    }
}

// The serialized form of one generation's entries: each entry's canonical page JSON and that JSON's UTF-8 size.
// Sizes are kept for every entry, since every sort's chunking needs them; the strings live in the cache, so a
// board's resolved reply trees are never all in memory. Sizing streams: entries the cache does not hold are
// resolved and serialized a batch at a time; a page fetches what the cache does not hold in one batch when it is
// built (issue #351).
class SerializedEntries {
    private _sizes = new Map<PageComment, number>();

    constructor(
        private readonly _source: PageEntrySource,
        private readonly _cache: EntryJsonCache
    ) {}

    sizeAll(entries: PageComment[]): void {
        const pending: PageComment[] = [];
        for (const entry of entries) {
            if (this._sizes.has(entry)) continue;
            const cached = this._cache.get(entry);
            if (cached) this._sizes.set(entry, cached.bytes);
            else pending.push(entry);
        }
        for (let start = 0; start < pending.length; start += SERIALIZE_BATCH) {
            const batch = pending.slice(start, start + SERIALIZE_BATCH);
            const strings = this._source.serialize(batch);
            for (let i = 0; i < batch.length; i++) {
                const bytes = Buffer.byteLength(strings[i]);
                this._sizes.set(batch[i], bytes);
                this._cache.offer(batch[i], strings[i], bytes);
            }
        }
    }

    sizeOf = (entry: PageComment): number => {
        const size = this._sizes.get(entry);
        assert(size !== undefined, "entry was not serialized before chunking");
        return size;
    };

    // Each retained string has an id that this cache never reuses. A page is the ordered strings
    // and the link to the next page. Replacing or evicting even one entry forces a rebuild.
    postPageKey(entries: PageComment[], nextCid: string | undefined, posts: EntryJsonCache | undefined): string | undefined {
        if (this._cache !== posts) return;
        const ids = [];
        for (const entry of entries) {
            const cached = posts.get(entry);
            if (!cached) return;
            ids.push(cached.id);
        }
        return createHash("sha256")
            .update(JSON.stringify([nextCid, ids]))
            .digest("hex");
    }

    // The JSON of each entry, in the given order
    stringsOf(entries: PageComment[]): string[] {
        const strings: string[] = new Array(entries.length);
        const missing: number[] = [];
        for (let i = 0; i < entries.length; i++) {
            const cached = this._cache.get(entries[i]);
            if (cached) strings[i] = cached.json;
            else missing.push(i);
        }
        for (let start = 0; start < missing.length; start += SERIALIZE_BATCH) {
            const indexes = missing.slice(start, start + SERIALIZE_BATCH);
            const serialized = this._source.serialize(indexes.map((i) => entries[i]));
            for (let k = 0; k < indexes.length; k++) strings[indexes[k]] = serialized[k];
        }
        return strings;
    }
}

export class PageGenerator {
    private _community: LocalCommunity;
    private _postEntryCache: EntryJsonCache | undefined; // post page entries across generations, see EntryJsonCache
    private _postRows = new Map<string, { entry: PageComment; bytes: number }>();
    private readonly _postPages = new QuickLRU<string, { key: string; firstPostCid: string }>({ maxSize: 512 });
    private _log: Logger;

    constructor(community: PageGenerator["_community"]) {
        this._community = community;
        this._log = community._log.child({ namespace: "page-generator" });
        hideClassPrivateProps(this);
    }

    private async addQueuedCommentChunksToIpfs(
        chunks: ModQueueCommentInPage[][],
        sortName = "pendingApproval"
    ): Promise<{ pages: ModQueuePageIpfs[]; cids: string[] }> {
        const ipfsClient = this._community._clientsManager.getDefaultKuboRpcClient();
        const listOfPage: ModQueuePageIpfs[] = new Array(chunks.length);
        const cids: string[] = new Array(chunks.length);
        for (let i = chunks.length - 1; i >= 0; i--) {
            const modQueuePageIpfs: ModQueuePageIpfs = { nextCid: cids[i + 1], comments: chunks[i] };
            if (!modQueuePageIpfs.nextCid) delete modQueuePageIpfs.nextCid; // we don't to include undefined anywhere in the protocol
            const content = deterministicStringify(modQueuePageIpfs);
            // A page's size is its UTF-8 bytes, the number a reader's download limit counts, checked before the add
            const pageSizeBytes = Buffer.byteLength(content);
            const expectedSize = Math.min(MB * Math.pow(2, i), MAX_PAGE_SIZE_BYTES);
            if (pageSizeBytes > expectedSize)
                throw new PKCError("ERR_PAGE_GENERATED_IS_OVER_EXPECTED_SIZE", {
                    pageSizeBytes,
                    pageIpfs: modQueuePageIpfs,
                    expectedSize,
                    sortName,
                    pageNum: i
                });
            // Not recorded as a pin about to be made, unlike a posts or replies page: the stored record names the
            // first mod queue page only, so a later page left behind by a failed cycle could not be told from one the
            // published queue still chains to, and unpinning that one is worse than keeping the other (issue #671)
            const addRes = await retryKuboIpfsAddAndProvide({
                ipfsClient: ipfsClient._client,
                log: this._log,
                content,
                addOptions: { pin: true },
                provideOptions: { recursive: true },
                provideInBackground: true
            });
            cids[i] = addRes.path;
            listOfPage[i] = modQueuePageIpfs;
        }
        return { pages: listOfPage, cids };
    }

    // Add one sort's chunks, last page first so each page knows its nextCid. Every page is the join of its entries'
    // serialized JSON, sized exactly before the add; a preloaded sort's first chunk is not added but returned as the
    // page object the record embeds (its entries materialized from the database, nested replies resolved).
    private async _addChunksToIpfs({
        chunks,
        sortName,
        serialized,
        embedFirst,
        source,
        budget
    }: {
        chunks: PageComment[][];
        sortName: PostSortName | ReplySortName;
        serialized: SerializedEntries;
        embedFirst: boolean;
        source: PageEntrySource;
        budget: PageBytesBudget;
    }): Promise<AddedPageChunksToIpfsRes> {
        assert(chunks.length > 0);
        const cids: (string | undefined)[] = new Array(chunks.length);
        for (let pageNum = chunks.length - 1; pageNum >= (embedFirst ? 1 : 0); pageNum--) {
            const nextCid = cids[pageNum + 1];
            // pageCids pages may grow 1, 2, 4... MiB up to MAX_PAGE_SIZE_BYTES; the pages after an embedded first page start at 1 MiB
            const maximumPageSize = Math.min(MB * Math.pow(2, embedFirst ? Math.max(pageNum - 1, 0) : pageNum), MAX_PAGE_SIZE_BYTES);
            const entries = chunks[pageNum];
            const entrySizes = entries.map(serialized.sizeOf);
            const calculatedSize = pageBytes(entrySizes, nextCid !== undefined);
            if (calculatedSize > maximumPageSize)
                throw new PKCError("ERR_PAGE_GENERATED_IS_OVER_EXPECTED_SIZE", {
                    calculatedSizeOfStringifedPageIpfs: calculatedSize,
                    expectedSize: maximumPageSize,
                    commentCount: entries.length,
                    sortName,
                    pageNum
                });
            // the entries' strings plus their join are both held until the add returns
            const release = await budget.acquire(2 * pageBytes(entrySizes, nextCid !== undefined));
            try {
                const previousCid = this._community._postsAllPageCids?.[sortName]?.[embedFirst ? pageNum - 1 : pageNum];
                cids[pageNum] = await this._buildAndAddPage({
                    entries,
                    nextCid,
                    serialized,
                    maximumPageSize,
                    sortName,
                    pageNum,
                    previousCid
                });
            } finally {
                release();
            }
        }
        if (!embedFirst) return { [sortName]: { cids: cids as string[] } };
        const firstPage: PageIpfs = { comments: source.resolve(chunks[0]) };
        if (cids[1]) firstPage.nextCid = cids[1]; // else every comment fit in the embedded page, nothing to continue to
        return { [sortName]: { firstPage, cids: cids as PageCidUndefinedIfPreloadedPage } };
    }

    // Build one page's string and add it. Its own function on purpose: a suspended async function keeps its
    // registers, so a page string built inside the loop of _addChunksToIpfs would stay alive while the loop waits for
    // the next page's budget; here it dies with this frame as soon as the add returns (issue #351).
    private async _buildAndAddPage({
        entries,
        nextCid,
        serialized,
        maximumPageSize,
        sortName,
        pageNum,
        previousCid
    }: {
        entries: PageComment[];
        nextCid: string | undefined;
        serialized: SerializedEntries;
        maximumPageSize: number;
        sortName: PostSortName | ReplySortName;
        pageNum: number;
        previousCid: string | undefined;
    }): Promise<string> {
        const ipfsClient = this._community._clientsManager.getDefaultKuboRpcClient()._client;
        const key = this._postEntryCache && serialized.postPageKey(entries, nextCid, this._postEntryCache);
        // Reuse only a page still referenced by the published record. Confirm Kubo's recursive
        // pin too, since a host can lose a pin or switch repositories between cycles.
        if (key && previousCid && this._postPages.get(previousCid)?.key === key) {
            try {
                for await (const pin of ipfsClient.pin.ls({ paths: previousCid, type: "recursive" })) {
                    if (pin.type === "recursive" && pin.cid.toString() === previousCid) return previousCid;
                }
            } catch (error) {
                this._log.trace("Could not confirm the previous page pin, adding the page again", previousCid, error);
            }
        }
        const content = PAGE_OPEN + serialized.stringsOf(entries).join(",") + (nextCid ? pageCloseWithNextCid(nextCid) : PAGE_CLOSE);
        // The size that was budgeted is the entries' summed UTF-8 sizes; this is the page as actually serialized
        const pageSizeBytes = Buffer.byteLength(content);
        if (pageSizeBytes > maximumPageSize)
            throw new PKCError("ERR_PAGE_GENERATED_IS_OVER_EXPECTED_SIZE", {
                pageSizeBytes,
                expectedSize: maximumPageSize,
                commentCount: entries.length,
                sortName,
                pageNum
            });
        // Before the pin: a cycle that fails or a process that dies before storing what names this page leaves the row
        // behind, and the next cycle unpins it (issue #671)
        this._community._dbHandler.recordPinsAboutToBeMade([await calculateIpfsCid(content)]);
        const addRes = await retryKuboIpfsAddAndProvide({
            ipfsClient,
            log: this._log,
            content,
            addOptions: { pin: true },
            provideOptions: { recursive: true },
            provideInBackground: true
        });
        if (key) this._postPages.set(addRes.path, { key, firstPostCid: entries[0].commentUpdate.cid });
        return addRes.path;
    }

    // Split comments into pages: the first under firstPageSizeBytes, then 1, 2, 4... MiB up to MAX_PAGE_SIZE_BYTES, each 1 KiB
    // under its limit.
    // The page is full and end is the first entry that did not fit. Keep the next page's
    // first post in place if doing so leaves this one at least half full. Otherwise aim for
    // 7/8 full so a later insertion near the front does not displace an entry from every page.
    // Only the cut moves. The entry cache and nextCid still decide whether bytes can be reused.
    private _postPageCut({
        comments,
        entryBytes,
        start,
        end,
        bytes,
        budget,
        nextPage
    }: {
        comments: PageComment[] | ModQueueCommentInPage[];
        entryBytes: number[];
        start: number;
        end: number;
        bytes: number;
        budget: number;
        nextPage?: string;
    }): number {
        const anchor = nextPage && this._postPages.get(nextPage)?.firstPostCid;
        let cut = end;
        for (let index = end; index > start && bytes >= budget / 2; index--) {
            if (comments[index].commentUpdate.cid === anchor) return index;
            if (bytes >= (budget * 7) / 8) cut = index;
            else if (!anchor) break;
            bytes -= entryBytes[index - 1] + 1;
        }
        return cut;
    }

    // A page is measured as a reader counts it: its UTF-8 bytes (wrapper, entries, commas) against its limit. `sizeOf` gives an
    // entry's UTF-8 JSON size when the caller already serialized it (the page generator does, once per entry for
    // every sort), else each comment is stringified here.
    _chunkComments<T extends PageIpfs["comments"] | ModQueuePageIpfs["comments"]>({
        comments,
        firstPageSizeBytes,
        sizeOf,
        postContinuations
    }: {
        comments: T;
        firstPageSizeBytes: number;
        sizeOf?: (entry: T[number]) => number;
        postContinuations?: string[]; // previous post chain after its first (embedded or linked) page
    }): T[] {
        const FIRST_PAGE_SIZE = firstPageSizeBytes; // dynamic page size for preloaded sorts, 1MB for others
        const bytesOf = sizeOf ?? ((entry: T[number]) => Buffer.byteLength(JSON.stringify(entry)));
        const entryBytes: number[] = new Array(comments.length);
        for (let i = 0; i < comments.length; i++) entryBytes[i] = bytesOf(comments[i]);

        // Quick check for small arrays - if everything fits in one page, no nextCid needed
        if (pageBytes(entryBytes, false) <= FIRST_PAGE_SIZE) return [comments]; // Single page, no chunking needed

        // The wrapper's bytes with and without nextCid (the entries and their commas are added as they come)
        const WRAPPER_WITH_CID_BYTES = pageBytes([], true);
        const WRAPPER_WITHOUT_CID_BYTES = pageBytes([], false);

        const chunks: T[] = [];
        let start = 0;
        while (start < comments.length) {
            const index = chunks.length;
            const maxSize = index === 0 ? FIRST_PAGE_SIZE : Math.min(MB * 2 ** (index - 1), MAX_PAGE_SIZE_BYTES);
            const budget = maxSize - SAFETY_MARGIN;
            let bytes = start === comments.length - 1 ? WRAPPER_WITHOUT_CID_BYTES : WRAPPER_WITH_CID_BYTES;
            let end = start;
            while (end < comments.length) {
                const extra = entryBytes[end] + (end === start ? 0 : 1);
                if (bytes + extra > budget) break;
                bytes += extra;
                end++;
            }
            if (end === start) {
                // Keep oversized entries intact. The caller can move an oversized preload to pageCids.
                this._log.trace(
                    `_chunkComments: Single comment at index ${start} (${entryBytes[start]} bytes) is large relative to page size limit (${maxSize}) for page ${index}`
                );
                end++;
            } else if (postContinuations && index > 0 && end < comments.length) {
                // Keep the first page full. Only post continuations use flexible boundaries.
                end = this._postPageCut({ comments, entryBytes, start, end, bytes, budget, nextPage: postContinuations[index] });
            }
            chunks.push(comments.slice(start, end) as T);
            start = end;
        }

        return chunks;
    }

    // Apply one sort to a loaded comment set: pinned placement, the maxAge window, then the file's `score` per
    // comment, which drops what it declines.
    // The exclusions were already applied by the SQL that loaded the set, and to `replies` (the scope's descendants,
    // loaded once per generation and only for a file that declares requireReplies).
    sortComments(
        comments: PageIpfs["comments"],
        sort: ResolvedPageSort,
        baseTimestamp: number,
        replies?: PageSortReplyEntry[],
        stripEntry?: (entry: PageComment) => PageComment,
        streamReplies?: (ordered: PageComment[]) => (cid: string) => PageSortReplyEntry[]
    ): PageIpfs["comments"] {
        const { options } = sort;
        const { pinned, unpinned } = partitionPageCommentsForSort({ comments, reserved: sort, baseTimestamp });
        if (pinned.length + unpinned.length === 0) return [];
        // a requireReplies post sort scores pinned then unpinned in this order, and the provider streams subtrees along it
        const descendantsOf = streamReplies && sort.file.requireReplies ? streamReplies([...pinned, ...unpinned]) : undefined;
        return orderPageCommentsByScore({
            pinned,
            unpinned,
            sortName: sort.sortName,
            scoreOf: scorePageCommentsWithFile({ file: sort.file, options, baseTimestamp, replies, stripEntry, descendantsOf })
        });
    }

    async sortAndChunkComments(
        unsortedComments: PageIpfs["comments"],
        sort: ResolvedPageSort,
        options: Pick<PageOptions, "baseTimestamp" | "firstPageSizeBytes" | "parentCid"> & {
            replies?: PageSortReplyEntry[];
            sizeOf?: (entry: PageComment) => number;
            stripEntry?: (entry: PageComment) => PageComment;
            streamReplies?: (ordered: PageComment[]) => (cid: string) => PageSortReplyEntry[];
        }
    ): Promise<PageIpfs["comments"][]> {
        if (unsortedComments.length === 0) throw Error("Should not provide empty array of comments to sort");
        const commentsSorted = this.sortComments(
            unsortedComments,
            sort,
            options.baseTimestamp,
            options.replies,
            options.stripEntry,
            options.streamReplies
        );
        if (commentsSorted.length === 0) return [];
        const previous = this._community._postsAllPageCids?.[sort.sortName] ?? [];
        return this._chunkComments({
            comments: commentsSorted,
            firstPageSizeBytes: options.firstPageSizeBytes,
            sizeOf: options.sizeOf,
            postContinuations: options.parentCid === null ? (sort.preloaded ? previous : previous.slice(1)) : undefined
        });
    }

    // The reply set requireReplies sorts score over: one query per generation, shared by every such sort, with only
    // foreign replies dropped (filterRepliesForPageSort; a sort's exclusions are the file's to apply, issue #407).
    // Nothing runs unless a sort asks.
    private _createRepliesLoader(load: () => PageSortReplyEntry[]): (sort: ResolvedPageSort) => PageSortReplyEntry[] {
        let replies: PageSortReplyEntry[] | undefined;
        return () => (replies ??= filterRepliesForPageSort({ replies: load(), communityAddress: this._community.address }));
    }

    // The reply set a requireReplies post sort scores over, streamed: the provider walks the posts in the order the
    // scorer asks for them and loads one batch of posts' subtrees at a time (lean entries, foreign replies dropped,
    // tombstones kept: issue #407), so a board's replies are never in memory at once; the file still receives each post's whole subtree
    // (issue #351). A post asked out of order (never, in practice) just loads its own batch.
    private _createStreamingRepliesProvider(): (ordered: PageComment[]) => (cid: string) => PageSortReplyEntry[] {
        const db = this._community._dbHandler;
        const communityAddress = this._community.address;
        return (ordered) => {
            const indexOf = new Map(ordered.map((entry, index) => [entry.commentUpdate.cid, index]));
            let batchStart = -1;
            let batchEnd = -1;
            let descendantsOf: ((cid: string) => PageSortReplyEntry[]) | undefined;
            return (cid) => {
                const index = indexOf.get(cid);
                if (index === undefined) return [];
                if (index < batchStart || index >= batchEnd || !descendantsOf) {
                    batchStart = index;
                    batchEnd = Math.min(index + SERIALIZE_BATCH, ordered.length);
                    const replies = db.queryAllRepliesForPageSort({
                        postCids: ordered.slice(batchStart, batchEnd).map((entry) => entry.commentUpdate.cid)
                    });
                    descendantsOf = createDescendantsLookup(filterRepliesForPageSort({ replies, communityAddress }));
                }
                return descendantsOf(cid);
            };
        };
    }

    // Load the comment set each sort runs over. Sorts that share the same exclusion options (all of them, unless an
    // owner set an exclude* option on one entry) share one query; flat sorts have their own query shape.
    private _createCommentLoader(
        load: (exclusions: Record<PageSortExclusionOptionName, boolean>, flat: boolean) => PageIpfs["comments"]
    ): ((sort: ResolvedPageSort) => PageIpfs["comments"]) & { loaded: () => PageIpfs["comments"] } {
        const cache = new Map<string, PageIpfs["comments"]>();
        const loader = (sort: ResolvedPageSort) => {
            const exclusions = sort.exclusions;
            const key = `${sort.flat}:${JSON.stringify(exclusions)}`;
            if (!cache.has(key)) cache.set(key, load(exclusions, sort.flat));
            return cache.get(key)!;
        };
        loader.loaded = () => [...cache.values()].flat(); // every entry any sort of this generation loaded
        return loader;
    }

    // Generic generation for one scope (community posts, or one comment's replies) from its configured sorts.
    //
    // 1. Every sort is applied to its comment set; a sort whose file throws is recorded in failedSorts and skipped so
    //    the remaining sorts still publish. When that leaves no pages at all the generation throws
    //    ERR_ALL_PAGE_SORTS_FAILED_TO_GENERATE (failedSorts in its details) instead of returning "nothing to
    //    paginate": publishing an empty scope would replace a live feed on a sort file's bug. Loading the comment
    //    set is pkc-js's own code, so an error there (a busy sqlite, a malformed row) propagates as well. Either
    //    way the cycle aborts, the last good record stays published and the sync loop retries next cycle.
    // 2. Preloaded sorts split preloadedPageSizeBytes equally. One whose first chunk does not fit its share drops to
    //    pageCids (it is generated like a non-preloaded sort) while the others still embed.
    // 3. If every preloaded sort fits in a single chunk, the single-page shortcut applies: only those pages are returned
    //    and nothing else is generated (docs/protocol/pages.md, "single-chunk shortcut"). Skipping the other sorts is
    //    only sound when a client holding the embedded pages can build them locally, so when any sort would be
    //    skipped (a non-preloaded or demoted one) every embedded page must hold the whole comment set: a windowed or
    //    filtered preloaded sort next to other sorts takes the full path instead. With no preloaded sort at all there
    //    is no shortcut and every sort goes to pageCids.
    // 4. Otherwise preloaded sorts embed their first chunk and add the rest to IPFS; the others add every chunk.
    // Results keep the configured order so `pages` keys tell a client which preloaded sort is the default.
    //
    // The comment sets are lean: an entry carries its DB-format reply refs, which `score` never sees since `replies`
    // is stripped. What a page holds for an entry comes from `source`, which resolves a batch's nested reply pages
    // from rows; entries are sized through SerializedEntries (serialized a batch at a time, strings kept in the
    // entry cache while its budget allows) and fetched per page when built, so a sort costs an ordered list of
    // references, and a board's reply trees stream through instead of being held at once (issue #351).
    private async _generatePagesForSorts<T extends PostsPagesTypeIpfs | RepliesPagesTypeIpfs>({
        scope,
        sorts,
        loadComments,
        loadReplies,
        streamReplies,
        source,
        entryCache,
        preloadedPageSizeBytes,
        baseTimestamp,
        parentCid
    }: {
        scope: PageSortScope;
        sorts: ResolvedPageSort[];
        loadComments: (sort: ResolvedPageSort) => PageIpfs["comments"];
        loadReplies?: (sort: ResolvedPageSort) => PageSortReplyEntry[]; // the scope's descendants at once (reply scope), for a requireReplies file
        streamReplies?: (sort: ResolvedPageSort) => (ordered: PageComment[]) => (cid: string) => PageSortReplyEntry[]; // or streamed (post scope)
        source: PageEntrySource;
        entryCache: EntryJsonCache;
        preloadedPageSizeBytes: number;
        baseTimestamp: number;
        parentCid: string | null;
    }): Promise<PageGenerationResult<T>> {
        if (sorts.length === 0) return undefined;
        const failedSorts: FailedPageSorts = {};
        const fail = (sort: ResolvedPageSort, error: unknown) => {
            failedSorts[sort.sortName] = new PKCError("ERR_PAGE_SORT_FAILED_TO_GENERATE", {
                sortName: sort.sortName,
                scope,
                pageSortName: sort.settings.name ?? sort.settings.path,
                error
            });
        };

        // Load first so the preload budget is split only among preloaded sorts that have something to embed. Not
        // inside the per-sort net: only the sort file's own code may fail a single sort (see 1. above).
        const loaded: { sort: ResolvedPageSort; comments: PageIpfs["comments"]; replies?: PageSortReplyEntry[] }[] = [];
        for (const sort of sorts) {
            const comments = loadComments(sort);
            if (comments.length > 0)
                loaded.push({ sort, comments, ...(sort.file.requireReplies && loadReplies ? { replies: loadReplies(sort) } : {}) });
        }
        if (loaded.length === 0) return undefined;

        const serialized = new SerializedEntries(source, entryCache);
        for (const { comments } of loaded) serialized.sizeAll(comments); // one serialization per entry, shared by every sort
        const strippedEntries = new Map<PageComment, PageComment>(); // what `score` receives, built once per entry
        const stripEntry = (entry: PageComment): PageComment => {
            let stripped = strippedEntries.get(entry);
            if (!stripped) strippedEntries.set(entry, (stripped = stripRepliesFromPageComment(entry)));
            return stripped;
        };

        const preloadedCount = loaded.filter(({ sort }) => sort.preloaded).length;
        const share = preloadedCount > 0 ? Math.floor(preloadedPageSizeBytes / preloadedCount) : 0;
        const preloaded: (SortedPageSort & { holdsWholeSet: boolean })[] = [];
        const nonPreloaded: SortedPageSort[] = [];
        for (const { sort, comments, replies } of loaded) {
            let chunks: PageIpfs["comments"][];
            try {
                chunks = await this.sortAndChunkComments(comments, sort, {
                    baseTimestamp,
                    parentCid,
                    firstPageSizeBytes: sort.preloaded ? share : NON_PRELOADED_FIRST_PAGE_SIZE,
                    replies,
                    sizeOf: serialized.sizeOf,
                    stripEntry,
                    streamReplies: streamReplies?.(sort)
                });
            } catch (e) {
                fail(sort, e);
                continue;
            }
            if (chunks.length === 0) continue; // every comment filtered out
            if (!sort.preloaded) {
                nonPreloaded.push({ sort, chunks });
                continue;
            }
            const firstChunkSize = pageBytes(chunks[0].map(serialized.sizeOf), chunks.length > 1);
            if (firstChunkSize > share) {
                // Its share of the budget is not enough even for its first chunk: degrade this sort to pageCids
                const rechunked = this._chunkComments({
                    comments: chunks.flat(),
                    firstPageSizeBytes: NON_PRELOADED_FIRST_PAGE_SIZE,
                    sizeOf: serialized.sizeOf,
                    postContinuations: scope === "posts" ? this._community._postsAllPageCids?.[sort.sortName]?.slice(1) ?? [] : undefined
                });
                nonPreloaded.push({ sort, chunks: rechunked });
            } else
                preloaded.push({
                    sort,
                    chunks,
                    holdsWholeSet: chunks.length === 1 && chunks[0].length === comments.length
                });
        }
        if (preloaded.length === 0 && nonPreloaded.length === 0) {
            // Nothing to publish for this scope. With a sort file to blame that is not a verdict on the feed (the sort may
            // throw on every comment), so the cycle aborts and the last published pages stay up (see 1. above).
            if (Object.keys(failedSorts).length > 0)
                throw new PKCError("ERR_ALL_PAGE_SORTS_FAILED_TO_GENERATE", { scope, parentCid, failedSorts });
            return undefined;
        }

        const flatSortNames = sorts.filter((sort) => sort.flat).map((sort) => sort.sortName);
        const everyPreloadedIsSingleChunk = preloaded.length > 0 && preloaded.every(({ chunks }) => chunks.length === 1);
        const skippingOtherSortsIsSound = nonPreloaded.length === 0 || preloaded.every(({ holdsWholeSet }) => holdsWholeSet);
        if (everyPreloadedIsSingleChunk && skippingOtherSortsIsSound) {
            const singlePreloadedPage: SinglePreloadedPageRes = {};
            for (const { sort, chunks } of preloaded) singlePreloadedPage[sort.sortName] = { comments: source.resolve(chunks[0]) };
            return { singlePreloadedPage, failedSorts, flatSortNames };
        }

        // Full generation. Preloaded first, then the others, each in configured order; IPFS adds run in parallel
        // under one byte budget for the pages in flight.
        const budget = new PageBytesBudget(serializedEntryCacheBudgetBytes());
        // every sort settles before a failure leaves: an add still running would pin after the cycle cleaned up
        const results = await allSettledThenThrowFirst([
            ...preloaded.map(({ sort, chunks }) =>
                this._addChunksToIpfs({ chunks, sortName: sort.sortName, serialized, embedFirst: true, source, budget })
            ),
            ...nonPreloaded.map(({ sort, chunks }) =>
                this._addChunksToIpfs({ chunks, sortName: sort.sortName, serialized, embedFirst: false, source, budget })
            )
        ]);
        const generatedPages = this._generationResToPages(results) as (T & { allPageCids: AllPageCids }) | undefined;
        if (!generatedPages) return undefined;
        return { ...generatedPages, failedSorts, flatSortNames };
    }

    private _generationResToPages(
        res: (AddedPageChunksToIpfsRes | undefined)[]
    ): (PostsPagesTypeIpfs & { allPageCids: AllPageCids }) | undefined {
        const filteredGeneratedPages = res.filter(Boolean); // Take out undefined values
        if (filteredGeneratedPages.length === 0) return undefined;
        const mergedObject: AddedPageChunksToIpfsRes = Object.assign({}, ...filteredGeneratedPages);
        const pages: Record<string, PageIpfs> = {};
        const pageCids: Record<string, string> = {};
        const allPageCids: AllPageCids = {};
        for (const [sortName, data] of Object.entries(mergedObject)) {
            if (!data) continue;
            const firstCid = data.cids[0];
            if (firstCid)
                pageCids[sortName] = firstCid; // pageCids never carries a preloaded sort's first page
            else {
                assert(data.firstPage, `preloaded sort ${sortName} has no embedded first page`);
                pages[sortName] = data.firstPage;
            }
            const cids: (string | undefined)[] = data.cids;
            allPageCids[sortName] = cids.filter((c): c is string => typeof c === "string");
        }
        return { pages, ...(Object.keys(pageCids).length > 0 ? { pageCids } : {}), allPageCids };
    }

    private async _pageSortsFor(scope: PageSortScope): Promise<ResolvedPageSort[]> {
        return (await this._community._ensurePageSortsLoaded())[scope];
    }

    // Page entries out of the community database: each batch's nested reply pages resolved from rows. Plain
    // JSON.stringify is canonical here: the row mapper builds every object with sorted keys
    // (createPositionalCommentRowMapper), so this is byte-identical to safe-stable-stringify at native speed.
    private _dbPageEntrySource(): PageEntrySource {
        const db = this._community._dbHandler;
        const resolve = (entries: PageComment[]) => db.resolveRepliesCidRefsForEntries(entries);
        return { resolve, serialize: (entries) => resolve(entries).map((entry) => JSON.stringify(entry)) };
    }

    async generateCommunityPosts({
        preloadedPageSizeBytes
    }: {
        preloadedPageSizeBytes: number;
    }): Promise<PageGenerationResult<PostsPagesTypeIpfs>> {
        const baseTimestamp = timestamp();
        const sorts = await this._pageSortsFor("posts");
        // The shipped scorers only read their input. Never pass a retained row to a plugin, or
        // let one escape through a public page. The wire strings below have the same (cid, updatedAt)
        // lifetime. A generation that can't use this cache just does the regular joined query.
        const reuseRows = sorts.every((sort) => isBuiltInScorer(sort.file.score));
        const cachedPost = (cid: string, updatedAt: number) => {
            const entry = this._postRows.get(cid)?.entry;
            return entry?.commentUpdate.updatedAt === updatedAt ? entry : undefined;
        };
        const loadComments = this._createCommentLoader((exclusions) =>
            this._community._dbHandler.queryPosts(
                { ...exclusions, parentCid: null },
                reuseRows && this._postRows.size ? cachedPost : undefined
            )
        );
        this._postEntryCache ??= new EntryJsonCache(serializedEntryCacheBudgetBytes());
        const source = this._dbPageEntrySource();
        const generated = await this._generatePagesForSorts<PostsPagesTypeIpfs>({
            scope: "posts",
            sorts,
            loadComments,
            streamReplies: () => this._createStreamingRepliesProvider(), // a requireReplies post sort streams each post's subtree
            source: reuseRows ? { ...source, resolve: (entries) => source.resolve(structuredClone(entries)) } : source,
            entryCache: this._postEntryCache,
            preloadedPageSizeBytes,
            baseTimestamp,
            parentCid: null
        });
        const loaded = loadComments.loaded();
        this._postEntryCache.retainOnly(new Set(loaded.map((entry) => entry.commentUpdate.cid)));
        // Bound retained row data independently of the much larger wire strings with inline replies.
        const next: typeof this._postRows = new Map();
        if (reuseRows) {
            let remaining = 32 * MB;
            for (const entry of loaded) {
                const cid = entry.commentUpdate.cid;
                if (next.has(cid)) continue;
                const previous = this._postRows.get(cid);
                const row = previous?.entry === entry ? previous : { entry, bytes: Buffer.byteLength(JSON.stringify(entry)) };
                remaining -= row.bytes;
                if (remaining < 0) break;
                next.set(cid, row);
            }
        }
        this._postRows = next;
        return generated;
    }

    async _bundleLatestCommentUpdateWithQueuedComments(queuedComment: CommentsTableRow): Promise<ModQueueCommentInPage> {
        const communityAuthor = this._community._dbHandler.queryCommunityAuthor(queuedComment.authorSignerAddress);
        // Spread the challenge-supplied commentUpdate fields (e.g. `reason`) persisted at storage time
        // so the mod-queue page matches the live challengeverification sent to the publisher. Base
        // fields are spread last so they win. signCommentUpdateForChallengeVerification derives
        // signedPropertyNames from the actual keys, so extras like `reason` are signed automatically.
        const commentUpdateOfVerificationNoSignature = <Omit<ModQueueCommentInPage["commentUpdate"], "signature">>cleanUpBeforePublishing({
            ...(queuedComment.challengeCommentUpdate ?? {}),
            author: { community: communityAuthor },
            cid: queuedComment.cid,
            protocolVersion: env.PROTOCOL_VERSION,
            pendingApproval: true
        });
        const commentUpdate = <ModQueueCommentInPage["commentUpdate"]>{
            ...commentUpdateOfVerificationNoSignature,
            signature: await signCommentUpdateForChallengeVerification({
                update: commentUpdateOfVerificationNoSignature,
                signer: this._community.signer,
                log: this._log
            })
        };
        const commentIpfs = deriveCommentIpfsFromCommentTableRow(queuedComment);
        return { comment: commentIpfs, commentUpdate };
    }

    async generateModQueuePages(): Promise<(CommunityIpfsType["modQueue"] & { combinedHashOfCids: string }) | undefined> {
        const firstPageSizeBytes = 1024 * 1024;
        const commentsPendingApproval = this._community._dbHandler.queryCommentsPendingApproval();
        if (commentsPendingApproval.length === 0) return undefined;

        const queuedComments: ModQueueCommentInPage[] = await Promise.all(
            commentsPendingApproval.map((comment) => this._bundleLatestCommentUpdateWithQueuedComments(comment))
        );

        const combinedHashOfCids = sha256(queuedComments.map((comment) => comment.commentUpdate.cid).join(""));

        const chunkedQueuedComments = this._chunkComments({ comments: queuedComments, firstPageSizeBytes });

        const pages = await this.addQueuedCommentChunksToIpfs(chunkedQueuedComments, "pendingApproval");

        return { pageCids: { pendingApproval: pages.cids[0] }, combinedHashOfCids };
    }

    // Reply pages of one comment. Flat sorts (flattened descendant subtree) are generated for post replies only:
    // depth-1+ comments have never had them and one settings.pages.replies list applies at every depth.
    private async _generateRepliesPages(
        comment: Pick<CommentsTableRow, "cid"> & Partial<Pick<CommentsTableRow, "postCid">>,
        preloadedPageSizeBytes: number,
        includeFlatSorts: boolean
    ): Promise<PageGenerationResult<RepliesPagesTypeIpfs>> {
        const baseTimestamp = timestamp();
        const sorts = (await this._pageSortsFor("replies")).filter((sort) => includeFlatSorts || !sort.flat);
        const loadComments = this._createCommentLoader((exclusions, flat) => {
            const pageOptions = { ...exclusions, parentCid: comment.cid, baseTimestamp };
            return flat
                ? this._community._dbHandler.queryFlattenedPageReplies({ ...pageOptions, commentUpdateFieldsToExclude: ["replies"] })
                : this._community._dbHandler.queryPageCommentsWithResolvedReplies(pageOptions); // recursive query following CID-ref lists in DB replies to build nested trees
        });
        // Every reply under the comment's post, for a requireReplies reply sort; each reply's own subtree is sliced from it
        const loadReplies = this._createRepliesLoader(() => {
            const postCid = comment.postCid ?? this._community._dbHandler.queryComment(comment.cid)?.postCid ?? comment.cid;
            return this._community._dbHandler.queryAllRepliesForPageSort({ postCid });
        });
        return this._generatePagesForSorts<RepliesPagesTypeIpfs>({
            scope: "replies",
            sorts,
            loadComments,
            loadReplies,
            source: this._dbPageEntrySource(),
            entryCache: new EntryJsonCache(serializedEntryCacheBudgetBytes()), // one comment's replies, dropped with the generation
            preloadedPageSizeBytes,
            baseTimestamp,
            parentCid: comment.cid
        });
    }

    async generatePostPages(
        comment: Pick<CommentsTableRow, "cid">,
        preloadedPageSizeBytes: number
    ): Promise<PageGenerationResult<RepliesPagesTypeIpfs>> {
        return this._generateRepliesPages(comment, preloadedPageSizeBytes, true);
    }

    async generateReplyPages(
        comment: Pick<CommentsTableRow, "cid" | "depth">,
        preloadedPageSizeBytes: number
    ): Promise<PageGenerationResult<RepliesPagesTypeIpfs>> {
        return this._generateRepliesPages(comment, preloadedPageSizeBytes, false);
    }

    toJSON() {
        return undefined;
    }
}
