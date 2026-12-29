import pLimit from "p-limit";
import type { Logger } from "@pkcprotocol/pkc-logger";
import retry from "retry";
import { genToArray, removeMfsFilesSafely, statMfsPathSafely } from "../../../../util.js";
import type { CommentUpdatesRow, DbRepliesSortEntry } from "../../../../publications/comment/types.js";
import type { PurgedCommentTableRows } from "../db-handler-types.js";
import type { LocalCommunity } from "../local-community.js";
import { calculateLocalMfsPathForCommentUpdate } from "./comment-updates.js";
import { noteUnconfirmedRemovalsFromBuckets, rememberPostUpdatesBucketsOfPaths, statBucketsOfPaths } from "./post-updates-bucket.js";

// pin.ls probe with the same retry policy as statMfsPathSafely (3 retries, 1s/2s/4s backoff). It
// does not distinguish transient errors (`fetch failed`, ECONNRESET, ETIMEDOUT...) from deterministic
// ones (ECONNREFUSED, 401...): those cost ~7s on the community start path before rethrowing, which
// matches every other Kubo RPC helper in util.ts. "is not pinned" is the expected "needs a repin"
// signal and is never retried.
async function _pinLsWithRetries({
    kuboRpcClient,
    cid,
    log,
    inputNumOfRetries
}: {
    kuboRpcClient: ReturnType<LocalCommunity["_clientsManager"]["getDefaultKuboRpcClient"]>;
    cid: string;
    log: Logger;
    inputNumOfRetries?: number;
}): Promise<void> {
    const numOfRetries = inputNumOfRetries ?? 3;
    return new Promise<void>((resolve, reject) => {
        const operation = retry.operation({ retries: numOfRetries, factor: 2, minTimeout: 1000 });
        operation.attempt(async (currentAttempt) => {
            try {
                await genToArray(kuboRpcClient._client.pin.ls({ paths: cid }));
                resolve();
            } catch (error) {
                if ((error as Error).message?.includes("is not pinned")) {
                    reject(error);
                    return;
                }
                log.error(`Failed attempt ${currentAttempt}/${numOfRetries + 1} to check whether ${cid} is pinned:`, error);
                if (operation.retry(error as Error)) return;
                reject(operation.mainError() || error);
            }
        });
    });
}

// How many comment rows a repin walk reads at a time. The pins run 50 at a time whatever this is; the batch
// only has to keep that limiter fed, and it is what bounds the walk's memory. The whole board used to be read
// before the first pin ran, with one promise per comment built up front, which on a 3.1M-comment board was
// 2.7 GB of rows and an OOM before the publish loop started (issue #359).
const REPIN_COMMENTS_BATCH_SIZE = 1000;

export async function repinCommentsIPFSIfNeeded(community: LocalCommunity) {
    const log = community._log;
    const latestCommentCid = community._dbHandler.queryLatestCommentCid(); // latest comment ordered by id
    if (!latestCommentCid) return;
    const kuboRpcOrHelia = community._clientsManager.getDefaultKuboRpcClient();
    try {
        // Retries on transient Kubo connection errors so a daemon blip doesn't fail community.start(),
        // same as the files.stat probe in repinCommentUpdateIfNeeded.
        await _pinLsWithRetries({ kuboRpcClient: kuboRpcOrHelia, cid: latestCommentCid.cid, log });
        return; // the comment is already pinned, we assume the rest of the comments are so too
    } catch (e) {
        if (!(<Error>e).message.includes("is not pinned")) throw e;
    }

    log(
        "_repinCommentsIPFSIfNeeded: The latest comment is not pinned in the ipfs node, pkc-js will repin all existing comment ipfs for community",
        community.address
    );

    // Ascending rowid, a batch at a time, each one pinned and dropped before the next is read (we assume all
    // comments are unpinned if the latest comment is not pinned). The order matters as much as the batching:
    // the latest comment is the last row of the last batch, and the pin.ls probe above takes it as standing
    // for the whole board, so a walk that fails partway must leave it unpinned or the next start would read
    // the board as pinned and never retry. A failure here rejects before the batch holding it is even read.
    const addLog = community._log;
    const limit = pLimit(50);
    let commentsWalked = 0;
    let commentsPinned = 0;
    for (const commentRowsBatch of community._dbHandler.iterateAllCommentsOrderedByIdAsc(REPIN_COMMENTS_BATCH_SIZE)) {
        await Promise.all(
            commentRowsBatch.map((unpinnedCommentRow) =>
                limit(async () => {
                    if (unpinnedCommentRow.pendingApproval) return; // we don't pin comments waiting to get approved
                    await community._addCommentRowToIPFS(unpinnedCommentRow, addLog);
                    commentsPinned++;
                })
            )
        );
        commentsWalked += commentRowsBatch.length;
    }

    community._dbHandler.forceUpdateOnAllComments(); // force pkc-js to republish all comment updates

    log(`${commentsPinned} of ${commentsWalked} comments' IPFS have been repinned`);
}

