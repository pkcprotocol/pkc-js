import { difference, isEmpty, keys, omit, pick, unique } from "remeda";
import type { Logger } from "@pkcprotocol/pkc-logger";
import * as cborg from "cborg";
import { sha256 } from "js-sha256";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import {
    calculateIpfsCidV0,
    getIpnsRecordInLocalKuboNode,
    removeBlocksFromKuboNode,
    retryKuboIpfsAddAndProvide,
    statMfsPathSafely,
    timestamp
} from "../../../../util.js";
import env from "../../../../version.js";
import { PKCError } from "../../../../pkc-error.js";
import { kuboRpcOriginOfConnectionFailure } from "../../kubo-rpc-connection-failure.js";
import { STORAGE_KEYS } from "../../../../constants.js";
import { calculateExpectedSignatureSize } from "../../util.js";
import { isAbsentPathError, markPostsMissingFromBucketForRewrite } from "./post-updates-bucket.js";
import { iterateOverPageCidsToFindAllCids } from "../../../../pages/util.js";
import { cleanUpBeforePublishing, signCommunity } from "../../../../signer/signatures.js";
import { CommunityIpfsSchema } from "../../../../community/schema.js";
import { MAX_FILE_SIZE_BYTES_FOR_COMMUNITY_IPFS } from "../../../../community/community-client-manager.js";
import type { CommunityIpfsType } from "../../../../community/types.js";
import type { CommentUpdateType } from "../../../../publications/comment/types.js";
import type { LocalCommunity } from "../local-community.js";
import type { KuboRpcClient } from "../../../../types.js";
import type { CommentUpdateToWriteToDbAndPublishToIpfs } from "./defaults.js";
import {
    NO_POST_UPDATES_TO_PUBLISH_ERROR,
    adjustPostUpdatesBucketsIfNeeded,
    challengeExchangePubsubTopic,
    updateCommentsThatNeedToBeUpdated,
    writePostUpdatesToMfs
} from "./comment-updates.js";
import {
    cleanUpIpfsRepoIfDue,
    purgeDisapprovedCommentsOlderThan,
    rmUnneededMfsPaths,
    unpinPinsLeftUnreferenced,
    unpinStaleCids
} from "./cleanup.js";
import { providePubsubTopicRoutingCidsIfNeeded } from "./pubsub.js";
import { wirePagesFromGeneration } from "../page-generator.js";
import { generatePagesReportingFailedSorts } from "../page-sorts/index.js";
import { syncWithRegistries } from "./registry-sync.js";
import { scalableRecordsOf } from "./scalable-records.js";

export async function calculateNewPostUpdates(community: LocalCommunity): Promise<CommunityIpfsType["postUpdates"]> {
    const postUpdates: CommunityIpfsType["postUpdates"] = {};
    const kuboRpcClient = community._clientsManager.getDefaultKuboRpcClient();
    const log = community._log;
    for (const timeBucket of community._postUpdatesBuckets) {
        const rememberedCid = community._postUpdatesBucketCids.get(timeBucket);
        let cidInMfs: string | undefined;
        let absent = false;
        try {
            // Retries on transient Kubo connection errors so a daemon blip doesn't silently drop a bucket.
            const statRes = await statMfsPathSafely({
                kuboRpcClient,
                path: `/${community.address}/postUpdates/${timeBucket}`,
                log: community._log
            });
            cidInMfs = String(statRes.cid);
            if (statRes.blocks !== 0) postUpdates[String(timeBucket)] = cidInMfs;
        } catch (error) {
            // A bucket that was never there is normal (a young community has no week bucket), and any other error is a
            // Kubo hiccup that is retried above
            if (!isAbsentPathError(error)) continue;
            absent = true;
        }
        // What this process left in the bucket is what it holds, unless somebody else changed it. A bucket that is
        // absent is lost when this process wrote it or the previous record listed it. A bucket that is there with
        // another cid than the one this process left may have lost posts, which the stat cannot tell: the bucket's
        // listing is compared against the posts that were published into it. That is for the rare change, not each build.
        const lost = absent && (rememberedCid !== undefined || community.postUpdates?.[String(timeBucket)] !== undefined);
        const changed = !absent && rememberedCid !== undefined && rememberedCid !== cidInMfs;
        if (lost || changed) {
            try {
                await markPostsMissingFromBucketForRewrite({ community, bucket: timeBucket, log });
            } catch (error) {
                // Not remembered as audited: the next record build looks again
                log.error(
                    `calculateNewPostUpdates: Failed to check the postUpdates bucket ${timeBucket} of community ${community.address}`,
                    error
                );
                continue;
            }
        }
        if (lost || changed) community._postUpdatesBucketsWithUnconfirmedRemovals.delete(timeBucket);
        if (cidInMfs !== undefined) community._postUpdatesBucketCids.set(timeBucket, cidInMfs);
        else community._postUpdatesBucketCids.delete(timeBucket);
    }
    if (isEmpty(postUpdates)) return undefined;
    return postUpdates;
}

