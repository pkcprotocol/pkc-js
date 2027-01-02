import { createFakeUnpinQueue } from "../../helpers/fake-unpin-queue.js";
import { describe, it, afterEach, beforeAll, vi, type Mock, type MockInstance } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import * as util from "../../../dist/node/util.js";
import * as pagesUtil from "../../../dist/node/pages/util.js";
import * as signatures from "../../../dist/node/signer/signatures.js";

import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { PurgedCommentTableRows } from "../../../dist/node/runtime/node/community/db-handler-types.js";
import type { CommunitySignature, CommunitySettings, CommunityIpfsType } from "../../../dist/node/community/types.js";
import type { CommentUpdatesRow, CommentsTableRow } from "../../../dist/node/publications/comment/types.js";
import type { AddResult } from "@pkcprotocol/kubo-rpc-client";
import { CID } from "@pkcprotocol/kubo-rpc-client";
import { TrackedInstanceRegistry } from "../../../dist/node/pkc/tracked-instance-registry.js";
import { OperationQueue } from "../../../dist/node/runtime/node/community/operation-queue.js";
import {
    addAllCidsUnderPurgedCommentToBeRemoved,
    rmUnneededMfsPaths,
    unpinStaleCids
} from "../../../dist/node/runtime/node/community/local-community/cleanup.js";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:garbage" });

vi.mock("../../../dist/node/runtime/node/util.js", () => ({
    nativeFunctions: { fetch: vi.fn() },
    calculateExpectedSignatureSize: vi.fn(() => 0),
    calculateInlineRepliesBudget: vi.fn(() => 0),
    deriveCommentIpfsFromCommentTableRow: vi.fn((row: Record<string, string>) => row),
    deriveDbPosts: vi.fn(),
    resolveDbPostsCidRefs: vi.fn(),
    getThumbnailPropsOfLink: vi.fn(),
    importSignerIntoKuboNode: vi.fn(),
    moveCommunityDbToDeletedDirectory: vi.fn(),
    unregisterLocalCommunity: vi.fn()
}));

interface StubKuboClient {
    _client: {
        block: { rm: Mock };
        pin: { rm: Mock };
        files: {
            stat: Mock;
            flush: Mock;
            write: Mock;
            rm: Mock;
        };
        name: { publish: Mock };
        key?: { rm: Mock };
    };
    url: string;
    removedBlocks: string[];
    pinRmCalls: string[];
}

// Type for partial mock of PurgedCommentTableRows used in tests
type TestPurgedCommentTableRows = {
    commentTableRow: Pick<CommentsTableRow, "cid">;
    commentUpdateTableRow?: Pick<CommentUpdatesRow, "postUpdatesBucket" | "replies">;
};

// Use a permissive type for the test community mock since we're mocking internal/private properties
interface TestLocalCommunity {
    address: string;
    _dbHandler: ReturnType<typeof createFakeUnpinQueue> & Record<string, unknown>;
    _mfsPathsToRemove: Set<string>;
    _mfsPathRemovalWatchers: Set<Set<string>>;
    _blocksToRm: string[];
    _communityUpdateTrigger: boolean;
    updateCid?: string;
    statsCid?: string;
    settings: CommunitySettings;
    signer: {
        ipnsKeyName: string;
        address: string;
        publicKey: string;
        privateKey: string;
        shortAddress: string;
        type: "ed25519";
    };
    // Use partial mock type for testing
    _addAllCidsUnderPurgedCommentToBeRemoved(purgedCommentAndCommentUpdate: TestPurgedCommentTableRows): void;
    _unpinStaleCids(): Promise<void>;
    _rmUnneededMfsPaths(): Promise<string[]>;
    updateCommunityIpnsIfNeeded(args: { cidsUpdatedInThisCycle: string[]; signal?: AbortSignal }): Promise<void>;
    _addOldPageCidsToCidsToUnpin(pages: CommunityIpfsType["posts"]): Promise<void>;
    delete(): Promise<void>;
}

let LocalCommunityClass: typeof LocalCommunity;

const VALID_CID_A = "QmYwAPJzv5CZsnAzt8auVTLcAckU4iigFsMNBvYHiYAv5k";
const VALID_CID_B = "QmZtrqcSJR25CzAJhDigw1VE3DybMTDfjQX5nGoK2cHpik";
const VALID_CID_C = "QmPZ9gcCEpqKTo6aq61g2nXGUhM4iCL3ewB6LDXZCtioEB";
const VALID_CID_D = "QmcRD4wkPPi6dig81r5sLj9Zm1gDCL4zgpEj9CfuRrGbzF";

