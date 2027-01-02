import { stringify as deterministicStringify } from "safe-stable-stringify";
import type { Logger } from "@pkcprotocol/pkc-logger";
import pLimit from "p-limit";
import { timestamp } from "../../../../util.js";
import env from "../../../../version.js";
import { calculateInlineRepliesBudget } from "../../util.js";
import { cleanUpBeforePublishing, signCommentUpdate, verifyCommentUpdate } from "../../../../signer/signatures.js";
import { PKCError } from "../../../../pkc-error.js";
import { getAuthorNameFromWire } from "../../../../publications/publication-author.js";
import { allSettledThenThrowFirst, deriveDbReplies } from "../../util.js";
import { commentUpdateToDbRow } from "../comment-update-row.js";
import type {
    CommentsTableRow,
    CommentUpdatesRow,
    CommentUpdatesTableRowInsert,
    CommentUpdateType,
    DbRepliesSortEntry
} from "../../../../publications/comment/types.js";
import type { LocalCommunity } from "../local-community.js";
import { createCommunityAuthorMemo, type CalculatedCommentUpdate, type CommunityAuthorMemo } from "../db-handler.js";
import type { CommentUpdateToWriteToDbAndPublishToIpfs } from "./defaults.js";
import { rmUnneededMfsPaths } from "./cleanup.js";
import { writePostUpdatesToBucket } from "./post-updates-bucket.js";
import { wirePagesFromGeneration } from "../page-generator.js";
import { generatePagesReportingFailedSorts } from "../page-sorts/index.js";
import { scalableRecordsOf } from "./scalable-records.js";

const textEncoder = new TextEncoder();

// A cycle that recalculated any comment must have recalculated at least one post: a reply's update
// dirties its whole ancestry, and only a post has a postUpdates file. A cycle that ends with no post
// file to write is a bug in the flagging query, not an empty cycle.
export const NO_POST_UPDATES_TO_PUBLISH_ERROR = "No comment updates of posts to publish to postUpdates directory. This is a critical bug";

// The topic this community uses for the challenge exchange, ignoring whether the exchange is
// currently enabled. There is no fallback to community.address anymore (issue #229): absence of
// pubsubTopic on the wire means the exchange is disabled, so the address must never stand in for a
// missing topic. community.signer.address is what the init backfill writes, so a community that
// toggles the exchange back on has a topic without needing a DB write first.
export function communityChallengePubsubTopic(community: LocalCommunity): string | undefined {
    return community.pubsubTopic || community.signer?.address;
}

// The topic to actually subscribe/publish on, undefined when settings.disablePubsubChallengeExchange
// turns the community read-only over the network.
export function challengeExchangePubsubTopic(community: LocalCommunity): string | undefined {
    if (community.settings?.disablePubsubChallengeExchange) return undefined;
    return communityChallengePubsubTopic(community);
}

// The MFS directory holding the postUpdates files of one time bucket
export function calculateLocalMfsPathForPostUpdatesBucket(community: LocalCommunity, timestampRange: number) {
    return ["/" + community.address, "postUpdates", timestampRange].join("/");
}

export function calculateLocalMfsPathForCommentUpdate(
    community: LocalCommunity,
    postDbComment: Pick<CommentsTableRow, "cid">,
    timestampRange: number
) {
    return [calculateLocalMfsPathForPostUpdatesBucket(community, timestampRange), postDbComment.cid, "update"].join("/");
}