// A community record is published every 15 minutes at least: clients take a community whose updatedAt is older for
// one that is offline
const MAX_SECONDS_BETWEEN_COMMUNITY_RECORDS = 60 * 15;

// How long until calculateLatestUpdateTrigger finds the last record too old. Nothing announces that moment, so the
// publish loop sleeps no longer than this. timestamp() rounds to the second, hence the half second
export function msUntilLastPublishIsTooOld(community: LocalCommunity): number {
    return ((community.updatedAt || 0) + MAX_SECONDS_BETWEEN_COMMUNITY_RECORDS) * 1000 + 500 - Date.now();
}

export function calculateLatestUpdateTrigger(community: LocalCommunity) {
    const lastPublishTooOld = (community.updatedAt || 0) < timestamp() - MAX_SECONDS_BETWEEN_COMMUNITY_RECORDS;

    // these two checks below are for rare cases where a purged comments or post is not forcing community for a new update
    const lastPostCidChanged = community.lastPostCid !== community._dbHandler.queryLatestPostCid()?.cid;
    const lastCommentCidChanged = community.lastCommentCid !== community._dbHandler.queryLatestCommentCid()?.cid;

    // Assigned only when it turns the trigger on: every assignment of true counts as a new request for a record
    // (_updateTriggerGeneration), and the publish loop calls this every 100ms
    if (
        !community._communityUpdateTrigger &&
        (lastPublishTooOld ||
            community._pendingEditProps.length > 0 ||
            community._blocksToRm.length > 0 ||
            lastCommentCidChanged ||
            lastPostCidChanged) // we have at least one edit to include in new ipns
    )
        community._communityUpdateTrigger = true;
}

export function requireCommunityUpdateIfModQueueChanged(community: LocalCommunity) {
    const combinedHashOfAllQueuedComments = community._dbHandler.queryCombinedHashOfPendingComments();

    if (community._combinedHashOfPendingCommentsCids !== combinedHashOfAllQueuedComments) community._communityUpdateTrigger = true;
}

export async function addOldPageCidsToCidsToUnpin(
    community: LocalCommunity,
    curPages: CommentUpdateType["replies"] | CommunityIpfsType["posts"] | CommunityIpfsType["modQueue"],
    newPages: CommentUpdateType["replies"] | CommunityIpfsType["posts"] | CommunityIpfsType["modQueue"],
    addToBlockRm?: boolean
) {
    if (!curPages && !newPages) return;
    else if (curPages && !newPages) {
        // we had to reset our community pages, maybe because we purged all comments or changed community address
        const allPageCidsUnderCurPages = await iterateOverPageCidsToFindAllCids({
            pages: curPages,
            clientManager: community._clientsManager
        });
        community._dbHandler.queueCidsForUnpin(allPageCidsUnderCurPages);
        if (addToBlockRm) community._blocksToRm.push(...allPageCidsUnderCurPages);
    } else if (curPages && newPages) {
        // need to find cids for both, and compare them and only keep ones in newPages
        const allPageCidsUnderCurPages = await iterateOverPageCidsToFindAllCids({
            pages: curPages,
            clientManager: community._clientsManager
        });
        const allPageCidsUnderNewPages = await iterateOverPageCidsToFindAllCids({
            pages: newPages,
            clientManager: community._clientsManager
        });
        // unique() first: remeda v2's difference is multiset, so a cid appearing twice under the
        // current pages but once under the new pages would otherwise be unpinned despite still being
        // referenced. Set semantics (v1) is what we want here — only unpin cids absent from newPages.
        const cidsToUnpin = difference(unique(allPageCidsUnderCurPages), allPageCidsUnderNewPages);
        community._dbHandler.queueCidsForUnpin(cidsToUnpin);
        if (addToBlockRm) community._blocksToRm.push(...cidsToUnpin);
    }
}

export function shouldResolveDomainForVerification(community: LocalCommunity) {
    return community.address.includes(".") && Math.random() < 0.005; // Resolving domain should be a rare process because default rpcs throttle if we resolve too much
}

// Internal state passed between the orchestrator's sub-phases.
type CommunityRecordBuild = {
    log: Logger;
    latestPost: ReturnType<LocalCommunity["_dbHandler"]["queryLatestPostCid"]>;
    latestComment: ReturnType<LocalCommunity["_dbHandler"]["queryLatestCommentCid"]>;
    newIpns: Omit<CommunityIpfsType, "signature">;
    newPostsAllPageCids: Record<string, string[]> | undefined;
    newModQueue: Awaited<ReturnType<LocalCommunity["_pageGenerator"]["generateModQueuePages"]>>;
    editIdsToIncludeInNextUpdate: (string | undefined)[];
};