// How long a superseded cid stays pinned after it is queued for unpin (issue #305). A client that
// resolved the previous CommunityUpdate/CommentUpdate can still be walking its page cids when the
// next generation supersedes them; the pin is the only thing standing between those blocks and a
// repo.gc, and in CI a GC landed 129ms after the unpin, deleting a replies page mid-fetch
// (ERR_FETCH_CID_P2P_TIMEOUT). Thirty minutes comfortably outlasts a paging session (page fetches
// time out at 30s per cid) while bounding the extra pin debt to one generation's worth of churn.
export const UNPIN_GRACE_PERIOD_MS = 30 * 60 * 1000;

// Communities with a purge whose unpin flush has not completed yet, mapped to when the purge
// landed. A purge can land mid-sync, after that cycle's unpinStaleCids already ran and before its
// block.rm drains _blocksToRm, so "is _blocksToRm non-empty right now" alone can miss the flush;
// this survives until a flush pass drains the unpin queue in a cycle whose record was generated
// AFTER the purge landed. The timestamp matters (issue #336): a purge landing while a publish
// cycle is in flight can reference the record that cycle is publishing, whose cid only enters
// the unpin queue when the NEXT cycle supersedes it — so a flush in the in-flight cycle must not
// disarm the flag, or that record sits pinned under the issue #305 grace with nothing left to
// flush it.
const communitiesWithPendingPurgeFlush = new WeakMap<LocalCommunity, number>();