export async function calculateNewCommentUpdate(opts: {
    community: LocalCommunity;
    comment: CommentsTableRow;
    // Captured BEFORE the batch's queryCommentsToBeUpdated() DB read and used as the row's
    // insertedAt (issue #209). queryCommentsToBeUpdated flags a comment when a publication row
    // satisfies pub.insertedAt >= cu.insertedAt (second granularity), so the stamp must not
    // postdate any publication inserted while this calculation is running — stamping at
    // row-build time (after async page generation + signing) let a publication inserted after
    // the aggregate read compare as "older" forever, wedging it out of the update pipeline.
    // Worst case of the earlier stamp is one redundant recalculation next cycle.
    batchStartTimestamp: number;
    // The update cycle reads these for a whole depth batch at once (issue #352); a caller updating one comment
    // leaves them out and they are read here
    precomputed?: {
        calculated: CalculatedCommentUpdate;
        storedCommentUpdate: Pick<CommentUpdatesRow, "updatedAt" | "postUpdatesBucket" | "replies"> | undefined;
    };
}): Promise<CommentUpdateToWriteToDbAndPublishToIpfs> {
    const { community, comment, batchStartTimestamp, precomputed } = opts;
    const log = community._log;

    // If we're here that means we're gonna calculate the new update and publish it
    log.trace(
        `_calculateNewCommentUpdate: Attempting to calculate new CommentUpdate for comment (${comment.cid}) on community`,
        community.address
    );

    // This comment will have the local new CommentUpdate, which we will publish to IPFS fiels
    // It includes new author.community as well as updated values in CommentUpdate (except for replies field)
    const storedCommentUpdate = precomputed
        ? precomputed.storedCommentUpdate
        : community._dbHandler.queryCommentUpdateTimestampBucketReplies({ cid: comment.cid });
    const calculatedCommentUpdate =
        precomputed?.calculated ??
        community._dbHandler.queryCalculatedCommentUpdate({ comment, authorDomain: getAuthorNameFromWire(comment.author) });
    const currentTimestamp = timestamp();

    const newUpdatedAt =
        typeof storedCommentUpdate?.updatedAt === "number" && storedCommentUpdate.updatedAt >= currentTimestamp
            ? storedCommentUpdate.updatedAt + 1
            : currentTimestamp;
    // The updatedAt values are what a client compares against when it ignores a CommentUpdate as not newer (issue #456)
    log.trace(
        "_calculateNewCommentUpdate: Calculated comment update for comment",
        comment.cid,
        "on community",
        community.address,
        "with reply count",
        calculatedCommentUpdate.replyCount,
        "stored updatedAt",
        storedCommentUpdate?.updatedAt,
        "current timestamp",
        currentTimestamp,
        "new updatedAt",
        newUpdatedAt
    );

    const commentUpdatePriorToSigning: Omit<CommentUpdateType, "signature"> = {
        ...cleanUpBeforePublishing({
            ...calculatedCommentUpdate,
            updatedAt: newUpdatedAt,
            protocolVersion: env.PROTOCOL_VERSION
        })
    };

    const inlineRepliesBudget = calculateInlineRepliesBudget({
        comment,
        commentUpdateWithoutReplies: commentUpdatePriorToSigning
    });
    const adjustedPreloadedRepliesPageSizeBytes = Math.max(inlineRepliesBudget, 1);

    // Scalable format (issue #778): the update carries the comment's own data. The author's totals are a record of
    // their own, no reply is embedded, and a post names the index of each sort of its thread.
    const scalable = scalableRecordsOf(community);
    if (scalable) {
        delete commentUpdatePriorToSigning.author;
        const threadLists = comment.depth === 0 ? scalable.flushThreadAndGetReplies(comment.cid) : undefined;
        if (threadLists) commentUpdatePriorToSigning.replies = threadLists;
    }

    // Which reply sorts are generated and which embed is settings.pages' call (issue #73)
    const generatedRepliesPages = scalable
        ? undefined
        : await generatePagesReportingFailedSorts({
              community,
              log,
              generate: () =>
                  comment.depth === 0
                      ? community._pageGenerator.generatePostPages(comment, adjustedPreloadedRepliesPageSizeBytes)
                      : community._pageGenerator.generateReplyPages(comment, adjustedPreloadedRepliesPageSizeBytes)
          });

    // we have to make sure not clean up submissions of authors by calling cleanUpBeforePublishing
    if (generatedRepliesPages) commentUpdatePriorToSigning.replies = wirePagesFromGeneration(generatedRepliesPages);

    // Extract allPageCids from the generation result (not available for singlePreloadedPage case)
    const allPageCids =
        generatedRepliesPages && !("singlePreloadedPage" in generatedRepliesPages) ? generatedRepliesPages.allPageCids : undefined;

    // The reply pages this generation supersedes are queued for unpin where the row naming them is replaced
    // (DbHandler.upsertCommentUpdates), not here: this cycle can still fail before it stores the row (issue #671)

    const newCommentUpdate: CommentUpdateType = {
        ...commentUpdatePriorToSigning,
        signature: await signCommentUpdate({ update: commentUpdatePriorToSigning, signer: community.signer, log: community._log })
    };

    await validateCommentUpdateSignature(community, newCommentUpdate, comment, log);

    const newPostUpdateBucket =
        comment.depth === 0 ? community._postUpdatesBuckets.find((bucket) => timestamp() - bucket <= comment.timestamp) : undefined;
    const newLocalMfsPath =
        typeof newPostUpdateBucket === "number"
            ? calculateLocalMfsPathForCommentUpdate(community, comment, newPostUpdateBucket)
            : undefined;

    if (
        storedCommentUpdate?.postUpdatesBucket &&
        newLocalMfsPath &&
        newPostUpdateBucket &&
        storedCommentUpdate.postUpdatesBucket !== newPostUpdateBucket
    ) {
        const oldPostUpdates = calculateLocalMfsPathForCommentUpdate(community, comment, storedCommentUpdate.postUpdatesBucket).replace(
            "/update",
            ""
        );
        community._mfsPathsToRemove.add(oldPostUpdates);
    }
    // commentUpdateToDbRow moves the keys CommentUpdateSchema does not know (a challenge's commentUpdate extras) into extraProps,
    // so the page entry rebuilt from this row is the record signed above (issue #572)
    const newCommentUpdateDbRecord = commentUpdateToDbRow({
        update: newCommentUpdate,
        dbOnlyFields: {
            // Store CID refs instead of full inline page data — see deriveDbReplies()
            replies: deriveDbReplies({
                replies: newCommentUpdate.replies,
                allPageCids,
                flatSortNames: generatedRepliesPages?.flatSortNames
            }),
            postUpdatesBucket: newPostUpdateBucket,
            publishedToPostUpdatesMFS: false,
            insertedAt: batchStartTimestamp
        }
    });
    return {
        newCommentUpdate,
        newCommentUpdateToWriteToDb: newCommentUpdateDbRecord,
        localMfsPath: newLocalMfsPath,
        pendingApproval: comment.pendingApproval
    };
}