// Phase 1: gather DB stats, mark this cycle's CommentUpdates as published, compute the new (unsigned)
// community record + posts/modQueue. The posts' MFS files were written as they were calculated.
const STATS_MAX_AGE_MS = 10 * 60 * 1000;

async function calculateNextCommunityRecord(
    community: LocalCommunity,
    cidsUpdatedInThisCycle: string[],
    log: Logger
): Promise<CommunityRecordBuild> {
    community._dbHandler.createTransaction();
    const latestPost = community._dbHandler.queryLatestPostCid();
    const latestComment = community._dbHandler.queryLatestCommentCid();
    community._dbHandler.commitTransaction();

    // Scalable format (issue #778): the stats count the whole board, which a CPU profile showed to be most of a cycle
    // once nothing else reads the board (2.5 s at 200k comments, 16 s at 1M). They are counts per hour and longer, so
    // PROVISIONALLY they are counted again at most every ten minutes.
    const stats = scalableRecordsOf(community)?.statsCountedAtMostEvery(STATS_MAX_AGE_MS) ?? community._dbHandler.queryCommunityStats();

    // The posts' files are already in MFS: updateCommentsAndWritePostUpdates wrote each slice as it was
    // calculated. Marking stays here, where the whole-cycle sync used to run, so a cycle that fails
    // before this point leaves every comment flagged for the next one.
    if (cidsUpdatedInThisCycle.length > 0) community._dbHandler.markCommentsAsPublishedToPostUpdates(cidsUpdatedInThisCycle);

    const scalable = scalableRecordsOf(community);
    const scalableFolders = scalable ? await scalable.recordFolders() : undefined;
    const newPostUpdates = scalableFolders ? scalableFolders.postUpdates : await community._calculateNewPostUpdates();
    const newModQueue = await community._pageGenerator.generateModQueuePages();

    const kuboRpcClient = community._clientsManager.getDefaultKuboRpcClient();

    const statsContent = deterministicStringify(stats);
    community._dbHandler.recordPinsAboutToBeMade([await calculateIpfsCidV0(statsContent)]);
    const statsCid = (
        await retryKuboIpfsAddAndProvide({
            ipfsClient: kuboRpcClient._client,
            log,
            content: statsContent,
            addOptions: { pin: true },
            provideOptions: { recursive: true },
            provideInBackground: true
        })
    ).path;

    const currentTimestamp = timestamp();
    const updatedAt =
        typeof community?.updatedAt === "number" && community.updatedAt >= currentTimestamp ? community.updatedAt + 1 : currentTimestamp;
    const editIdsToIncludeInNextUpdate = community._pendingEditProps.map((editProps) => editProps.editId);
    const pendingCommunityIpfsEditProps = Object.assign(
        {}, //@ts-expect-error
        ...community._pendingEditProps.map((editProps) => pick(editProps, keys(CommunityIpfsSchema.shape)))
    );
    if (community._pendingEditProps.length > 0)
        log("_resolveIpnsAndLogIfPotentialProblematicSequence: Including edit props in next IPNS update", community._pendingEditProps);
    const newIpns: Omit<CommunityIpfsType, "signature"> = {
        ...cleanUpBeforePublishing({
            ...omit(community._toJSONIpfsBaseNoPosts(), ["signature"]),
            ...pendingCommunityIpfsEditProps,
            // Resolved last so it wins over a pending pubsubTopic edit. undefined when the exchange is
            // disabled, and cleanUpBeforePublishing purges it from the record (issue #229). The instance
            // keeps community.pubsubTopic so a custom topic survives a disable/enable cycle.
            pubsubTopic: challengeExchangePubsubTopic(community),
            lastPostCid: latestPost?.cid,
            lastCommentCid: latestComment?.cid,
            statsCid,
            updatedAt,
            postUpdates: newPostUpdates,
            ...(scalableFolders?.authors ? { authors: scalableFolders.authors } : {}),
            protocolVersion: env.PROTOCOL_VERSION
        })
    };

    // Calculate size taken by community without posts and signature
    const communityWithoutPostsSignatureSize = Buffer.byteLength(JSON.stringify(newIpns), "utf8");

    // Calculate expected signature size
    const expectedSignatureSize = calculateExpectedSignatureSize(newIpns);

    // Calculate remaining space for posts
    const availablePostsSize = MAX_FILE_SIZE_BYTES_FOR_COMMUNITY_IPFS - communityWithoutPostsSignatureSize - expectedSignatureSize - 1000;

    // Which sorts are generated and which embed is settings.pages' call (issue #73); the preloaded ones share availablePostsSize
    const generatedPosts = scalable
        ? undefined
        : await generatePagesReportingFailedSorts({
              community,
              log,
              generate: () => community._pageGenerator.generateCommunityPosts({ preloadedPageSizeBytes: availablePostsSize })
          });
    const scalablePosts = scalable ? await scalable.recordPosts(availablePostsSize) : undefined;

    // posts should not be cleaned up because we want to make sure not to modify authors' posts

    // Extract allPageCids from generation result for DB CID-ref storage and unpinning
    const newPostsAllPageCids = generatedPosts && !("singlePreloadedPage" in generatedPosts) ? generatedPosts.allPageCids : undefined;

    if (scalablePosts) {
        newIpns.posts = scalablePosts;
    } else if (generatedPosts) {
        newIpns.posts = wirePagesFromGeneration(generatedPosts);
    } else {
        await community._updateDbInternalState({ posts: undefined }); // make sure db resets posts as well
    }

    // The stats and posts pages this record supersedes are queued for unpin once it is published
    // (publishCommunityRecordToIpns), not here: until then the published record still names them, and a cycle that
    // fails before publishing would otherwise unpin pages readers are being pointed at (issue #671)

    if (newModQueue) {
        newIpns.modQueue = { pageCids: newModQueue.pageCids };
    } else {
        await community._updateDbInternalState({ modQueue: undefined });
        community.modQueue.resetPages();
    }

    return { log, latestPost, latestComment, newIpns, newPostsAllPageCids, newModQueue, editIdsToIncludeInNextUpdate };
}

