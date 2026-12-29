// Unit tests for src/runtime/node/community/local-community/cleanup.ts.
// Most cleanup helpers are IO-heavy (kubo pin.ls/pin.rm/files.* + GC), so this
// file focuses on a few testable seams:
//   - addAllCidsUnderPurgedCommentToBeRemoved (pure-ish state mutation)
//   - early-return / no-op behaviour for purgeDisapprovedCommentsOlderThan
//   - export shape for the remaining functions
// Full coverage lives in the integration suite (test/node/community/garbage.collection.community.test.ts etc.).

import { createFakeUnpinQueue } from "../../../helpers/fake-unpin-queue.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import {
    REPO_GC_TIMEOUT_MS,
    _describeReclaimedSpace,
    _resetRepoGcSchedulingState,
    addAllCidsUnderPurgedCommentToBeRemoved,
    cleanUpIpfsRepoIfDue,
    purgeDisapprovedCommentsOlderThan,
    repinCommentUpdateIfNeeded,
    repinCommentsIPFSIfNeeded,
    rmUnneededMfsPaths,
    unpinPinsLeftUnreferenced,
    unpinStaleCids
} from "../../../../dist/node/runtime/node/community/local-community/cleanup.js";
import Storage from "../../../../dist/node/runtime/node/storage.js";
import fs from "node:fs";
import path from "node:path";
import type { PKC } from "../../../../dist/node/pkc/pkc.js";
import type { StorageInterface } from "../../../../dist/node/types.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { PurgedCommentTableRows } from "../../../../dist/node/runtime/node/community/db-handler-types.js";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:cleanup" });

describe("cleanup: export shape", () => {
    it("exports all the expected helpers", () => {
        // Smoke check: every cleanup helper is a function. Heavy coverage is integration.
        expect(typeof addAllCidsUnderPurgedCommentToBeRemoved).to.equal("function");
        expect(typeof cleanUpIpfsRepoIfDue).to.equal("function");
        expect(typeof purgeDisapprovedCommentsOlderThan).to.equal("function");
        expect(typeof repinCommentUpdateIfNeeded).to.equal("function");
        expect(typeof repinCommentsIPFSIfNeeded).to.equal("function");
        expect(typeof rmUnneededMfsPaths).to.equal("function");
        expect(typeof unpinStaleCids).to.equal("function");
    });
});

describe("cleanup: addAllCidsUnderPurgedCommentToBeRemoved", () => {
    it("queues the comment cid for unpin and adds it to _blocksToRm", async () => {
        const unpinQueue = createFakeUnpinQueue();
        const blocksToRm: string[] = [];
        const mfsPathsToRemove = new Set<string>();
        const community = {
            _log: testLog,
            address: "community.bso",
            _dbHandler: unpinQueue,
            _blocksToRm: blocksToRm,
            _mfsPathsToRemove: mfsPathsToRemove,
            _mfsPathRemovalWatchers: new Set<Set<string>>()
        } as unknown as LocalCommunity;

        const purged = {
            commentTableRow: { cid: "QmPurged" }
        } as unknown as PurgedCommentTableRows;

        await addAllCidsUnderPurgedCommentToBeRemoved(community, purged);

        expect(unpinQueue.unpinAfterByCid.has("QmPurged")).to.equal(true);
        expect(blocksToRm).to.deep.equal(["QmPurged"]);
        expect(mfsPathsToRemove.size).to.equal(0);
    });

    it("adds the post-update MFS path when commentUpdate has a postUpdatesBucket", async () => {
        const unpinQueue = createFakeUnpinQueue();
        const blocksToRm: string[] = [];
        const mfsPathsToRemove = new Set<string>();
        const community = {
            _log: testLog,
            address: "community.bso",
            _dbHandler: unpinQueue,
            _blocksToRm: blocksToRm,
            _mfsPathsToRemove: mfsPathsToRemove,
            _mfsPathRemovalWatchers: new Set<Set<string>>()
        } as unknown as LocalCommunity;

        const purged = {
            commentTableRow: { cid: "QmPurged" },
            commentUpdateTableRow: { postUpdatesBucket: 86400 }
        } as unknown as PurgedCommentTableRows;

        await addAllCidsUnderPurgedCommentToBeRemoved(community, purged);

        // calculateLocalMfsPathForCommentUpdate(community, comment, bucket) builds
        // `/<address>/postUpdates/<bucket>/<comment.cid>/update`
        expect(mfsPathsToRemove.has("/community.bso/postUpdates/86400/QmPurged/update")).to.equal(true);
    });

    it("queues reply allPageCids for unpin and adds them to _blocksToRm", async () => {
        const unpinQueue = createFakeUnpinQueue();
        const blocksToRm: string[] = [];
        const community = {
            _log: testLog,
            address: "community.bso",
            _dbHandler: unpinQueue,
            _blocksToRm: blocksToRm,
            _mfsPathsToRemove: new Set<string>(),
            _mfsPathRemovalWatchers: new Set<Set<string>>()
        } as unknown as LocalCommunity;

        const purged = {
            commentTableRow: { cid: "QmPurged" },
            commentUpdateTableRow: {
                replies: {
                    best: { allPageCids: ["QmReply1", "QmReply2"] },
                    new: { allPageCids: ["QmReply3"] }
                }
            }
        } as unknown as PurgedCommentTableRows;

        await addAllCidsUnderPurgedCommentToBeRemoved(community, purged);

        expect(unpinQueue.unpinAfterByCid.has("QmReply1")).to.equal(true);
        expect(unpinQueue.unpinAfterByCid.has("QmReply2")).to.equal(true);
        expect(unpinQueue.unpinAfterByCid.has("QmReply3")).to.equal(true);
        // The post cid is appended first, then each reply cid is pushed onto _blocksToRm.
        expect(blocksToRm).to.include("QmPurged");
        expect(blocksToRm).to.include("QmReply1");
        expect(blocksToRm).to.include("QmReply3");
    });
});