export async function validateCommentUpdateSignature(
    community: LocalCommunity,
    newCommentUpdate: CommentUpdateType,
    comment: CommentsTableRow,
    log: Logger
) {
    // This function should be deleted at some point, once the protocol ossifies
    const verificationOpts = {
        update: newCommentUpdate,
        resolveAuthorNames: false,
        clientsManager: community._clientsManager,
        community,
        comment,
        validatePages: community._pkc.validatePages,
        validateUpdateSignature: true,
        log: community._log
    };
    const validation = await verifyCommentUpdate(verificationOpts);
    if (!validation.valid) {
        log.error(
            `_calculateNewCommentUpdate: CommentUpdate (${comment.cid}) signature is invalid due to (${validation.reason}). This is a critical error`
        );
        throw new PKCError("ERR_COMMENT_UPDATE_SIGNATURE_IS_INVALID", { validation, verificationOpts });
    }
}

// How many comments of a depth are calculated, signed and upserted before the next slice starts.
const COMMENT_UPDATE_SLICE_SIZE = 2000;

export async function updateCommentsThatNeedToBeUpdated(community: LocalCommunity): Promise<CommentUpdateToWriteToDbAndPublishToIpfs[]>;
export async function updateCommentsThatNeedToBeUpdated(
    community: LocalCommunity,
    onCommentUpdatesWritten: (rows: CommentUpdateToWriteToDbAndPublishToIpfs[]) => void | Promise<void>
): Promise<void>;
export async function updateCommentsThatNeedToBeUpdated(
    community: LocalCommunity,
    // Called with each slice of rows as soon as they are written to the DB, deepest depth first. A caller
    // that passes it decides what to keep and nothing is accumulated here, which is how the publish cycle
    // avoids holding every comment's whole CommentUpdate (the inline reply pages are the bulk of a row)
    // from the first slice until the record is published: it writes the slice's posts to MFS and keeps
    // their cids. A caller that wants every row, such as a test walking a small board, omits it.
    onCommentUpdatesWritten?: (rows: CommentUpdateToWriteToDbAndPublishToIpfs[]) => void | Promise<void>
): Promise<CommentUpdateToWriteToDbAndPublishToIpfs[] | void> {
    const log = community._log;

    // Must be captured before the flag query below reads the DB — see the batchStartTimestamp
    // param of calculateNewCommentUpdate (issue #209).
    const batchStartTimestamp = timestamp();

    // Which comments to update, as one cid per comment grouped by depth and nothing else: at 3.1M comments
    // the full rows were 2.7 GB of heap before the first CommentUpdate was calculated (issue #355). Each
    // slice below loads its own rows.
    // Scalable format (issue #778): the comments to update were queued as their publications were written
    const scalable = scalableRecordsOf(community);
    const cidsByDepth = scalable ? scalable.takeQueuedCidsByDepth() : community._dbHandler.queryCidsToBeUpdatedByDepth();
    let commentsToUpdateCount = 0;
    for (const cids of cidsByDepth.values()) commentsToUpdateCount += cids.length;

    if (commentsToUpdateCount === 0) return onCommentUpdatesWritten ? undefined : [];

    community._communityUpdateTrigger = true;
    log(
        `_updateCommentsThatNeedToBeUpdated: Will update ${commentsToUpdateCount} comments in this update loop for community (${community.address})`
    );

    // Deepest depth first across the whole board: a comment's counts, last reply and reply pages read its children's
    // CommentUpdates, so every child is calculated and written before any parent. Within a depth the fields of every
    // comment are read in one batched pass (issue #352) and the author aggregates are memoised for the cycle (the
    // memo starts over after any publication write, so a vote stored mid-cycle never meets a stale score), then the
    // reply pages, signing and the depth's single upsert follow.
    const depthsDeepestFirst = [...cidsByDepth.keys()].sort((a, b) => b - a);
    const authorMemo: CommunityAuthorMemo = createCommunityAuthorMemo();
    const allCommentUpdateRows: CommentUpdateToWriteToDbAndPublishToIpfs[] | undefined = onCommentUpdatesWritten ? undefined : [];
    const limit = pLimit(50);
    for (const depth of depthsDeepestFirst) {
        const cidsAtDepth = cidsByDepth.get(depth)!;
        // A depth is calculated in slices so a consumer can take each one and let it go: a board's posts
        // are one depth, and holding all of their CommentUpdates at once is what made the cycle's memory
        // grow with the board (issue #355). The slice is large enough that the per-depth batched reads of
        // issue #352 still pay for themselves — at 500 the phase cost 28% more, at 2000 it is unchanged.
        for (let index = 0; index < cidsAtDepth.length; index += COMMENT_UPDATE_SLICE_SIZE) {
            // A comment purged (storeCommentModeration) since the flag query ran has no row any more and
            // is simply not part of the slice, the same as a purge before the query.
            const slice = community._dbHandler.queryCommentsByCids(cidsAtDepth.slice(index, index + COMMENT_UPDATE_SLICE_SIZE));
            if (slice.length === 0) continue;
            const calculated = community._dbHandler.queryCalculatedCommentUpdates({ comments: slice, authorMemo });
            const stored = community._dbHandler.queryCommentUpdateTimestampBucketRepliesByCids(slice.map((comment) => comment.cid));
            // every post of the slice settles before a failure leaves: a page add still running would pin after cleanup
            const sliceResults = await allSettledThenThrowFirst(
                slice.map((comment) =>
                    limit(() =>
                        calculateNewCommentUpdate({
                            community,
                            comment,
                            batchStartTimestamp,
                            precomputed: { calculated: calculated.get(comment.cid)!, storedCommentUpdate: stored.get(comment.cid) }
                        })
                    )
                )
            );
            community._dbHandler.upsertCommentUpdates(sliceResults.map((result) => result.newCommentUpdateToWriteToDb));
            if (scalable) {
                slice.forEach((comment, i) => {
                    scalable.noteCommentUpdateWritten({
                        comment,
                        update: sliceResults[i].newCommentUpdate,
                        bucket: sliceResults[i].newCommentUpdateToWriteToDb.postUpdatesBucket ?? undefined,
                        bucketBefore: stored.get(comment.cid)?.postUpdatesBucket ?? undefined
                    });
                    // the totals of an author change with their own comments and the votes on them, not with replies under them
                    if (scalable.isDirectlyQueued(comment.cid)) scalable.noteAuthorToWrite(comment);
                });
                // each slice goes to the folder before the next is calculated: a cycle over a whole board holds one slice
                await scalable.writeFolder({ last: false });
            }
            if (onCommentUpdatesWritten) await onCommentUpdatesWritten(sliceResults);
            else allCommentUpdateRows!.push(...sliceResults);
        }
    }
    return allCommentUpdateRows;
}