function createStubKuboClient(): StubKuboClient {
    const removedBlocks: string[] = [];
    const pinRmCalls: string[] = [];
    const blockRm = vi.fn(async function* (cids: string[]) {
        for (const cid of cids) {
            removedBlocks.push(cid);
            yield { cid };
        }
    });

    const kuboClient: StubKuboClient = {
        _client: {
            block: { rm: blockRm },
            pin: {
                rm: vi.fn(async (cid: string) => {
                    pinRmCalls.push(cid);
                })
            },
            files: {
                stat: vi.fn(),
                flush: vi.fn(),
                write: vi.fn(),
                rm: vi.fn()
            },
            name: {
                publish: vi.fn(async (path: string) => ({ name: "stub-key", value: path }))
            }
        },
        url: "kubo-url",
        removedBlocks,
        pinRmCalls
    };

    return kuboClient;
}

function createTestCommunity(overrides: { address?: string } = {}): { community: TestLocalCommunity; kuboClient: StubKuboClient } {
    const kuboClient = createStubKuboClient();

    const community = Object.assign(Object.create(LocalCommunityClass.prototype), {
        address: overrides.address || "test-address",
        _mfsPathsToRemove: new Set<string>(),
        _mfsPathRemovalWatchers: new Set<Set<string>>(),
        _blocksToRm: [] as string[],
        _pendingEditProps: [],
        _communityUpdateTrigger: true,
        _pkc: {
            publishInterval: 20,
            _timeouts: { "page-ipfs": 1000 },
            _startedCommunities: new TrackedInstanceRegistry(),
            _updatingCommunities: new TrackedInstanceRegistry(),
            _updatingComments: new TrackedInstanceRegistry()
        },
        raw: { communityIpfs: {} },
        modQueue: { resetPages: vi.fn() },
        settings: { challenges: [] } as CommunitySettings,
        lastPostCid: undefined,
        lastCommentCid: undefined,
        _log: testLog,
        _clientsManager: {
            getDefaultKuboRpcClient: vi.fn(() => kuboClient),
            updateKuboRpcState: vi.fn(),
            updateKuboRpcPubsubState: vi.fn()
        },
        _dbHandler: {
            ...createFakeUnpinQueue(),
            createTransaction: vi.fn(),
            queryLatestPostCid: vi.fn().mockReturnValue(undefined),
            queryLatestCommentCid: vi.fn().mockReturnValue(undefined),
            commitTransaction: vi.fn(),
            queryCommunityStats: vi.fn().mockReturnValue({}),
            keyvGet: vi.fn().mockReturnValue(undefined),
            keyvSet: vi.fn().mockReturnValue(undefined)
        },
        _pageGenerator: {
            generateModQueuePages: vi.fn().mockResolvedValue(undefined),
            generateCommunityPosts: vi.fn().mockResolvedValue(undefined)
        },
        // a public mod queue: the record build asks, and gets nothing to publish under `queries` (issue #717)
        _privateModQueue: { queriesForRecord: vi.fn().mockResolvedValue(undefined), reset: vi.fn(), isBeingAdded: () => false },
        signer: {
            ipnsKeyName: "test-key",
            address: "12D3KooStubAddress",
            publicKey: "stub-public-key",
            privateKey: "stub-private-key",
            shortAddress: "stub-short",
            type: "ed25519" as const
        },
        _calculateLatestUpdateTrigger: vi.fn(function (this: TestLocalCommunity) {
            this._communityUpdateTrigger = true;
        }),
        _toJSONIpfsBaseNoPosts: vi.fn(() => ({
            address: overrides.address || "test-address",
            createdAt: 0,
            updatedAt: 0,
            title: "test title",
            description: "test description",
            rules: [],
            features: {},
            roles: {},
            suggested: [],
            settings: { challenges: [] },
            protocolVersion: "1"
        })),
        _updateDbInternalState: vi.fn(),
        _updateIpnsPubsubPropsIfNeeded: vi.fn(),
        _validateCommunitySizeSchemaAndSignatureBeforePublishing: vi.fn(),
        initCommunityIpfsPropsNoMerge: vi.fn(),
        _calculateNewPostUpdates: vi.fn().mockResolvedValue(undefined),
        _changeStateEmitEventEmitStateChangeEvent: vi.fn()
    }) as TestLocalCommunity;

    return { community, kuboClient };
}