describe("cleanup: purgeDisapprovedCommentsOlderThan", () => {
    it("is a no-op when settings.purgeDisapprovedCommentsOlderThan is not a number", async () => {
        const purgeDisapprovedCommentsOlderThanSpy = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            settings: { purgeDisapprovedCommentsOlderThan: undefined },
            _dbHandler: { purgeDisapprovedCommentsOlderThan: purgeDisapprovedCommentsOlderThanSpy }
        } as unknown as LocalCommunity;

        await purgeDisapprovedCommentsOlderThan(community);

        expect(purgeDisapprovedCommentsOlderThanSpy).not.toHaveBeenCalled();
    });

    it("is a no-op when the db reports no purged comments", async () => {
        const purgeSpy = vi.fn().mockReturnValue([]);
        const rmUnneededMfsPathsSpy = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            settings: { purgeDisapprovedCommentsOlderThan: 60 },
            _mfsPathsToRemove: new Set<string>(),
            _mfsPathRemovalWatchers: new Set<Set<string>>(),
            _blocksToRm: [] as string[],
            updateCid: undefined,
            _dbHandler: { ...createFakeUnpinQueue(), purgeDisapprovedCommentsOlderThan: purgeSpy },
            _clientsManager: { getDefaultKuboRpcClient: rmUnneededMfsPathsSpy }
        } as unknown as LocalCommunity;

        await purgeDisapprovedCommentsOlderThan(community);

        expect(purgeSpy).toHaveBeenCalledWith(60);
        // Nothing was purged, so no follow-up MFS/IPFS calls fired.
        expect(rmUnneededMfsPathsSpy).not.toHaveBeenCalled();
    });
});