// Writes one slice of a cycle's post CommentUpdates into the postUpdates MFS directory: the purge
// filter, the writes, the directory flush and the post-write purge re-check. Split out of
// syncPostUpdatesWithIpfs so the publish cycle can hand each slice over as it is calculated and then
// drop it, instead of holding every post's CommentUpdate (its inline reply page is the bulk of a row)
// until the whole board has been recalculated (issue #355). Marking the comments as published stays
// with the caller: it happens once, for the posts and the replies together, when the cycle's writes
// are done. Returns how many files were written.
export async function writePostUpdatesToMfs(
    community: LocalCommunity,
    postCommentUpdateRows: (CommentUpdateToWriteToDbAndPublishToIpfs & { localMfsPath: string })[]
): Promise<number> {
    const log = community._log;

    const postUpdatesDirectory = `/${community.address}`;

    // Drop post updates whose comment was purged after this sync cycle captured it. A concurrent
    // purge (storeCommentModeration) deletes the comment from the DB and removes its postUpdates MFS
    // entry; writing the captured update back here would resurrect the purged post in postUpdates, and
    // since it is gone from the DB nothing would ever clean it up again. See pkc-js issue #142.
    const liveCommentUpdates = postCommentUpdateRows.filter((row) => community._dbHandler.commentExistsInDb(row.newCommentUpdate.cid));
    const purgedMidSyncCount = postCommentUpdateRows.length - liveCommentUpdates.length;
    if (purgedMidSyncCount > 0)
        log(
            `_syncPostUpdatesFilesystemWithIpfs: Skipping ${purgedMidSyncCount} post CommentUpdate(s) for community ${community.address} whose comment was purged mid-sync`
        );

    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
    await rmUnneededMfsPaths(community);

    const rowsByBucketPath = new Map<string, typeof liveCommentUpdates>();
    for (const row of liveCommentUpdates) {
        const bucket = row.newCommentUpdateToWriteToDb.postUpdatesBucket;
        if (typeof bucket !== "number") throw Error(`Post ${row.newCommentUpdate.cid} has a postUpdates MFS path but no bucket`); // the path is derived from the bucket
        const bucketPath = calculateLocalMfsPathForPostUpdatesBucket(community, bucket);
        const bucketRows = rowsByBucketPath.get(bucketPath);
        if (bucketRows) bucketRows.push(row);
        else rowsByBucketPath.set(bucketPath, [row]);
    }

    // Each bucket is swapped whole, and a swap carries over the entries the bucket had when it was read.
    // An entry removed from the live bucket between that read and the swap is back afterwards, so every
    // removal that was queued or started while the buckets were being swapped is noted, and repeated below.
    const mfsPathsRemovedDuringWrites = new Set(community._mfsPathsToRemove);
    community._mfsPathRemovalWatchers.add(mfsPathsRemovedDuringWrites);
    try {
        for (const [bucketPath, rows] of rowsByBucketPath)
            await writePostUpdatesToBucket({
                community,
                bucketPath,
                posts: rows.map((row) => ({
                    postCid: row.newCommentUpdate.cid,
                    updateFileBytes: textEncoder.encode(deterministicStringify(row.newCommentUpdate))
                }))
            });
    } finally {
        community._mfsPathRemovalWatchers.delete(mfsPathsRemovedDuringWrites);
    }

    // The filter above still leaves a window: a purge landing between it and the writes has already
    // run its own MFS cleanup, so the write resurrects the purged post's update file with nothing
    // left to remove it (the comment is gone from the DB and _mfsPathsToRemove is drained). A purge
    // always deletes from the DB before removing MFS paths, so any purge whose rm preceded one of
    // the writes is visible to this re-check. If the rm here fails the paths stay queued in
    // _mfsPathsToRemove and the rmUnneededMfsPaths call above retries them next sync. See issue #304.
    const writtenMfsPaths = new Set(
        liveCommentUpdates.filter((row) => community._dbHandler.commentExistsInDb(row.newCommentUpdate.cid)).map((row) => row.localMfsPath)
    );
    const swappedBucketPaths = [...rowsByBucketPath.keys()];
    const mfsPathsPurgedDuringWrites = [
        ...liveCommentUpdates
            .filter((row) => !community._dbHandler.commentExistsInDb(row.newCommentUpdate.cid))
            .map((row) => row.localMfsPath),
        // Removals from a bucket that was swapped meanwhile, other than a path this slice has just written
        // for a post that is still there. The post's whole entry goes, as the swap brought all of it back.
        ...[...mfsPathsRemovedDuringWrites]
            .filter(
                (mfsPath) =>
                    swappedBucketPaths.some((bucketPath) => mfsPath.startsWith(`${bucketPath}/`)) &&
                    !writtenMfsPaths.has(mfsPath) &&
                    !writtenMfsPaths.has(`${mfsPath}/update`)
            )
            .map((mfsPath) => mfsPath.replace(/\/update$/, ""))
    ];
    if (mfsPathsPurgedDuringWrites.length > 0) {
        log(
            `_syncPostUpdatesFilesystemWithIpfs: ${mfsPathsPurgedDuringWrites.length} post CommentUpdate(s) of community ${community.address} were purged during the MFS writes. Removing their MFS entries`
        );
        for (const mfsPath of mfsPathsPurgedDuringWrites) community._mfsPathsToRemove.add(mfsPath);
        await rmUnneededMfsPaths(community);
    }
    // Every swap has flushed already: this is for the folder's cid in the log line below
    const postUpdatesDirectoryCid = liveCommentUpdates.length > 0 ? await kuboRpc._client.files.flush(postUpdatesDirectory) : undefined;

    log(
        "_syncPostUpdatesFilesystemWithIpfs: Community",
        community.address,
        "Synced",
        liveCommentUpdates.length,
        "post CommentUpdates",
        "with MFS postUpdates directory",
        postUpdatesDirectoryCid?.toString()
    );
    return liveCommentUpdates.length;
}