export async function unpinStaleCids(
    community: LocalCommunity,
    // cycleStartedAtMs: when the calling publish cycle snapshotted the DB for the record it
    // published. Used to decide whether a completed purge flush may disarm the pending-purge
    // flag: only a cycle whose record was generated after the purge landed can have every
    // pre-purge cid in its queue (issue #336). Callers outside the publish cycle leave it unset,
    // which conservatively keeps the flag armed for the next publish cycle.
    // neverNamedOnly: only the pins a cycle left behind without ever naming them (see unpinPinsLeftUnreferenced).
    // includeCidsAwaitingPublish: also the cids that wait for the next publish, which the record readers have still
    // names. Only for delete(), which takes the whole community away; stop() leaves them queued for its next start.
    options: { bypassGracePeriod?: boolean; cycleStartedAtMs?: number; neverNamedOnly?: boolean; includeCidsAwaitingPublish?: boolean } = {}
) {
    const log = community._log;
    const dbHandler = community._dbHandler;
    const includeAwaitingPublish = Boolean(options.includeCidsAwaitingPublish);
    const queuedBefore = dbHandler.countCidsQueuedForUnpin({ includeAwaitingPublish });
    if (queuedBefore === 0) return;

    // _blocksToRm is fed only by the purge flows, so a non-empty queue means a purge is pending,
    // and that flushes the grace period for the ENTIRE unpin queue, not just the purged cids
    // themselves: every record generated before the purge still references the purged content (a
    // superseded community update embeds the whole comment tree, superseded page cids list the
    // purged comment), and the purge guarantee that the community node stops pinning that content
    // outranks the reader grace of issue #305. The purged cids also could not wait anyway: their
    // blocks get force-removed right after this function in updateCommunityIpnsIfNeeded, and kubo
    // refuses to rm a pinned block.
    const purgeFlushArmedAtMs = communitiesWithPendingPurgeFlush.get(community);
    const flushGraceForPendingPurge = !options.neverNamedOnly && (purgeFlushArmedAtMs !== undefined || community._blocksToRm.length > 0);
    // Each queued cid carries the time its grace period ends, stored with it, so the wait survives a restart
    // Not the pages of a private mod queue that a query is adding to Kubo at this moment (issue #717): they are leased
    // before they are pinned, so unpinning one now does nothing, and dropping its lease leaves it pinned for good once
    // the add lands. They stay queued, which also keeps a pending purge flush armed for the next pass
    const cidsToUnpinNow = dbHandler
        .queryCidsQueuedForUnpin(
            options.neverNamedOnly ? 0 : options.bypassGracePeriod || flushGraceForPendingPurge ? undefined : Date.now(),
            { includeAwaitingPublish }
        )
        .filter((cid) => !community._privateModQueue?.isBeingAdded(cid));
    if (cidsToUnpinNow.length === 0) {
        log.trace(
            `unpinStaleCids: All ${queuedBefore} stale cids of community (${community.address}) are within their unpin grace period, keeping them pinned for now`
        );
        return;
    }

    // Create a concurrency limiter with a limit of 50
    const limit = pLimit(50);

    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
    const unpinned: string[] = [];
    // Process all unpinning in parallel with concurrency limit
    await Promise.all(
        cidsToUnpinNow.map((cid) =>
            limit(async () => {
                try {
                    await kuboRpc._client.pin.rm(cid, { recursive: true });
                    unpinned.push(cid);
                } catch (e) {
                    const error = <Error>e;
                    if (error.message.startsWith("not pinned")) unpinned.push(cid);
                    else log.trace("unpinStaleCids: Failed to unpin cid", cid, "on community", community.address, "due to error", error);
                }
            })
        )
    );
    dbHandler.removeUnpinnedCidsFromQueue(unpinned);

    // In flush mode every queued cid was eligible, so an empty queue means the flush completed; a
    // non-empty one means some pin.rm failed and the flag must survive for the next pass. A
    // completed flush disarms the flag only when this cycle's record was generated after the
    // purge landed: a purge landing mid-cycle can reference the record the in-flight cycle
    // published, which enters the queue only when the next cycle supersedes it, so that next
    // cycle must still flush (issue #336).
    if (flushGraceForPendingPurge && dbHandler.countCidsQueuedForUnpin() === 0) {
        const cycleObservedPurge =
            purgeFlushArmedAtMs === undefined || (options.cycleStartedAtMs !== undefined && options.cycleStartedAtMs > purgeFlushArmedAtMs);
        if (cycleObservedPurge) communitiesWithPendingPurgeFlush.delete(community);
    }

    log.trace(`unpinStaleCids: unpinned ${unpinned.length} stale cids from ipfs node for community (${community.address})`);
}

// For delete() when the community's database cannot be written: the queue lives there, and the cids of the last record
// are known without it. Returns the cids still pinned after it.
export async function unpinCidsWithoutTheQueue(community: LocalCommunity, cids: string[]): Promise<string[]> {
    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
    const limit = pLimit(50);
    const stillPinned: string[] = [];
    await Promise.all(
        [...new Set(cids)].map((cid) =>
            limit(async () => {
                try {
                    await kuboRpc._client.pin.rm(cid, { recursive: true });
                } catch (e) {
                    if (!(<Error>e).message.startsWith("not pinned")) stillPinned.push(cid);
                }
            })
        )
    );
    return stillPinned;
}

// The pins a cycle made and never got to name in a stored row or record, because it failed or the process died
// (issue #671). Called before a cycle generates anything, and they are unpinned here, not in the publish step: a
// community whose cycles keep failing never reaches that step, which is how one repo collected 1.46 million such pins.
export async function unpinPinsLeftUnreferenced(community: LocalCommunity): Promise<void> {
    const left = community._dbHandler.queuePinsLeftUnreferenced();
    if (left > 0)
        community._log(
            `unpinPinsLeftUnreferenced: ${left} pins of community (${community.address}) were never named by a stored row or record, unpinning them`
        );
    // Every cycle, also when this one found nothing new: a pin whose removal failed in an earlier cycle is still due,
    // and no other pass would try it again before the community publishes.
    // Only those pins. A superseded cid was published, and until this community publishes again the record readers
    // have may be the one that names it: those, and the flush of a pending purge, wait for the pass that follows a
    // successful publish, as they did before this pass existed.
    await unpinStaleCids(community, { neverNamedOnly: true });
}