// Phase 2: sign and run schema/signature validation, returning the final record.
async function validateAndSignCommunityRecord(community: LocalCommunity, build: CommunityRecordBuild): Promise<CommunityIpfsType> {
    const signature = await signCommunity({ community: build.newIpns, signer: community.signer, log: community._log });
    const newCommunityRecord = <CommunityIpfsType>{ ...build.newIpns, signature };

    await community._validateCommunitySizeSchemaAndSignatureBeforePublishing(newCommunityRecord);
    return newCommunityRecord;
}

// The sequence of the last IPNS record this community published, read from its DB rather than from kubo. The DB is
// what moves when a community is moved to another machine, and the kubo node there has never published this key:
// left to itself it starts the sequence at 0 if it cannot fetch the old record, and every reader that holds the old
// node's record then ignores the new one as older (issue #553).
function readStoredIpnsSequence(community: LocalCommunity): bigint | undefined {
    const storedRecord = community._dbHandler.keyvGet<Record<string, number>>(STORAGE_KEYS[STORAGE_KEYS.LAST_IPNS_RECORD]);
    if (!storedRecord) return undefined;
    const decodedRecord: { sequence?: number | bigint } = cborg.decode(new Uint8Array(Object.values(storedRecord)), { allowBigInt: true });
    if (typeof decodedRecord.sequence !== "bigint" && typeof decodedRecord.sequence !== "number") return undefined;
    return BigInt(decodedRecord.sequence);
}

// What kubo answers (HTTP 500, boxo's ErrInvalidSequence) when asked to publish a sequence that is not above the one
// of the record it holds for the key. Matched on the text because the response carries nothing else to tell it by.
const KUBO_SEQUENCE_NOT_GREATER_ERROR_MESSAGE = "sequence number must be greater than the current record sequence";

// Publishes with the stored sequence plus one, so the sequence survives a move to a kubo node that has no record
// for this key. A community with no stored record leaves the choice to kubo.
//
// Kubo refuses the stored sequence when its own record is already at or past it, which happens when the refresh
// of the stored record after an earlier publish failed. Its own sequence is the higher of the two then, so the
// publish is repeated without one and kubo continues from its own. Either way the record goes out at
// max(stored, kubo's) + 1. Kubo cannot simply be asked for its sequence up front: after a daemon restart it does
// not serve its own record until it has published again.
export async function publishIpnsRecordContinuingStoredSequence({
    community,
    kuboRpcClient,
    path,
    ttl
}: {
    community: LocalCommunity;
    kuboRpcClient: KuboRpcClient;
    path: string;
    ttl: string;
}) {
    const log = community._log;
    if (!community.signer.ipnsKeyName) throw Error("IPNS key name is not defined");
    const publishOptions = { key: community.signer.ipnsKeyName, allowOffline: true, resolve: true, ttl };
    const storedSequence = readStoredIpnsSequence(community);
    if (storedSequence === undefined) return kuboRpcClient._client.name.publish(path, publishOptions);
    // kubo-rpc-client does not declare `sequence`, but it sends every option it is given as a query parameter
    const publishOptionsWithSequence = { ...publishOptions, sequence: (storedSequence + 1n).toString() };
    try {
        return await kuboRpcClient._client.name.publish(path, publishOptionsWithSequence);
    } catch (e) {
        if (!(e instanceof Error) || !e.message.includes(KUBO_SEQUENCE_NOT_GREATER_ERROR_MESSAGE)) throw e;
        log(
            "publishIpnsRecordContinuingStoredSequence: Kubo holds an IPNS record for community",
            community.address,
            "at or past the stored sequence",
            storedSequence,
            "so it is left to continue its own sequence"
        );
        return kuboRpcClient._client.name.publish(path, publishOptions);
    }
}