describe("cleanup: repinCommentsIPFSIfNeeded", () => {
    // Regression: the same transient Kubo RPC connection blip that repinCommentUpdateIfNeeded
    // already tolerates used to throw straight out of community.start() one call earlier, from the
    // un-retried pin.ls probe (seen on CI as `TypeError: fetch failed` at kubo-rpc-client pin/ls).
    it("retries pin.ls on a transient Kubo connection error and still succeeds", async () => {
        const connectionErr = new TypeError("fetch failed"); // mimics undici ETIMEDOUT/ECONNRESET wrapper
        const pinLsSpy = vi
            .fn()
            .mockImplementationOnce(() => {
                throw connectionErr;
            })
            .mockImplementationOnce(async function* () {
                yield { cid: "QmLatestComment", type: "recursive" };
            });
        const iterateAllCommentsOrderedByIdAsc = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { pin: { ls: pinLsSpy } } }) },
            _dbHandler: { queryLatestCommentCid: () => ({ cid: "QmLatestComment" }), iterateAllCommentsOrderedByIdAsc }
        } as unknown as LocalCommunity;

        vi.useFakeTimers();
        try {
            const promise = repinCommentsIPFSIfNeeded(community);
            await vi.advanceTimersByTimeAsync(5000); // let the retry backoff fire
            await promise;
        } finally {
            vi.useRealTimers();
        }

        // pin.ls was retried (2 calls), the pin was found on the 2nd attempt, so nothing was repinned.
        expect(pinLsSpy).toHaveBeenCalledTimes(2);
        expect(iterateAllCommentsOrderedByIdAsc).not.toHaveBeenCalled();
    });

    it("does NOT retry an 'is not pinned' pin.ls (it is the legitimate repin signal)", async () => {
        const notPinnedErr = new Error("path 'QmLatestComment' is not pinned");
        const pinLsSpy = vi.fn().mockImplementation(() => {
            throw notPinnedErr;
        });
        const forceUpdateOnAllComments = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { pin: { ls: pinLsSpy } } }) },
            _dbHandler: {
                queryLatestCommentCid: () => ({ cid: "QmLatestComment" }),
                iterateAllCommentsOrderedByIdAsc: (): never[] => [],
                forceUpdateOnAllComments
            }
        } as unknown as LocalCommunity;

        await repinCommentsIPFSIfNeeded(community);

        expect(pinLsSpy).toHaveBeenCalledTimes(1); // not retried
        expect(forceUpdateOnAllComments).toHaveBeenCalledTimes(1); // went down the repin path instead
    });

    // The walk used to read the whole board up front: `queryAllCommentsOrderedByIdAsc()` plus one promise
    // per comment built before the first pin ran, which on a 3.1M-comment board was 2.7 GB of rows and an
    // OOM before the publish loop started (issue #359). These tests hand the walk a batching reader and
    // nothing else, so a code state that reads every row at once finds no method to call.
    const pinLsSaysNotPinned = () =>
        vi.fn().mockImplementation(() => {
            throw new Error("path 'QmLatestComment' is not pinned");
        });

    it("pins the board one batch at a time, in order, finishing each batch before reading the next", async () => {
        const pinnedCids: string[] = [];
        // How many comments were already pinned when each batch was asked for. A walk that reads the board
        // up front asks for every batch before pinning anything, so this would be [0, 0, 0].
        const pinsDoneWhenBatchRequested: number[] = [];
        const batches = [[{ cid: "QmA" }, { cid: "QmB" }], [{ cid: "QmC" }, { cid: "QmD" }], [{ cid: "QmLatestComment" }]];
        const forceUpdateOnAllComments = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { pin: { ls: pinLsSaysNotPinned() } } }) },
            _dbHandler: {
                queryLatestCommentCid: () => ({ cid: "QmLatestComment" }),
                *iterateAllCommentsOrderedByIdAsc() {
                    for (const batch of batches) {
                        pinsDoneWhenBatchRequested.push(pinnedCids.length);
                        yield batch;
                    }
                },
                forceUpdateOnAllComments
            },
            _addCommentRowToIPFS: async (row: { cid: string }) => {
                pinnedCids.push(row.cid);
            }
        } as unknown as LocalCommunity;

        await repinCommentsIPFSIfNeeded(community);

        expect(pinnedCids).to.deep.equal(["QmA", "QmB", "QmC", "QmD", "QmLatestComment"]);
        expect(pinsDoneWhenBatchRequested).to.deep.equal([0, 2, 4]);
        expect(forceUpdateOnAllComments).toHaveBeenCalledTimes(1);
    });

    it("does not pin comments waiting for approval", async () => {
        const pinnedCids: string[] = [];
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { pin: { ls: pinLsSaysNotPinned() } } }) },
            _dbHandler: {
                queryLatestCommentCid: () => ({ cid: "QmLatestComment" }),
                iterateAllCommentsOrderedByIdAsc: () => [[{ cid: "QmPending", pendingApproval: true }, { cid: "QmLatestComment" }]],
                forceUpdateOnAllComments: vi.fn()
            },
            _addCommentRowToIPFS: async (row: { cid: string }) => {
                pinnedCids.push(row.cid);
            }
        } as unknown as LocalCommunity;

        await repinCommentsIPFSIfNeeded(community);

        expect(pinnedCids).to.deep.equal(["QmLatestComment"]);
    });

    // The pin.ls probe above treats the newest comment as standing for the whole board, so a failed repin
    // must never leave that comment pinned: the next start would take the probe as "the board is pinned"
    // and never retry. Batching is what makes that hold: the batch carrying it is never even read.
    it("stops the walk at the first failing batch, so the newest comment stays unpinned", async () => {
        const pinnedCids: string[] = [];
        const batches = [[{ cid: "QmA" }], [{ cid: "QmBoom" }], [{ cid: "QmLatestComment" }]];
        const batchesRead: number[] = [];
        const forceUpdateOnAllComments = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { pin: { ls: pinLsSaysNotPinned() } } }) },
            _dbHandler: {
                queryLatestCommentCid: () => ({ cid: "QmLatestComment" }),
                *iterateAllCommentsOrderedByIdAsc() {
                    for (let i = 0; i < batches.length; i++) {
                        batchesRead.push(i);
                        yield batches[i];
                    }
                },
                forceUpdateOnAllComments
            },
            _addCommentRowToIPFS: async (row: { cid: string }) => {
                if (row.cid === "QmBoom") throw Error("Unable to recreate the CommentIpfs. This is a critical error");
                pinnedCids.push(row.cid);
            }
        } as unknown as LocalCommunity;

        await expect(repinCommentsIPFSIfNeeded(community)).rejects.toThrow("Unable to recreate the CommentIpfs");

        expect(batchesRead).to.deep.equal([0, 1]); // the batch holding the newest comment was never read
        expect(pinnedCids).to.deep.equal(["QmA"]);
        expect(forceUpdateOnAllComments).not.toHaveBeenCalled();
    });
});