export async function rmUnneededMfsPaths(community: LocalCommunity, opts?: { numOfRetries?: number }): Promise<string[]> {
    const log = community._log;

    if (community._mfsPathsToRemove.size > 0) {
        const toDeleteMfsPaths = Array.from(community._mfsPathsToRemove.values());
        const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
        for (const watcher of community._mfsPathRemovalWatchers) for (const path of toDeleteMfsPaths) watcher.add(path);
        const bucketsBefore = await statBucketsOfPaths({ community, mfsPaths: toDeleteMfsPaths });
        try {
            await removeMfsFilesSafely({
                kuboRpcClient: kuboRpc,
                paths: toDeleteMfsPaths,
                log,
                inputNumOfRetries: opts?.numOfRetries
            });
            toDeleteMfsPaths.forEach((path) => community._mfsPathsToRemove.delete(path));
            await rememberPostUpdatesBucketsOfPaths({ community, mfsPaths: toDeleteMfsPaths, before: bucketsBefore });
            return toDeleteMfsPaths;
        } catch (e) {
            const error = <Error>e;
            if (error.message.includes("file does not exist")) {
                // An absent path is already removed, so dequeue it like a successful rm. Left queued, the
                // publish cycle's per-pass drain would retry it forever (issue #420)
                toDeleteMfsPaths.forEach((path) => community._mfsPathsToRemove.delete(path));
                await rememberPostUpdatesBucketsOfPaths({ community, mfsPaths: toDeleteMfsPaths, before: bucketsBefore });
                return toDeleteMfsPaths;
            } else {
                log.error("_rmUnneededMfsPaths: Failed to remove paths from MFS", toDeleteMfsPaths, e);
                // The daemon may have applied what the client reports as failed
                noteUnconfirmedRemovalsFromBuckets({ community, mfsPaths: toDeleteMfsPaths });
                throw error;
            }
        }
    } else return [];
}

export async function repinCommentUpdateIfNeeded(community: LocalCommunity) {
    const log = community._log;

    // iterating on all comment updates is not efficient, we should figure out a better way
    // Most of the time we run this function, the comment updates are already written to ipfs rpeo
    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
    try {
        // Retries on transient Kubo connection errors so a daemon blip doesn't fail community.start().
        await statMfsPathSafely({ kuboRpcClient: kuboRpc, path: `/${community.address}`, statOptions: { hash: true }, log });
        return; // if the directory of this community exists, we assume all the comment updates are there
    } catch (e) {
        if (!(<Error>e).message.includes("file does not exist")) throw e;
    }

    // community has no comment updates, we can return
    if (!community.lastCommentCid) return;

    log(`_repinCommentUpdateIfNeeded: CommentUpdate directory`, community.address, "will republish all comment updates");

    community._dbHandler.forceUpdateOnAllComments(); // pkc-js will recalculate and publish all comment updates
}

// Floor between two GC runs on one daemon, and the whole of the GC policy: once an hour we sweep,
// unconditionally.
//
// repo.gc over the RPC is not conditional. Kubo consults Datastore.StorageGCWatermark only from the
// daemon's own `--enable-gc` loop; /api/v0/repo/gc always runs a full sweep. pkc-js never spawns the
// daemon (the operator hands us a kubo RPC URL that may not even be local), so we cannot delegate to
// that loop and the schedule has to live here.
//
// The floor is what makes it a schedule. This runs at the end of every community sync on a default
// 20s publishInterval, and the in-flight promise below only merges callers that actually overlap —
// the moment a run settles the next sync tick is free to start another. Without the floor a node
// hosting dozens of communities GCs back to back forever, and since kubo 0.43.0 GC and in-flight MFS
// writes hold each other off, so that steady state would stall every postUpdates write on the node.
const MIN_MS_BETWEEN_GC = 60 * 60 * 1000;

// How long kubo may take over one sweep, the wait for its GC lock included. A GC waits for every upload in progress on
// the node to end, and an upload whose client stopped sending holds it up for as long as that client stays connected.
// kubo gets this as the request's `timeout` and ends the sweep itself, and the next interval tries again. Every
// community on the node awaits the sweep in its publish cycle, and without this the only bound was the hour every
// request of the client has (issue #748). It is far above the sweeps measured in production (issue #666), since it
// also cuts short a sweep that is still deleting.
export const REPO_GC_TIMEOUT_MS = 5 * 60 * 1000;