// Phase 3: upload to IPFS, publish IPNS, perform post-publish cleanup, and update in-memory + DB state.
async function publishCommunityRecordToIpns(
    community: LocalCommunity,
    build: CommunityRecordBuild,
    newCommunityRecord: CommunityIpfsType,
    cycleStartedAtMs: number
): Promise<void> {
    const { log, newIpns, newModQueue, editIdsToIncludeInNextUpdate } = build;
    const kuboRpcClient = community._clientsManager.getDefaultKuboRpcClient();

    const contentToPublish = deterministicStringify(newCommunityRecord);
    community._dbHandler.recordPinsAboutToBeMade([await calculateIpfsCidV0(contentToPublish)]);
    const file = await retryKuboIpfsAddAndProvide({
        ipfsClient: kuboRpcClient._client,
        log,
        content: contentToPublish, // you need to do deterministic here or otherwise cids in commentUpdate.replies won't match up correctly
        addOptions: { pin: true },
        provideOptions: { recursive: true },
        provideInBackground: false
    });
    // No size check here: the record's size is its UTF-8 bytes, checked before the add by
    // _validateCommunitySizeSchemaAndSignatureBeforePublishing. `file.size` is the UnixFS DAG size, which is larger

    if (!community.signer.ipnsKeyName) throw Error("IPNS key name is not defined");
    // ttl = one publish cadence (20s at the default publishInterval). The record's ttl is the
    // staleness every cache in the world is entitled to serve — kubo gateways cache resolves
    // for exactly this long (default Ipns.MaxCacheTTL is unbounded) — so declaring 3x our own
    // update cadence, as this used to, meant gateway readers could lag three generations
    // behind (issue #328). One cadence bounds cache staleness at roughly one generation while
    // costing caches at most one extra resolve per publish.
    const ttl = `${community._pkc.publishInterval * 1}ms`;
    const cidsOfTheNewRecord = [
        file.path,
        ...(newCommunityRecord.statsCid ? [newCommunityRecord.statsCid] : []),
        ...Object.values(build.newPostsAllPageCids ?? {}).flat()
    ];
    let publishRes: Awaited<ReturnType<typeof publishIpnsRecordContinuingStoredSequence>>;
    try {
        publishRes = await publishIpnsRecordContinuingStoredSequence({ community, kuboRpcClient, path: file.path, ttl });
    } catch (e) {
        // Kubo can apply a publish and still answer with an error (its routing put failing after it stored the record,
        // or the answer not arriving), and readers resolving the name are then pointed at this record. Its pins wait
        // for the next publish that succeeds, which supersedes it either way, and then for their grace period.
        community._dbHandler.holdCidsOfARecordWhosePublishErrored(cidsOfTheNewRecord);
        throw e;
    }
    log(
        `_resolveIpnsAndLogIfPotentialProblematicSequence: Published a new IPNS record for community(${community.address}) on IPNS (${publishRes.name}) that points to file (${publishRes.value}) with updatedAt (${newCommunityRecord.updatedAt}) and TTL (${ttl})`
    );

    // From here readers are pointed at this record, so its pins stop being pins nothing names: the record, its stats
    // and its posts pages. Not left until the state below is stored, because the steps in between can fail or the
    // process can stop, and the next cycle (or stop()) would then unpin what the community has just published. A
    // failure in that window leaves these pins without a record of them instead, as before this table (issue #671).
    community._dbHandler.forgetPinsNowReferenced(cidsOfTheNewRecord);

    community._clientsManager.updateKuboRpcState("stopped", kuboRpcClient.url);
    addOldPageCidsToCidsToUnpin(community, community.raw.communityIpfs?.modQueue, newIpns.modQueue).catch((err) =>
        log.error(
            "_resolveIpnsAndLogIfPotentialProblematicSequence: Failed to add old page cids of community.modQueue to _cidsToUnpin",
            err
        )
    );
    // Queue the record this publish just superseded BEFORE the flush below (issue #336): it was
    // generated while any comment a pending purge just deleted was still in the DB, so the purge
    // guarantee extends to it, and queueing it after unpinStaleCids would leave it to sit out the
    // issue #305 grace period pinned. The new record is already added, pinned and IPNS-published
    // at this point, so the old cid is safely superseded.
    // The stats and the posts pages of the superseded record go with it. _postsAllPageCids still lists the pages of
    // the record stored in the DB at this point, so this is also what a restarted community supersedes (issue #671).
    const newPostsPageCids = new Set(Object.values(build.newPostsAllPageCids ?? {}).flat());
    // and so do the reply pages the stored rows stopped naming before this publish, whose grace period starts now
    community._dbHandler.startGraceOfCidsSupersededBeforePublish();
    community._dbHandler.queueCidsForUnpin([
        ...(community.updateCid && community.updateCid !== file.path ? [community.updateCid] : []),
        ...(community.statsCid && community.statsCid !== newCommunityRecord.statsCid ? [community.statsCid] : []),
        ...Object.values(community._postsAllPageCids ?? {})
            .flat()
            .filter((cid) => !newPostsPageCids.has(cid))
    ]);
    community._postsAllPageCids = build.newPostsAllPageCids;
    await unpinStaleCids(community, { cycleStartedAtMs });
    if (community._blocksToRm.length > 0) {
        // The record is published by now, so a removal kubo refuses must not end the cycle before the state naming
        // that record is stored: the database would keep naming the record just superseded and unpinned, and the
        // pins of the published one would be named by nothing (issue #671). The blocks stay queued for the next cycle.
        try {
            const removedBlocks = await removeBlocksFromKuboNode({
                ipfsClient: community._clientsManager.getDefaultKuboRpcClient()._client,
                log,
                cids: community._blocksToRm,
                options: { force: true }
            });
            log("_resolveIpnsAndLogIfPotentialProblematicSequence: Removed blocks", removedBlocks, "from kubo node");
            community._blocksToRm = community._blocksToRm.filter((blockCid) => !removedBlocks.includes(blockCid));
        } catch (e) {
            log.error(
                `_resolveIpnsAndLogIfPotentialProblematicSequence: Failed to remove ${community._blocksToRm.length} blocks of purged content from kubo node, will try again in the next cycle`,
                e
            );
        }
    }
    const configuredPubsubTopic = community.pubsubTopic;
    // A pubsubTopic edit is applied to the instance through the published record, so while the exchange
    // is disabled it would be swallowed: the record omits the topic by design. Land it on the configured
    // topic instead, which is what the next enable publishes.
    const editedPubsubTopic = community._pendingEditProps
        .filter((editProps) => editProps.editId && editIdsToIncludeInNextUpdate.includes(editProps.editId))
        .map((editProps) => editProps.pubsubTopic)
        .filter((topic): topic is string => typeof topic === "string")
        .pop();
    community.initCommunityIpfsPropsNoMerge(newCommunityRecord);
    // A read-only community publishes no pubsubTopic, and the line above overwrites every CommunityIpfs
    // prop from the record it just published. Restore the configured topic so it is not lost on the
    // round trip and survives a disable/enable cycle (issue #229) — settings is the only switch.
    if (!newCommunityRecord.pubsubTopic) {
        const topicToKeep = editedPubsubTopic ?? configuredPubsubTopic;
        if (topicToKeep) community.pubsubTopic = topicToKeep;
    }
    community.updateCid = file.path;
    community._pendingEditProps = community._pendingEditProps.filter(
        (editProps) => !editIdsToIncludeInNextUpdate.includes(editProps.editId)
    );

    // Re-apply remaining pending edits to in-memory state.
    // initCommunityIpfsPropsNoMerge above overwrites all CommunityIpfs properties from the
    // published IPNS record. If edit() was called during the long IPNS publish await,
    // those edits are still in _pendingEditProps but their in-memory values were overwritten.
    if (community._pendingEditProps.length > 0) {
        const remainingEditProps = Object.assign(
            {}, //@ts-expect-error
            ...community._pendingEditProps.map((editProps) => pick(editProps, keys(CommunityIpfsSchema.shape)))
        );
        Object.assign(community, remainingEditProps);
    }

    // The update trigger was consumed at the start of this cycle in updateCommunityIpnsIfNeeded, so a
    // write that landed during the publish keeps it set for the next cycle.
    try {
        const ipnsRecord = await getIpnsRecordInLocalKuboNode(kuboRpcClient, community.signer.address);

        await community._dbHandler.keyvSet(STORAGE_KEYS[STORAGE_KEYS.LAST_IPNS_RECORD], cborg.encode(ipnsRecord));
    } catch (e) {
        // Not fatal: the next publish still goes out (see publishIpnsRecordContinuingStoredSequence). But until a
        // later refresh succeeds the DB holds an older sequence than kubo, and that is the sequence a move to
        // another kubo node would continue from (issue #553).
        log.error(
            "_resolveIpnsAndLogIfPotentialProblematicSequence: Failed to store the published IPNS record in the community DB, its stored sequence is now behind",
            e
        );
    }

    community._combinedHashOfPendingCommentsCids = newModQueue?.combinedHashOfCids || sha256("");

    log.trace(
        "_resolveIpnsAndLogIfPotentialProblematicSequence: Updated combined hash of pending comments to",
        community._combinedHashOfPendingCommentsCids
    );

    // built inside the write transaction, so it keeps an edit stored meanwhile (see updateDbInternalState)
    await community._updateDbInternalState(() => community.toJSONInternalAfterFirstUpdate());

    community._changeStateEmitEventEmitStateChangeEvent({
        newStartedState: "succeeded",
        event: { name: "update", args: [community] }
    });
}