describe("cleanup: repinCommentUpdateIfNeeded", () => {
    // Regression: a transient Kubo RPC connection blip (daemon briefly restarting) used to
    // throw straight out of community.start(). The files.stat call must now retry on connection
    // errors (`fetch failed` / ETIMEDOUT / ECONNREFUSED) instead of failing start().
    it("retries files.stat on a transient Kubo connection error and still succeeds", async () => {
        const connectionErr = new TypeError("fetch failed"); // mimics undici ETIMEDOUT/ECONNREFUSED wrapper
        const statSpy = vi.fn().mockRejectedValueOnce(connectionErr).mockResolvedValueOnce({ cid: "QmCommunityDir", blocks: 1 });
        const forceUpdateOnAllComments = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            lastCommentCid: "QmLastComment",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { files: { stat: statSpy } } }) },
            _dbHandler: { forceUpdateOnAllComments }
        } as unknown as LocalCommunity;

        vi.useFakeTimers();
        try {
            const promise = repinCommentUpdateIfNeeded(community);
            await vi.advanceTimersByTimeAsync(5000); // let the retry backoff fire
            await promise;
        } finally {
            vi.useRealTimers();
        }

        // stat was retried (2 calls), the dir was found on the 2nd attempt, so no forced re-publish.
        expect(statSpy).toHaveBeenCalledTimes(2);
        expect(forceUpdateOnAllComments).not.toHaveBeenCalled();
    });

    it("does NOT retry a 'file does not exist' stat (it is the legitimate empty-dir signal)", async () => {
        const notExistErr = new Error("file does not exist");
        const statSpy = vi.fn().mockRejectedValue(notExistErr);
        const forceUpdateOnAllComments = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            lastCommentCid: undefined, // no comment updates -> early return without forcing republish
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { files: { stat: statSpy } } }) },
            _dbHandler: { forceUpdateOnAllComments }
        } as unknown as LocalCommunity;

        await repinCommentUpdateIfNeeded(community);

        expect(statSpy).toHaveBeenCalledTimes(1); // not retried
        expect(forceUpdateOnAllComments).not.toHaveBeenCalled();
    });
});