// One cycle's worth of post CommentUpdates in one call: what the publish cycle did before it started
// streaming them (issue #355), and what a caller holding a whole cycle's rows still wants.
export async function syncPostUpdatesWithIpfs(
    community: LocalCommunity,
    commentUpdateRowsToPublishToIpfs: CommentUpdateToWriteToDbAndPublishToIpfs[],
    // The cid of every comment this cycle updated, posts and replies alike: all of them are marked as
    // published once the posts' files are in MFS, and only the posts have a file to write. Defaults to
    // the given rows' own cids.
    cidsUpdatedInThisCycle: string[] = commentUpdateRowsToPublishToIpfs.map((row) => row.newCommentUpdate.cid)
) {
    const postCommentUpdateRows = commentUpdateRowsToPublishToIpfs.filter(
        (row): row is CommentUpdateToWriteToDbAndPublishToIpfs & { localMfsPath: string } => typeof row.localMfsPath === "string"
    );

    if (postCommentUpdateRows.length === 0) throw Error(NO_POST_UPDATES_TO_PUBLISH_ERROR);

    await writePostUpdatesToMfs(community, postCommentUpdateRows);
    community._dbHandler.markCommentsAsPublishedToPostUpdates(cidsUpdatedInThisCycle);
}

export async function adjustPostUpdatesBucketsIfNeeded(community: LocalCommunity) {
    // Scalable format (issue #778): both queries below read every post. A CPU profile of a stream of publications
    // showed them to be a fifth of the host's CPU when run every cycle, so they run when a post is due to change
    // bucket and at most once a minute. PROVISIONAL: a post may sit in its old bucket up to a minute longer.
    const scalable = scalableRecordsOf(community);
    if (scalable) {
        if (!scalable.postBucketsCheckDue()) return;
        for (const post of community._dbHandler.queryPostsWithOutdatedBuckets(community._postUpdatesBuckets))
            scalable.enqueueCommentAndAncestors(post.cid);
        scalable.notePostBucketsChecked(community._dbHandler.queryNextPostUpdatesBucketChangeAt(community._postUpdatesBuckets));
        return;
    }
    if (!community.postUpdates) return;
    // Look for posts whose buckets should be changed

    const log = community._log;
    const postsWithOutdatedPostUpdateBucket = community._dbHandler.queryPostsWithOutdatedBuckets(community._postUpdatesBuckets);
    if (postsWithOutdatedPostUpdateBucket.length === 0) return;

    community._dbHandler.forceUpdateOnAllCommentsWithCid(postsWithOutdatedPostUpdateBucket.map((post) => post.cid));

    log(
        `_adjustPostUpdatesBucketsIfNeeded: Found ${postsWithOutdatedPostUpdateBucket.length} posts with outdated buckets and forced their updates`
    );
}