// Recalculates every CommentUpdate this cycle owes and streams the posts' files into MFS slice by slice,
// keeping nothing but the cids: a slice's rows are written and dropped before the next one is calculated,
// so the cycle's memory no longer grows with the board (issue #355). Returns the cid of every comment it
// updated, which the record build marks as published.
export async function updateCommentsAndWritePostUpdates(community: LocalCommunity): Promise<string[]> {
    // No MFS-timeout recovery branch here on purpose. Until kubo 0.43.0 an MFS timeout meant the
    // daemon was permanently wedged (ipfs/kubo#10842), so we nuked /<address> and forced a full
    // republish. 0.43.0 both removes the wedge and makes a timeout an ordinary, recoverable event:
    // GC and in-flight MFS writes now hold each other off, so "a single write can pause for the
    // length of a GC and, with a short client timeout, look like it timed out and then succeed on
    // retry". Nuking a community's whole postUpdates tree over that would turn a few seconds of
    // contention into a full republish. Let the error propagate and let the retries do their job.
    const cidsUpdatedInThisCycle: string[] = [];
    let postRowsSeen = 0;
    // Scalable format (issue #778): every update goes to one folder, slice by slice, and the post sorts are written last
    const scalable = scalableRecordsOf(community);
    if (scalable) {
        await updateCommentsThatNeedToBeUpdated(community, (rows) => {
            for (const row of rows) cidsUpdatedInThisCycle.push(row.newCommentUpdate.cid);
        });
        if (await scalable.writeFolder({ last: true })) community._communityUpdateTrigger = true;
        return cidsUpdatedInThisCycle;
    }
    await updateCommentsThatNeedToBeUpdated(community, async (rows) => {
        for (const row of rows) cidsUpdatedInThisCycle.push(row.newCommentUpdate.cid);
        const postRows = rows.filter(
            (row): row is CommentUpdateToWriteToDbAndPublishToIpfs & { localMfsPath: string } => typeof row.localMfsPath === "string"
        );
        if (postRows.length === 0) return;
        postRowsSeen += postRows.length;
        await writePostUpdatesToMfs(community, postRows);
    });
    if (cidsUpdatedInThisCycle.length > 0 && postRowsSeen === 0) throw Error(NO_POST_UPDATES_TO_PUBLISH_ERROR);
    return cidsUpdatedInThisCycle;
}