describe("cleanup: cleanUpIpfsRepoIfDue", () => {
    const HOUR_MS = 60 * 60 * 1000;
    const gcIntervalStorageKey = (url: string) => `repoGcIntervalStartedAt:${url}`;
    type GcScheduleStorage = Pick<StorageInterface, "getItem" | "setItem">;

    // What a PKC's storage is to the schedule: a key-value store that outlives the process
    const makeStorage = (): GcScheduleStorage & { items: Map<string, unknown> } => {
        const items = new Map<string, unknown>();
        return { items, getItem: async (key) => items.get(key), setItem: async (key, value) => void items.set(key, value) };
    };

    // Builds a fake community wired to one kubo URL. repoSize only feeds the before/after log line —
    // nothing branches on it — while repo.gc records its calls so a test can assert whether it ran.
    // The storage holds an interval that ended a minute ago unless the test passes its own, so a sweep
    // is due.
    const makeCommunity = ({
        url = "http://localhost:15001/api/v0",
        repoSize = 1n,
        gcImpl,
        storage
    }: {
        url?: string;
        repoSize?: bigint;
        gcImpl?: () => AsyncGenerator<{ cid: string }>;
        storage?: GcScheduleStorage;
    } = {}) => {
        const stat = vi.fn(async (_options?: { searchParams?: URLSearchParams }) => ({
            numObjects: 0n,
            repoPath: "/repo",
            repoSize,
            version: "fs-repo@18",
            storageMax: 100n
        }));
        const gc = vi.fn(
            gcImpl ??
                (() =>
                    (async function* () {
                        yield { cid: "QmCollected" };
                    })())
        );
        // One stable client object: tests below re-stub methods on it after construction.
        const kuboRpcClient = { url, _client: { repo: { stat, gc } } };
        let _storage = storage;
        if (!_storage) {
            const dueStorage = makeStorage();
            dueStorage.items.set(gcIntervalStorageKey(url), Date.now() - HOUR_MS - 60_000);
            _storage = dueStorage;
        }
        const community = {
            _log: testLog,
            _pkc: { _storage },
            _clientsManager: { getDefaultKuboRpcClient: () => kuboRpcClient }
        } as unknown as LocalCommunity;
        return { community, kuboRpcClient, stat, gc };
    };

    beforeEach(() => _resetRepoGcSchedulingState());

    // /api/v0/repo/gc has no watermark of its own — Datastore.StorageGCWatermark is only read by the
    // daemon's `--enable-gc` loop, which pkc-js cannot turn on since it never spawns the daemon. The
    // interval floor is therefore the entire policy, and repo size must not gate the sweep.
    it("GCs on the interval alone, whatever the repo size", async () => {
        const { community, gc } = makeCommunity({ repoSize: 1n });

        await cleanUpIpfsRepoIfDue(community);

        expect(gc).toHaveBeenCalledTimes(1);
    });

    // A GC waits for every upload in progress on the kubo node, and the publish cycle of every community on
    // that node awaits the GC. kubo ends a request when the `timeout` it was sent runs out; without one the
    // only bound was the hour every request of the client has (issue #748).
    it("sends kubo a timeout for the sweep", async () => {
        const { community, gc } = makeCommunity();

        await cleanUpIpfsRepoIfDue(community);

        expect(gc).toHaveBeenCalledTimes(1);
        expect(gc.mock.calls[0]).to.deep.equal([{ quiet: true, timeout: REPO_GC_TIMEOUT_MS }]);
        expect(REPO_GC_TIMEOUT_MS).to.be.lessThan(HOUR_MS);
    });

    it("leaves a sweep that kubo timed out to the next interval", async () => {
        const timedOut = Object.assign(new Error("request timed out"), { name: "TimeoutError" });
        const { community, gc } = makeCommunity({
            gcImpl: () =>
                (async function* (): AsyncGenerator<{ cid: string }> {
                    throw timedOut;
                })()
        });

        await cleanUpIpfsRepoIfDue(community);
        await cleanUpIpfsRepoIfDue(community);

        expect(gc).toHaveBeenCalledTimes(1);
    });

    // A new process used to sweep in its first sync, whatever any process before it had done: every
    // restart swept, and so did every test file two seconds in (about 180 sweeps of the shared test
    // daemon per suite run). The first meeting of a data path and a daemon starts the hour instead.
    it("does not GC the first time a data path meets a kubo node, it starts the interval", async () => {
        const storage = makeStorage();
        const { community, gc } = makeCommunity({ storage });
        const before = Date.now();

        await cleanUpIpfsRepoIfDue(community);
        await cleanUpIpfsRepoIfDue(community);

        expect(gc).toHaveBeenCalledTimes(0);
        expect(storage.items.get(gcIntervalStorageKey("http://localhost:15001/api/v0"))).to.be.within(before, Date.now());
    });

    it("GCs once the interval that the first meeting started is over", async () => {
        const storage = makeStorage();
        const { community, gc } = makeCommunity({ storage });
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            await cleanUpIpfsRepoIfDue(community);
            vi.setSystemTime(Date.now() + HOUR_MS - 1000);
            await cleanUpIpfsRepoIfDue(community);
            expect(gc).toHaveBeenCalledTimes(0);

            vi.setSystemTime(Date.now() + 2000);
            await cleanUpIpfsRepoIfDue(community);
            expect(gc).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    // The schedule belongs to the data path: a process that starts within the hour of another one's
    // sweep (a restart, or a second process on the same data path) does not sweep again. Two Storage
    // instances on one data path, and the module state cleared in between, are those two processes.
    it("does not GC again from another process on the same data path within the interval", async () => {
        const dataPath = path.join(process.cwd(), ".tmp", "repo-gc-schedule", String(Date.now()) + Math.random());
        const openStorage = () => new Storage({ dataPath, noData: false } as unknown as PKC);
        const url = "http://localhost:15001/api/v0";

        const firstStorage = openStorage();
        try {
            await firstStorage.setItem(gcIntervalStorageKey(url), Date.now() - HOUR_MS - 60_000);
            const first = makeCommunity({ storage: firstStorage });
            await cleanUpIpfsRepoIfDue(first.community);
            expect(first.gc).toHaveBeenCalledTimes(1);
        } finally {
            await firstStorage.destroy();
        }

        _resetRepoGcSchedulingState();
        const secondStorage = openStorage();
        try {
            const second = makeCommunity({ storage: secondStorage });
            await cleanUpIpfsRepoIfDue(second.community);
            expect(second.gc).toHaveBeenCalledTimes(0);
        } finally {
            await secondStorage.destroy();
            await fs.promises.rm(dataPath, { recursive: true, force: true });
        }
    });

    it("does not read the storage while its own copy of the interval is fresh", async () => {
        const storage = makeStorage();
        const { community, gc } = makeCommunity({ storage });
        await cleanUpIpfsRepoIfDue(community); // starts this process's interval, no sweep

        // an older stamp in the storage would make a sweep due, if it were read
        storage.items.set(gcIntervalStorageKey("http://localhost:15001/api/v0"), Date.now() - HOUR_MS - 60_000);
        await cleanUpIpfsRepoIfDue(community);
        expect(gc).toHaveBeenCalledTimes(0);
    });

    // The schedule must not take the publish loop down: without the storage this process keeps its
    // own hour, which starts at its first sync.
    it("keeps a schedule in memory when the storage fails", async () => {
        const storage: GcScheduleStorage = {
            getItem: async () => {
                throw new Error("SQLITE_IOERR");
            },
            setItem: async () => {
                throw new Error("SQLITE_IOERR");
            }
        };
        const { community, gc } = makeCommunity({ storage });
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            await cleanUpIpfsRepoIfDue(community);
            expect(gc).toHaveBeenCalledTimes(0);

            vi.setSystemTime(Date.now() + HOUR_MS + 1000);
            await cleanUpIpfsRepoIfDue(community);
            await cleanUpIpfsRepoIfDue(community);
            expect(gc).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    // A clock that was set back must not leave a stamp from the future holding the sweep off for good
    it("starts a new interval when the stored one starts in the future", async () => {
        const storage = makeStorage();
        const key = gcIntervalStorageKey("http://localhost:15001/api/v0");
        storage.items.set(key, Date.now() + 10 * HOUR_MS);
        const { community, gc } = makeCommunity({ storage });

        await cleanUpIpfsRepoIfDue(community);

        expect(gc).toHaveBeenCalledTimes(0);
        expect(storage.items.get(key)).to.be.at.most(Date.now());
    });

    it("asks the daemon for size-only stats, not a full object count", async () => {
        // A default repo/stat counts every object, which walks the whole flatfs blockstore — millions
        // of files on exactly the repos this feature exists for.
        const { community, stat } = makeCommunity();

        await cleanUpIpfsRepoIfDue(community);

        expect(stat).toHaveBeenCalled();
        for (const call of stat.mock.calls) {
            const passedSearchParams = call?.[0]?.searchParams as URLSearchParams | undefined;
            expect(passedSearchParams?.get("size-only")).to.equal("true");
        }
    });

    it("does not GC again within the interval floor", async () => {
        const { community, gc } = makeCommunity();

        await cleanUpIpfsRepoIfDue(community);
        await cleanUpIpfsRepoIfDue(community);
        await cleanUpIpfsRepoIfDue(community);

        expect(gc).toHaveBeenCalledTimes(1);
    });

    // repo.gc is a whole-daemon operation but this runs once per community sync, so a node hosting
    // dozens of communities calls it dozens of times against one daemon within the same tick.
    it("collapses concurrent callers on one kubo url into a single GC run", async () => {
        let releaseGc: () => void = () => {};
        const gcStarted = new Promise<void>((resolve) => (releaseGc = resolve));
        const { community, gc } = makeCommunity({
            gcImpl: () =>
                (async function* () {
                    await gcStarted;
                    yield { cid: "QmCollected" };
                })()
        });

        const runs = [cleanUpIpfsRepoIfDue(community), cleanUpIpfsRepoIfDue(community), cleanUpIpfsRepoIfDue(community)];
        releaseGc();
        await Promise.all(runs);

        expect(gc).toHaveBeenCalledTimes(1);
    });

    it("keys the interval floor per kubo url, so a second daemon still GCs", async () => {
        const first = makeCommunity({ url: "http://localhost:15001/api/v0" });
        const second = makeCommunity({ url: "http://localhost:15004/api/v0" });

        await cleanUpIpfsRepoIfDue(first.community);
        await cleanUpIpfsRepoIfDue(second.community);

        expect(first.gc).toHaveBeenCalledTimes(1);
        expect(second.gc).toHaveBeenCalledTimes(1);
    });

    it("force bypasses the interval floor", async () => {
        const { community, gc } = makeCommunity({ storage: makeStorage() });

        await cleanUpIpfsRepoIfDue(community, true);
        await cleanUpIpfsRepoIfDue(community, true);

        expect(gc).toHaveBeenCalledTimes(2);
    });

    // repo.stat is only read to log how much the sweep reclaimed, so a daemon that cannot answer it
    // must still get GCed. Gating on it would mean a node under memory pressure never reclaims.
    it("still GCs when repo.stat fails, losing only the size readings", async () => {
        const { community, kuboRpcClient, gc } = makeCommunity();
        kuboRpcClient._client.repo.stat = vi.fn().mockRejectedValue(new Error("fetch failed"));

        await cleanUpIpfsRepoIfDue(community);

        expect(gc).toHaveBeenCalledTimes(1);
    });
});

describe("cleanup: _describeReclaimedSpace", () => {
    // The cid count from repo.gc says how many blocks went; only these numbers say whether that
    // mattered. On pkc-js#225 a repo that stays huge after a sweep is the signal that everything
    // left is pinned, which no GC schedule can fix.
    it("reports the reclaimed bytes and both sizes", () => {
        const oneGb = 1024n ** 3n;
        expect(_describeReclaimedSpace({ before: 12n * oneGb, after: 10n * oneGb })).to.equal("reclaimed 2.00GB (12.00GB -> 10.00GB)");
    });

    it("scales each unit and keeps raw bytes below 1KB", () => {
        expect(_describeReclaimedSpace({ before: 900n, after: 400n })).to.equal("reclaimed 500B (900B -> 400B)");
        expect(_describeReclaimedSpace({ before: 5n * 1024n * 1024n, after: 1n * 1024n * 1024n })).to.equal(
            "reclaimed 4.00MB (5.00MB -> 1.00MB)"
        );
    });

    it("reports a repo that grew during the sweep, rather than a negative reclaim", () => {
        // GC and the community syncs writing new blocks share one daemon, and nothing pauses
        // publishing for the length of a sweep, so after > before is a real outcome.
        expect(_describeReclaimedSpace({ before: 10n * 1024n * 1024n, after: 12n * 1024n * 1024n })).to.equal(
            "reclaimed no space, the repo grew 2.00MB during the sweep (10.00MB -> 12.00MB)"
        );
    });

    it("says so when repo.stat gave us nothing, on either side", () => {
        const unavailable = "reclaimed an unknown amount, repo.stat was unavailable";
        expect(_describeReclaimedSpace({ before: undefined, after: 10n })).to.equal(unavailable);
        expect(_describeReclaimedSpace({ before: 10n, after: undefined })).to.equal(unavailable);
        expect(_describeReclaimedSpace({ before: undefined, after: undefined })).to.equal(unavailable);
    });

    it("does not treat a zero-byte reclaim as unknown", () => {
        expect(_describeReclaimedSpace({ before: 0n, after: 0n })).to.equal("reclaimed 0B (0B -> 0B)");
    });
});

describe("cleanup: unpinStaleCids", () => {
    it("is a no-op when nothing is queued for unpin", async () => {
        const getDefaultKuboRpcClient = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            _dbHandler: createFakeUnpinQueue(),
            _clientsManager: { getDefaultKuboRpcClient }
        } as unknown as LocalCommunity;

        await unpinStaleCids(community);

        expect(getDefaultKuboRpcClient).not.toHaveBeenCalled();
    });
});

describe("cleanup: unpinPinsLeftUnreferenced", () => {
    const communityWith = (unpinQueue: ReturnType<typeof createFakeUnpinQueue>, pinRm: (cid: string) => Promise<void>) =>
        ({
            _log: testLog,
            address: "community.bso",
            _dbHandler: unpinQueue,
            _blocksToRm: [] as string[],
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { pin: { rm: pinRm } } }) }
        }) as unknown as LocalCommunity;

    it("unpins what a cycle pinned and never came to name", async () => {
        const unpinQueue = createFakeUnpinQueue();
        unpinQueue.recordPinsAboutToBeMade(["QmLeftBehind"]);
        const pinRm = vi.fn(async (_cid: string) => {});

        await unpinPinsLeftUnreferenced(communityWith(unpinQueue, pinRm));

        expect(pinRm.mock.calls.map((call) => call[0])).to.deep.equal(["QmLeftBehind"]);
        expect(unpinQueue.unpinAfterByCid.size).to.equal(0);
    });

    // A community whose cycles keep failing never reaches the unpin pass of the publish step, so this is the only
    // pass that can try again a pin whose removal failed
    it("tries again a due cid whose unpin failed in an earlier cycle, when this cycle left nothing new behind", async () => {
        const unpinQueue = createFakeUnpinQueue();
        unpinQueue.recordPinsAboutToBeMade(["QmLeftBehind"]);
        const failingPinRm = vi.fn(async (_cid: string) => {
            throw Error("kubo is busy");
        });
        await unpinPinsLeftUnreferenced(communityWith(unpinQueue, failingPinRm));
        expect(unpinQueue.queryCidsQueuedForUnpin(Date.now())).to.deep.equal(["QmLeftBehind"]);

        const pinRm = vi.fn(async (_cid: string) => {});
        await unpinPinsLeftUnreferenced(communityWith(unpinQueue, pinRm));

        expect(pinRm.mock.calls.map((call) => call[0])).to.deep.equal(["QmLeftBehind"]);
        expect(unpinQueue.unpinAfterByCid.size).to.equal(0);
    });

    // A superseded cid was published, so it is let go of by the pass that follows a successful publish: until
    // then the record readers have may be the one that names it. This pass runs before anything is published.
    it("leaves a superseded cid pinned, during its grace period and after it", async () => {
        const unpinQueue = createFakeUnpinQueue();
        unpinQueue.queueCidsForUnpin(["QmSupersededRecently"]);
        unpinQueue.queueCidsForUnpin(["QmSupersededLongAgo"], Date.now() - 1000);
        const pinRm = vi.fn(async (_cid: string) => {});

        await unpinPinsLeftUnreferenced(communityWith(unpinQueue, pinRm));

        expect(pinRm).not.toHaveBeenCalled();
        expect(unpinQueue.queryCidsQueuedForUnpin()).to.have.members(["QmSupersededRecently", "QmSupersededLongAgo"]);
    });

    it("does not flush the queue of a pending purge, which waits for the record that drops the purged content", async () => {
        const unpinQueue = createFakeUnpinQueue();
        unpinQueue.queueCidsForUnpin(["QmSuperseded"]);
        const pinRm = vi.fn(async (_cid: string) => {});
        const community = communityWith(unpinQueue, pinRm);
        community._blocksToRm.push("QmPurged");

        await unpinPinsLeftUnreferenced(community);

        expect(pinRm).not.toHaveBeenCalled();
    });
});

describe("cleanup: rmUnneededMfsPaths", () => {
    it("returns an empty array when _mfsPathsToRemove is empty", async () => {
        const community = {
            _log: testLog,
            address: "community.bso",
            _mfsPathsToRemove: new Set<string>(),
            _mfsPathRemovalWatchers: new Set<Set<string>>(),
            _clientsManager: { getDefaultKuboRpcClient: vi.fn() }
        } as unknown as LocalCommunity;

        const result = await rmUnneededMfsPaths(community);
        expect(result).to.deep.equal([]);
    });
});