// repo.gc and repo.stat are whole-daemon operations, but cleanUpIpfsRepoIfDue runs once per community
// sync — a node hosting dozens of communities calls it dozens of times per interval against a single
// shared daemon. The state is therefore keyed by Kubo RPC URL, not by community: the timestamp so the
// interval floor is per-daemon, and the in-flight promise so concurrent callers join one GC run
// instead of each starting their own.
//
// The timestamp is when the current interval started: the last sweep, or the first time this data
// path met the daemon. It lives in the PKC's storage (<dataPath>/storage.db), so the schedule belongs
// to the data path and not to the process. Kept in memory only, every new process swept in its first
// sync: a daemon restarted more often than hourly swept on every start, and each test file (its own
// process) swept the shared test daemon two seconds in, about 180 sweeps per suite run, one of which
// deleted another test's block every time the two files happened to start together. The first meeting
// starts an interval instead of sweeping, which also keeps a PKC without a data path (storage in
// memory) from sweeping on every start. The in-memory copy only saves the storage read while it is
// fresh.
const intervalStartedAtByKuboUrl = new Map<string, number>();
const inFlightGcByKuboUrl = new Map<string, Promise<void>>();

const gcIntervalStorageKey = (kuboUrl: string) => `repoGcIntervalStartedAt:${kuboUrl}`;

// Exported for tests: module state outlives a single community, so a suite that asserts on the
// interval floor has to be able to clear it between cases. Clears what a new process would start
// without, not what is stored.
export function _resetRepoGcSchedulingState() {
    intervalStartedAtByKuboUrl.clear();
    inFlightGcByKuboUrl.clear();
}

// The schedule must not take the publish loop down with it: a storage failure costs the sharing
// between processes, and this process goes on with what it has in memory.
async function _readStoredGcIntervalStart({
    community,
    kuboUrl,
    log
}: {
    community: LocalCommunity;
    kuboUrl: string;
    log: Logger;
}): Promise<number | undefined> {
    try {
        const stored: unknown = await community._pkc._storage.getItem(gcIntervalStorageKey(kuboUrl));
        return typeof stored === "number" ? stored : undefined;
    } catch (e) {
        log.error("_readStoredGcIntervalStart: Failed to read when the GC interval of the kubo node", kuboUrl, "started", e);
        return undefined;
    }
}

async function _startGcInterval({ community, kuboUrl, log }: { community: LocalCommunity; kuboUrl: string; log: Logger }): Promise<void> {
    const now = Date.now();
    intervalStartedAtByKuboUrl.set(kuboUrl, now);
    try {
        await community._pkc._storage.setItem(gcIntervalStorageKey(kuboUrl), now);
    } catch (e) {
        log.error("_startGcInterval: Failed to store when the GC interval of the kubo node", kuboUrl, "started", e);
    }
}

// Whether a sweep is due. Starts the interval when there is none (or when it starts in the future, a
// clock that was set back), which is not due.
async function _isRepoGcDue({ community, kuboUrl, log }: { community: LocalCommunity; kuboUrl: string; log: Logger }): Promise<boolean> {
    const isRunning = (startedAt: number | undefined): startedAt is number =>
        typeof startedAt === "number" && startedAt <= Date.now() && Date.now() - startedAt < MIN_MS_BETWEEN_GC;

    const inMemory = intervalStartedAtByKuboUrl.get(kuboUrl);
    if (isRunning(inMemory)) return false;

    // another process on this data path may have swept since
    const stored = await _readStoredGcIntervalStart({ community, kuboUrl, log });
    const startedAt = typeof stored === "number" && typeof inMemory === "number" ? Math.max(stored, inMemory) : stored ?? inMemory;
    if (isRunning(startedAt)) {
        intervalStartedAtByKuboUrl.set(kuboUrl, startedAt);
        return false;
    }
    if (typeof startedAt === "number" && startedAt <= Date.now()) return true;

    await _startGcInterval({ community, kuboUrl, log });
    return false;
}

export async function cleanUpIpfsRepoIfDue(community: LocalCommunity, force = false): Promise<void> {
    const log = community._log;
    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
    const kuboUrl = String(kuboRpc.url);

    const inFlight = inFlightGcByKuboUrl.get(kuboUrl);
    if (inFlight) return inFlight; // another community's sync is already GCing this daemon

    // No await between the get() above and the set() below, so no second caller can interleave here.
    const gcRun = _runRepoGcIfDue({ community, kuboUrl, force, log }).finally(() => inFlightGcByKuboUrl.delete(kuboUrl));
    inFlightGcByKuboUrl.set(kuboUrl, gcRun);
    return gcRun;
}