export async function updateCommunityIpnsIfNeeded(community: LocalCommunity, cidsUpdatedInThisCycle: string[]) {
    const log = community._log;

    community._calculateLatestUpdateTrigger();

    if (!community._communityUpdateTrigger) return; // No reason to update

    // Consume the trigger BEFORE the record's DB snapshot below, not after the publish. A write that
    // lands while this cycle is in flight (a vote, a comment edit, a mod-queue comment, a moderation)
    // is not in the record being built; it sets the trigger again and that must survive into the
    // next cycle. Clearing at the end of the cycle swallowed it, and the loop's wake-up check does
    // not look at votes or edits, so the write waited a full publishInterval. A failed cycle re-arms
    // the trigger below so the loop retries on its next pass, as it did when the clear came last.
    community._communityUpdateTrigger = false;
    // Stamped before the record's DB snapshot below: a purge that lands after this point may
    // reference the record this cycle publishes, and unpinStaleCids uses the stamp to keep the
    // pending-purge flush armed for the next cycle in that case (issue #336).
    const cycleStartedAtMs = Date.now();
    try {
        const build = await calculateNextCommunityRecord(community, cidsUpdatedInThisCycle, log);
        const newCommunityRecord = await validateAndSignCommunityRecord(community, build);
        await publishCommunityRecordToIpns(community, build, newCommunityRecord, cycleStartedAtMs);
    } catch (e) {
        community._communityUpdateTrigger = true;
        throw e;
    }
}