function createMockAddResult(cidStr: string, size: number): AddResult {
    return {
        path: cidStr,
        size,
        cid: CID.parse(cidStr)
    };
}

describe("local community garbage collection", () => {
    beforeAll(async () => {
        ({ LocalCommunity: LocalCommunityClass } = await import("../../../dist/node/runtime/node/community/local-community.js"));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("collects purged comment tree cids, mfs paths, and blocks for cleanup", async () => {
        const { community } = createTestCommunity();
        const purgeCid = VALID_CID_A;
        const replyPageCids = ["QmRepliesPage1111111111111111111111111111111111111", "QmRepliesPage2222222222222222222222222222222222222"];

        addAllCidsUnderPurgedCommentToBeRemoved(
            community as unknown as LocalCommunity,
            {
                commentTableRow: { cid: purgeCid },
                commentUpdateTableRow: {
                    postUpdatesBucket: 86400,
                    replies: { best: { allPageCids: replyPageCids } }
                }
            } as unknown as PurgedCommentTableRows
        );

        expect(community._dbHandler.queryCidsQueuedForUnpin()).to.include.members([purgeCid, ...replyPageCids]);
        expect(community._blocksToRm).to.include.members([purgeCid, ...replyPageCids]);
        expect(community._mfsPathsToRemove.has(`/${community.address}/postUpdates/86400/${purgeCid}/update`)).to.equal(true);
    });

    it("unpins stale cids and clears the queue even when pins are already removed", async () => {
        const { community, kuboClient } = createTestCommunity();
        const cidsToUnpin = [VALID_CID_A, VALID_CID_B];
        community._dbHandler.queueCidsForUnpin(cidsToUnpin, 0); // their grace period is over

        kuboClient._client.pin.rm = vi.fn(async (cid: string) => {
            if (cid === VALID_CID_B) {
                const error = new Error("not pinned: already removed");
                throw error;
            }
        });

        // bypassGracePeriod: this test is about tolerating already-removed pins, not scheduling
        await unpinStaleCids(community as unknown as LocalCommunity, { bypassGracePeriod: true });

        expect(kuboClient._client.pin.rm.mock.calls.length).to.equal(2);
        expect(community._dbHandler.countCidsQueuedForUnpin()).to.equal(0);
    });

    // Issue #305: a client that resolved the previous community/comment update can still be fetching
    // its page cids when the next generation supersedes them. Unpinning them right away lets a
    // repo.gc that lands in that window delete the blocks mid-fetch (observed as
    // ERR_FETCH_CID_P2P_TIMEOUT in CI). Superseded cids must therefore stay pinned for a grace
    // period before unpinStaleCids actually removes the pin.
    it("keeps freshly queued cids pinned during the grace period and unpins them once it elapses", async () => {
        const thirtyOneMinutesMs = 31 * 60 * 1000; // longer than UNPIN_GRACE_PERIOD_MS in cleanup.ts
        vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
        try {
            const { community, kuboClient } = createTestCommunity();
            community._dbHandler.queueCidsForUnpin([VALID_CID_A, VALID_CID_B]);

            await unpinStaleCids(community as unknown as LocalCommunity);

            // Within the grace period nothing gets unpinned; the cids stay queued for a later pass.
            expect(kuboClient.pinRmCalls).to.deep.equal([]);
            expect(community._dbHandler.countCidsQueuedForUnpin()).to.equal(2);

            vi.setSystemTime(Date.now() + thirtyOneMinutesMs);

            await unpinStaleCids(community as unknown as LocalCommunity);

            expect(new Set(kuboClient.pinRmCalls)).to.deep.equal(new Set([VALID_CID_A, VALID_CID_B]));
            expect(community._dbHandler.countCidsQueuedForUnpin()).to.equal(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it("flushes the grace period for the whole queue when a purge is pending in _blocksToRm", async () => {
        const { community, kuboClient } = createTestCommunity();
        // VALID_CID_A is purged content queued for a forced block.rm; VALID_CID_B is a merely
        // superseded cid. A pending purge flushes both: records generated before the purge (old
        // update cids, old page cids) still reference the purged content, so nothing may stay pinned,
        // and the purged cid itself could not wait anyway since kubo refuses to rm a pinned block.
        community._dbHandler.queueCidsForUnpin([VALID_CID_A, VALID_CID_B]);
        community._blocksToRm = [VALID_CID_A];

        await unpinStaleCids(community as unknown as LocalCommunity);

        expect(new Set(kuboClient.pinRmCalls)).to.deep.equal(new Set([VALID_CID_A, VALID_CID_B]));
        expect(community._dbHandler.countCidsQueuedForUnpin()).to.equal(0);
    });

    it("still flushes the grace period when the purge landed mid-sync and _blocksToRm already drained", async () => {
        const { community, kuboClient } = createTestCommunity();
        // A purge that lands after a cycle's unpin pass gets its blocks removed by that same cycle's
        // block.rm, so by the next unpin pass _blocksToRm is empty again; the flush must still happen
        // via the pending-purge flag set when the purge queued its cids.
        addAllCidsUnderPurgedCommentToBeRemoved(
            community as unknown as LocalCommunity,
            { commentTableRow: { cid: VALID_CID_A } } as unknown as PurgedCommentTableRows
        );
        community._dbHandler.queueCidsForUnpin([VALID_CID_B]); // superseded pre-purge, still references purged content
        community._blocksToRm = []; // drained by the previous cycle's block.rm

        await unpinStaleCids(community as unknown as LocalCommunity);

        expect(new Set(kuboClient.pinRmCalls)).to.deep.equal(new Set([VALID_CID_A, VALID_CID_B]));
        expect(community._dbHandler.countCidsQueuedForUnpin()).to.equal(0);
    });

    it("removes queued MFS paths and dequeues the ones kubo reports as already missing", async () => {
        const { community, kuboClient } = createTestCommunity();
        const toDelete = ["/sub/remove/first", "/sub/remove/second"];
        community._mfsPathsToRemove = new Set(toDelete);

        const removeSpy = vi.spyOn(util, "removeMfsFilesSafely").mockResolvedValue() as MockInstance<typeof util.removeMfsFilesSafely>;
        const removed = await rmUnneededMfsPaths(community as unknown as LocalCommunity);

        expect(removeSpy.mock.calls[0][0].paths).to.deep.equal(toDelete);
        expect(removed).to.have.members(toDelete);
        expect(community._mfsPathsToRemove.size).to.equal(0);

        const missingError = new Error("file does not exist");
        removeSpy.mockRejectedValueOnce(missingError);
        community._mfsPathsToRemove = new Set(toDelete);

        const missingResult = await rmUnneededMfsPaths(community as unknown as LocalCommunity);

        expect(missingResult).to.have.members(toDelete);
        expect(removeSpy.mock.calls.length).to.equal(2);
        // An absent path is already removed, so it must not stay queued for the per-cycle drain (issue #420)
        expect(community._mfsPathsToRemove.size).to.equal(0);
        expect(kuboClient._client.files.rm.mock.calls.length).to.equal(0);
    });

    it("clears block removal queue during an IPNS update", async () => {
        const { community } = createTestCommunity();
        community._blocksToRm = [VALID_CID_A, VALID_CID_B];

        const retrySpy = vi.spyOn(util, "retryKuboIpfsAddAndProvide");
        retrySpy.mockResolvedValueOnce(createMockAddResult(VALID_CID_C, 5));
        retrySpy.mockResolvedValueOnce(createMockAddResult(VALID_CID_D, 5));

        vi.spyOn(signatures, "signCommunity").mockResolvedValue({
            signature: "sig",
            publicKey: "pk",
            signedPropertyNames: [],
            type: "ed25519"
        } as CommunitySignature);

        const removeBlocksSpy = vi.spyOn(util, "removeBlocksFromKuboNode");

        await community.updateCommunityIpnsIfNeeded({ cidsUpdatedInThisCycle: [] });

        expect(removeBlocksSpy.mock.calls.length).to.equal(1);
        expect(community._blocksToRm).to.deep.equal([]);
        expect(community.updateCid).to.equal(VALID_CID_D);
        expect(community._communityUpdateTrigger).to.equal(false);
    });

    // Returns the cids delete() unpinned. `anchor` makes the fixture a delegated community.
    async function deleteFixtureCommunity({ anchor }: { anchor?: { publicKey: string } } = {}) {
        const pinRmCalls: string[] = [];
        const kuboClient = {
            _client: {
                pin: { rm: vi.fn(async (cid: string) => pinRmCalls.push(cid)) },
                key: { rm: vi.fn(async () => {}) },
                files: { rm: vi.fn(async () => {}) }
            },
            url: "mock-kubo"
        };

        const removeMfsSpy = vi.spyOn(util, "removeMfsFilesSafely").mockResolvedValue();
        const runtimeNodeUtil = await import("../../../dist/node/runtime/node/util.js");
        const moveDbSpy = runtimeNodeUtil.moveCommunityDbToDeletedDirectory as Mock;
        // A vi.mock factory fn keeps its calls across tests (restoreAllMocks only restores spies)
        const moveDbCallsBefore = moveDbSpy.mock.calls.length;

        const community = Object.assign(Object.create(LocalCommunityClass.prototype), {
            address: "test-sub-delete",
            publicKey: "mock-public-key",
            state: "stopped",
            _operations: new OperationQueue(), // delete() takes its turn in the instance's operation queue (issue #654)
            signer: { ipnsKeyName: "key-name", address: "12D3KooMock" },
            anchor,
            _pkc: {
                _startedCommunities: new TrackedInstanceRegistry(),
                _updatingCommunities: new TrackedInstanceRegistry(),
                _updatingComments: new TrackedInstanceRegistry()
            },
            _log: testLog,
            _clientsManager: { getDefaultKuboRpcClient: vi.fn(() => kuboClient) },
            _mfsPathsToRemove: new Set<string>(),
            _mfsPathRemovalWatchers: new Set<Set<string>>(),
            _blocksToRm: [] as string[],
            raw: { communityIpfs: { posts: { pageCids: { hot: "QmPostsPage" }, pages: {} } } },
            statsCid: "QmStatsCid",
            updateCid: "QmUpdateCid",
            stop: vi.fn(),
            _updateDbInternalState: vi.fn(),
            initDbHandlerIfNeeded: vi.fn(),
            _dbHandler: {
                ...createFakeUnpinQueue(),
                initDbIfNeeded: vi.fn(),
                iterateCommentCidsAndTheirPageCids: vi.fn(function* () {
                    yield [
                        { cid: "QmComment1", allPageCids: ["QmReplyPage"] },
                        { cid: "QmComment2", allPageCids: [] }
                    ];
                }),
                destoryConnection: vi.fn()
            },
            _addOldPageCidsToCidsToUnpin: vi.fn(async function (this: TestLocalCommunity, pages: CommunityIpfsType["posts"]) {
                if (pages?.pageCids) this._dbHandler.queueCidsForUnpin(Object.values(pages.pageCids));
            }),
            _setState: vi.fn()
        }) as TestLocalCommunity;

        await community.delete();

        expect(community._dbHandler.countCidsQueuedForUnpin()).to.equal(0);
        expect(removeMfsSpy.mock.calls[0][0].paths).to.deep.equal([`/${community.address}`]);
        expect(moveDbSpy.mock.calls.length).to.equal(moveDbCallsBefore + 1);
        return { community, pinRmCalls };
    }

    it("delete() unpins all tracked cids and removes the community MFS path", async () => {
        const { community, pinRmCalls } = await deleteFixtureCommunity();

        const expectedCids = [
            "QmPostsPage",
            "QmReplyPage",
            "QmComment1",
            "QmComment2",
            "QmUpdateCid",
            "QmStatsCid",
            // delete() also unpins the routing block of the CONFIGURED challenge topic, derived here
            // rather than read off pubsubTopicRoutingCid: that field only names the topic of the last
            // published record, so it misses a community whose exchange is disabled (issue #229) or
            // whose topic changed after the last publish. This fixture has no pubsubTopic, so the
            // configured topic is the signer address.
            util.pubsubTopicToDhtKey(community.signer.address)
        ];
        expect(new Set(pinRmCalls)).to.deep.equal(new Set(expectedCids));
    });

    // providePubsubTopicRoutingCidsIfNeeded pins the routing block of a delegated community's anchor topic,
    // so deleting the community must unpin it too.
    it("delete() of a delegated community also unpins the routing block of its anchor topic", async () => {
        const anchorAddress = "12D3KooWAzgXhFw3psMT4Bb7iegBSnGhpmKWK51X6qS7af3zyFB8";
        const { pinRmCalls } = await deleteFixtureCommunity({ anchor: { publicKey: anchorAddress } });

        expect(pinRmCalls).to.include(util.pubsubTopicToDhtKey(util.ipnsNameToIpnsOverPubsubTopic(anchorAddress)));
    });
});