type KuboRpcClient = ReturnType<LocalCommunity["_clientsManager"]["getDefaultKuboRpcClient"]>;

// size-only: a default repo/stat also counts every object, which walks the whole flatfs blockstore —
// on the repos this feature exists for that is millions of files. Nothing branches on the result, it
// only feeds the log line, so a failing daemon costs us the number and not the GC.
async function _readRepoSizeSafely({
    kuboRpc,
    kuboUrl,
    log
}: {
    kuboRpc: KuboRpcClient;
    kuboUrl: string;
    log: Logger;
}): Promise<bigint | undefined> {
    try {
        return (await kuboRpc._client.repo.stat({ searchParams: new URLSearchParams({ "size-only": "true" }) })).repoSize;
    } catch (e) {
        log.trace("_cleanUpIpfsRepoIfDue: Failed to read repo size from the kubo node", kuboUrl, e);
        return undefined;
    }
}

// Bytes arrive as bigint. Repo sizes are nowhere near Number.MAX_SAFE_INTEGER (9PB), so converting
// once for the human-readable scaling is exact in every case we can actually hit.
function _formatBytes(bytes: bigint): string {
    const asNumber = Number(bytes);
    const units = ["B", "KB", "MB", "GB", "TB"];
    const magnitude = Math.abs(asNumber);
    const unitIndex = magnitude < 1 ? 0 : Math.min(Math.floor(Math.log(magnitude) / Math.log(1024)), units.length - 1);
    const scaled = asNumber / 1024 ** unitIndex;
    return unitIndex === 0 ? `${asNumber}B` : `${scaled.toFixed(2)}${units[unitIndex]}`;
}

// Exported for tests. The repo can legitimately end a sweep BIGGER than it started: GC and the
// community syncs writing new blocks run against the same daemon, and nothing pauses publishing for
// the duration. Report that case as what it is instead of logging a negative reclaim.
export function _describeReclaimedSpace({ before, after }: { before: bigint | undefined; after: bigint | undefined }): string {
    if (typeof before !== "bigint" || typeof after !== "bigint") return "reclaimed an unknown amount, repo.stat was unavailable";

    const sizes = `(${_formatBytes(before)} -> ${_formatBytes(after)})`;
    if (after > before) return `reclaimed no space, the repo grew ${_formatBytes(after - before)} during the sweep ${sizes}`;
    return `reclaimed ${_formatBytes(before - after)} ${sizes}`;
}

async function _runRepoGcIfDue({
    community,
    kuboUrl,
    force,
    log
}: {
    community: LocalCommunity;
    kuboUrl: string;
    force: boolean;
    log: Logger;
}): Promise<void> {
    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();

    if (!force && !(await _isRepoGcDue({ community, kuboUrl, log }))) return;

    // Read purely for the before/after line at the end, so a failure here must not skip the sweep.
    const repoSizeBefore = await _readRepoSizeSafely({ kuboRpc, kuboUrl, log });

    let gcCids = 0;
    try {
        for await (const res of kuboRpc._client.repo.gc({ quiet: true, timeout: REPO_GC_TIMEOUT_MS })) {
            if (res.cid) gcCids++;
            else log.error("_cleanUpIpfsRepoIfDue: Failed to GC ipfs repo due to error", res.err);
        }
    } catch (e) {
        log.error("_cleanUpIpfsRepoIfDue: Failed to GC ipfs repo due to error", e);
        return;
    } finally {
        // Stamped on failure too: a daemon that can't GC is a daemon we should back off from, not
        // one to retry against every 20s sync for the rest of its life.
        await _startGcInterval({ community, kuboUrl, log });
    }

    // How much a GC actually reclaims is the open question on pkc-js#225: the affected node had
    // >11k recursive pins, and GC never touches pinned data. Log it rather than assume.
    const repoSizeAfter = await _readRepoSizeSafely({ kuboRpc, kuboUrl, log });

    log(
        "_cleanUpIpfsRepoIfDue: GC cleaned",
        gcCids,
        "cids out of the IPFS node",
        kuboUrl,
        "and",
        _describeReclaimedSpace({ before: repoSizeBefore, after: repoSizeAfter })
    );
}