// A cycle that takes longer than the publish interval means the community publishes later than it is set to. It is
// logged with the time each step took, slowest first, so the step to look at is named without a profiler (issue #576).
// The times are wall time: a step that waits on Kubo counts its wait. Whether the main thread was blocked is reported
// separately (see event-loop-watch.ts).
export function slowCycleReport({
    cycleMs,
    slowAfterMs,
    phasesMs
}: {
    cycleMs: number;
    slowAfterMs: number;
    phasesMs: Record<string, number>;
}): string | undefined {
    if (cycleMs <= slowAfterMs) return undefined;
    const phases = Object.entries(phasesMs)
        .filter(([, ms]) => ms > 0)
        .sort(([, a], [, b]) => b - a)
        .map(([phase, ms]) => `${phase} ${ms}ms`);
    return `took ${Math.round(cycleMs)}ms, longer than the publish interval of ${slowAfterMs}ms: ${phases.join(", ")}`;
}

function reportCycleIfSlow({
    community,
    cycleMs,
    phasesMs,
    log
}: {
    community: LocalCommunity;
    cycleMs: number;
    phasesMs: Record<string, number>;
    log: Logger;
}) {
    const report = slowCycleReport({ cycleMs, slowAfterMs: community._pkc.publishInterval, phasesMs });
    if (report) log.error(`reportCycleIfSlow: A publish cycle of community`, community.address, report);
}

export async function syncIpnsWithDb(community: LocalCommunity) {
    const log = community._log;

    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
    const cycleStartedAtMs = performance.now();
    const phasesMs: Record<string, number> = {};
    const timed = async <T>(phase: string, run: () => Promise<T>): Promise<T> => {
        const phaseStartedAtMs = performance.now();
        try {
            return await run();
        } finally {
            phasesMs[phase] = Math.round(performance.now() - phaseStartedAtMs);
        }
    };
    try {
        await timed("unpinPinsLeftUnreferenced", () => unpinPinsLeftUnreferenced(community));
        await timed("listenToIncomingRequests", () => community._listenToIncomingRequests());
        await timed("providePubsubTopicRoutingCids", () => providePubsubTopicRoutingCidsIfNeeded(community));
        await timed("adjustPostUpdatesBuckets", () => adjustPostUpdatesBucketsIfNeeded(community));
        community._setStartedStateWithEmission("publishing-ipns");
        community._clientsManager.updateKuboRpcState("publishing-ipns", kuboRpc.url);
        await timed("purgeDisapprovedComments", () => purgeDisapprovedCommentsOlderThan(community));
        // Before any CommentUpdate or page is generated, so a package replaced in the registry applies to this cycle
        await timed("syncWithRegistries", () => syncWithRegistries(community));
        const cidsUpdatedInThisCycle = await timed("updateCommentsAndWritePostUpdates", () => updateCommentsAndWritePostUpdates(community));
        // The record's postUpdates cids are stat'd from MFS, so a path still queued here (e.g. a purge
        // whose own MFS cleanup failed) would keep the purged CommentUpdate in the published record.
        // writePostUpdatesToMfs drains the queue only on cycles that write a post, so drain it on
        // every cycle. A failure throws before the update trigger is consumed, so the next pass
        // retries (issue #420).
        if (community._mfsPathsToRemove.size > 0) await timed("rmUnneededMfsPaths", () => rmUnneededMfsPaths(community));
        requireCommunityUpdateIfModQueueChanged(community);
        await timed("updateCommunityIpns", () => updateCommunityIpnsIfNeeded(community, cidsUpdatedInThisCycle));
        await timed("cleanUpIpfsRepo", () => cleanUpIpfsRepoIfDue(community));
        reportCycleIfSlow({ community, cycleMs: performance.now() - cycleStartedAtMs, phasesMs, log });
    } catch (caught) {
        reportCycleIfSlow({ community, cycleMs: performance.now() - cycleStartedAtMs, phasesMs, log });
        // A request to Kubo that failed at the connection is a blip the next cycle tries again, not a failure of the
        // community: the error says so, and whoever follows the community keeps following it (issue #584)
        const kuboRpcOrigin = kuboRpcOriginOfConnectionFailure(caught);
        const e =
            kuboRpcOrigin === undefined
                ? caught
                : new PKCError("ERR_KUBO_RPC_CONNECTION_FAILED", {
                      retriableError: true,
                      kuboRpcUrl: kuboRpc.url,
                      kuboRpcOrigin,
                      error: caught
                  });
        //@ts-expect-error
        e.details = { ...e.details, communityAddress: community.address };
        const errorTyped = <Error>e;
        community._setStartedStateWithEmission(kuboRpcOrigin === undefined ? "failed" : "waiting-retry");
        community._clientsManager.updateKuboRpcState("stopped", kuboRpc.url);

        log.error(
            `sync: Failed to sync community`,
            community.address,
            `due to error,`,
            errorTyped,
            "Error.message",
            errorTyped.message,
            "Error keys",
            Object.keys(errorTyped)
        );

        throw e;
    }
}