// What a purged comment leaves in kubo, queued to be let go of: the pin on its CommentIpfs, its CommentUpdate file
// under postUpdates, and the pins on its reply pages. Nothing is removed from the blockstore here, so the blocks stay
// until the node's next garbage collection. Enough when the content only has to stop being published, as in the v50
// migration (issue #636). A purge that has to make the content disappear at once goes through
// addAllCidsUnderPurgedCommentToBeRemoved.
export function queueCleanupOfCommentPurgedWithoutRemovingItsBlocks(
    community: LocalCommunity,
    purged: { cid: string } & Pick<CommentUpdatesRow, "postUpdatesBucket" | "replies">
): void {
    community._dbHandler.queueCidsForUnpin([purged.cid, ...replyPageCidsOf(purged.replies)]);
    if (typeof purged.postUpdatesBucket === "number")
        community._mfsPathsToRemove.add(calculateLocalMfsPathForCommentUpdate(community, purged, purged.postUpdatesBucket));
}

// Makes the next unpinStaleCids pass unpin its whole queue at once, without the grace period of issue #305. For a
// purge: the node must stop pinning purged content, and every record generated before it still references it.
export function flushUnpinGracePeriodOnNextUnpin(community: LocalCommunity): void {
    communitiesWithPendingPurgeFlush.set(community, Date.now());
}

function replyPageCidsOf(replies: CommentUpdatesRow["replies"] | undefined): string[] {
    if (!replies) return [];
    // replies is DbRepliesFormat — flat per-sort with allPageCids
    const dbReplies = replies as Record<string, DbRepliesSortEntry>;
    return Object.values(dbReplies).flatMap((sortEntry) => (Array.isArray(sortEntry?.allPageCids) ? sortEntry.allPageCids : []));
}

export function addAllCidsUnderPurgedCommentToBeRemoved(
    community: LocalCommunity,
    purgedCommentAndCommentUpdate: PurgedCommentTableRows
): void {
    // Every purge flow that removes blocks funnels through here, and the flag makes the next unpinStaleCids pass flush
    // the grace period for the whole queue even when the purge lands mid-sync (see unpinStaleCids).
    // The timestamp lets the flush tell whether the cycle it ran in generated its record before or
    // after this purge landed (issue #336).
    flushUnpinGracePeriodOnNextUnpin(community);
    const { commentTableRow, commentUpdateTableRow } = purgedCommentAndCommentUpdate;
    queueCleanupOfCommentPurgedWithoutRemovingItsBlocks(community, {
        cid: commentTableRow.cid,
        postUpdatesBucket: commentUpdateTableRow?.postUpdatesBucket,
        replies: commentUpdateTableRow?.replies
    });
    // Removed from the blockstore right away, not at the next garbage collection. Kubo checks each block against
    // every pin first, about two seconds a block on a node with 65,000 pins, so this is for purges of a few comments
    community._blocksToRm.push(commentTableRow.cid);
    community._blocksToRm.push(...replyPageCidsOf(commentUpdateTableRow?.replies));
}

export async function purgeDisapprovedCommentsOlderThan(community: LocalCommunity) {
    if (typeof community.settings?.purgeDisapprovedCommentsOlderThan !== "number") return;

    const log = community._log;
    const purgedComments = community._dbHandler.purgeDisapprovedCommentsOlderThan(community.settings.purgeDisapprovedCommentsOlderThan);

    if (!purgedComments || purgedComments.length === 0) return;

    log(
        "_purgeDisapprovedCommentsOlderThan: Purged disapproved comments",
        purgedComments,
        "because retention time has passed and it's time to purge them from DB and pages"
    );

    // need to clear out any commentUpdate.postUpdatesBucket
    // need to clear out any comment.cid
    // need to clear out any commentUpdate.replies

    for (const purgedComment of purgedComments)
        for (const purgedCommentAndCommentUpdate of purgedComment.purgedTableRows)
            addAllCidsUnderPurgedCommentToBeRemoved(community, purgedCommentAndCommentUpdate);

    if (community._mfsPathsToRemove.size > 0) await rmUnneededMfsPaths(community);
    if (community.updateCid) {
        community._blocksToRm.push(community.updateCid); // we need to remove current updateCid which references purged comments
        community._dbHandler.queueCidsForUnpin([community.updateCid]);
    }
}
