// The steps of a publish cycle that find work because time passed, with no write in between (issue #643).
//
// A started community used to run a cycle every publishInterval whatever happened, so these steps were looked at
// every 20 seconds and nobody had to know when each one would next have something to do. A loop that sleeps until
// something is due has to know exactly that. Each test here pins the second at which a step goes from "nothing to
// do" to "work": one second before it the step finds nothing, at it the step finds its work, and nothing was written
// between the two. The due time the loop gets for a step (the queryNext...At methods) must be that second, and
// undefined for a community in which the step can never have work without a write.
//
// They run against a real community DB (in memory) with the clock set by hand.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { nextTimeDrivenStepDueAtMs } from "../../../dist/node/runtime/node/community/local-community/between-cycles.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import Logger from "@pkcprotocol/pkc-logger";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { CommentsTableRowInsert, CommentUpdatesTableRowInsert } from "../../../dist/node/publications/comment/types.js";

// DbHandler logs through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:time-driven-steps" });

const POST_UPDATES_BUCKETS = [86400, 604800, 2592000, 3153600000];
const T0 = 1_800_000_000; // seconds: when the comments of each test were published

type ReplySort = { maxAgeSeconds?: number; flat: boolean; pinnedFirst: boolean };

// DbHandler is a Node-only class with no RPC counterpart: an RPC client never holds one
describeSkipIfRpc("publish cycle steps that become due with time alone (issue #643)", () => {
    let dbHandler: DbHandler;
    let communityAddress: string;
    let replySorts: ReplySort[];
    let cidCounter = 0;
    const nextCid = () => `QmTimeDriven${(cidCounter++).toString().padStart(4, "0")}`;
    const setClock = (seconds: number) => vi.setSystemTime(seconds * 1000);

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        setClock(T0);
        replySorts = [];
        // No "." in it, so the community is addressed by key and its comments pass the community identity rule (issue #401)
        communityAddress = `time-driven-${Math.random().toString(36).slice(2)}`;
        const fakeCommunity = {
            _log: testLog,
            address: communityAddress,
            _pkc: { noData: true },
            get _pageSorts() {
                return { replies: replySorts };
            }
        };
        dbHandler = new DbHandler(fakeCommunity as unknown as DbHandler["_community"]);
        await dbHandler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
        await dbHandler.createOrMigrateTablesIfNeeded();
    });

    afterEach(() => {
        dbHandler.destoryConnection();
        vi.useRealTimers();
    });

    const insertComment = ({ timestamp, parent }: { timestamp: number; parent?: { cid: string; postCid: string; depth: number } }) => {
        const cid = nextCid();
        const depth = parent ? parent.depth + 1 : 0;
        const postCid = parent ? parent.postCid : cid;
        dbHandler.insertComments([
            {
                cid,
                authorSignerAddress: `12D3KooAuthor${cid}`,
                author: { address: `12D3KooAuthor${cid}` },
                content: `content-${cid}`,
                title: depth === 0 ? `title-${cid}` : undefined,
                communityPublicKey: communityAddress,
                timestamp,
                depth,
                postCid,
                parentCid: parent ? parent.cid : null,
                signature: { type: "ed25519", signature: "sig", publicKey: "pk", signedPropertyNames: [] },
                protocolVersion: "1.0.0",
                pendingApproval: null,
                insertedAt: timestamp
            } as unknown as CommentsTableRowInsert
        ]);
        return { cid, postCid, depth, timestamp };
    };

    // A CommentUpdate that has been written to MFS, so nothing but time can flag its comment again
    const insertPublishedCommentUpdate = (
        comment: { cid: string; timestamp: number },
        {
            updatedAt,
            postUpdatesBucket = null,
            approved = null,
            onlyReply,
            replyCount = onlyReply ? 1 : 0
        }: {
            updatedAt: number;
            postUpdatesBucket?: number | null;
            approved?: number | null;
            // its last reply, and how many it has: what its counts must say, or the comment is flagged for that
            onlyReply?: { cid: string; timestamp: number };
            replyCount?: number;
        }
    ) => {
        dbHandler.upsertCommentUpdates([
            {
                cid: comment.cid,
                upvoteCount: 0,
                downvoteCount: 0,
                replyCount,
                childCount: replyCount,
                updatedAt,
                protocolVersion: "1.0.0",
                signature: "sig",
                author: { community: { firstCommentTimestamp: comment.timestamp, lastCommentCid: comment.cid } },
                replies: null,
                lastChildCid: onlyReply?.cid ?? null,
                lastReplyTimestamp: onlyReply?.timestamp ?? null,
                postUpdatesBucket,
                removed: null,
                approved,
                edit: null,
                publishedToPostUpdatesMFS: 1,
                insertedAt: updatedAt
            } as unknown as CommentUpdatesTableRowInsert
        ]);
    };

    describe("purge of disapproved comments (settings.purgeDisapprovedCommentsOlderThan)", () => {
        const RETENTION_S = 3600;

        it("purges a disapproved comment at the second its retention has passed, and not one second before", () => {
            const disapprovedAt = T0 + 100;
            const comment = insertComment({ timestamp: T0 });
            insertPublishedCommentUpdate(comment, { updatedAt: disapprovedAt, postUpdatesBucket: POST_UPDATES_BUCKETS[0], approved: 0 });

            const dueAt = disapprovedAt + RETENTION_S;
            expect(dbHandler.queryNextDisapprovedCommentPurgeAt(RETENTION_S)).to.equal(dueAt);
            setClock(dueAt - 1);
            expect(dbHandler.purgeDisapprovedCommentsOlderThan(RETENTION_S) ?? []).to.have.length(0);
            setClock(dueAt);
            expect((dbHandler.purgeDisapprovedCommentsOlderThan(RETENTION_S) ?? []).map((purged) => purged.cid)).to.deep.equal([
                comment.cid
            ]);
        });

        it("finds nothing at any time in a community with no disapproved comment", () => {
            const comment = insertComment({ timestamp: T0 });
            insertPublishedCommentUpdate(comment, { updatedAt: T0, postUpdatesBucket: POST_UPDATES_BUCKETS[0] });
            expect(dbHandler.queryNextDisapprovedCommentPurgeAt(RETENTION_S)).to.equal(undefined);
            setClock(T0 + 100 * 365 * 86400);
            expect(dbHandler.purgeDisapprovedCommentsOlderThan(RETENTION_S) ?? []).to.have.length(0);
        });
    });

    describe("posts moving to the next postUpdates bucket", () => {
        for (let index = 0; index < POST_UPDATES_BUCKETS.length - 1; index++) {
            const bucket = POST_UPDATES_BUCKETS[index];
            const nextBucket = POST_UPDATES_BUCKETS[index + 1];
            it(`a post in the ${bucket}s bucket is outdated one second after it is ${bucket}s old, and not before`, () => {
                const post = insertComment({ timestamp: T0 });
                insertPublishedCommentUpdate(post, { updatedAt: T0, postUpdatesBucket: bucket });

                // a post exactly as old as its bucket still belongs to it
                const dueAt = T0 + bucket + 1;
                expect(dbHandler.queryNextPostUpdatesBucketChangeAt([...POST_UPDATES_BUCKETS])).to.equal(dueAt);
                setClock(dueAt - 1);
                expect(dbHandler.queryPostsWithOutdatedBuckets([...POST_UPDATES_BUCKETS])).to.have.length(0);
                setClock(dueAt);
                const outdated = dbHandler.queryPostsWithOutdatedBuckets([...POST_UPDATES_BUCKETS]);
                expect(outdated.map((row) => ({ cid: row.cid, currentBucket: row.currentBucket, newBucket: row.newBucket }))).to.deep.equal(
                    [{ cid: post.cid, currentBucket: bucket, newBucket: nextBucket }]
                );
            });
        }

        it("a post in the last bucket is never outdated", () => {
            const lastBucket = POST_UPDATES_BUCKETS[POST_UPDATES_BUCKETS.length - 1];
            const post = insertComment({ timestamp: T0 });
            insertPublishedCommentUpdate(post, { updatedAt: T0, postUpdatesBucket: lastBucket });
            expect(dbHandler.queryNextPostUpdatesBucketChangeAt([...POST_UPDATES_BUCKETS])).to.equal(undefined);
            setClock(T0 + lastBucket * 2);
            expect(dbHandler.queryPostsWithOutdatedBuckets([...POST_UPDATES_BUCKETS])).to.have.length(0);
        });
    });

    describe("replies leaving the window of a time-windowed reply sort", () => {
        const WINDOW_S = 86400;
        const flagged = () => dbHandler.queryCommentsToBeUpdated().map((comment) => comment.cid);

        // A post whose CommentUpdate was generated while its reply was inside the window: its reply pages have the reply
        const postWithReplyInsideWindow = ({ replyAgeAtGeneration }: { replyAgeAtGeneration: number }) => {
            const generatedAt = T0 + 1000;
            const post = insertComment({ timestamp: T0 });
            const reply = insertComment({ timestamp: generatedAt - replyAgeAtGeneration, parent: post });
            insertPublishedCommentUpdate(reply, { updatedAt: generatedAt });
            insertPublishedCommentUpdate(post, { updatedAt: generatedAt, postUpdatesBucket: POST_UPDATES_BUCKETS[0], onlyReply: reply });
            return { post, reply, generatedAt };
        };

        for (const flat of [false, true])
            it(`flags the post one second after its reply is older than the window, and not before (${flat ? "flat" : "nested"} sort)`, () => {
                replySorts = [{ maxAgeSeconds: WINDOW_S, flat, pinnedFirst: false }];
                const { post, reply } = postWithReplyInsideWindow({ replyAgeAtGeneration: 500 });

                // a reply exactly as old as the window is still inside it
                const dueAt = reply.timestamp + WINDOW_S + 1;
                expect(dbHandler.queryNextWindowedReplySortChangeAt()).to.equal(dueAt);
                setClock(dueAt - 1);
                expect(flagged()).to.have.length(0);
                expect(dbHandler.queryCidsToBeUpdatedByDepth().size).toBe(0);
                expect(dbHandler.queryHasCommentsToBeUpdated()).toBe(false);
                setClock(dueAt);
                expect(flagged()).to.deep.equal([post.cid]);
                // No write since the checkpoint. The incremental probe and cycle must still run the window checks.
                expect(dbHandler.queryHasCommentsToBeUpdated()).toBe(true);
                expect(dbHandler.queryCidsToBeUpdatedByDepth()).toEqual(new Map([[0, [post.cid]]]));
            });

        it("is due at the earliest reply to leave the shortest window, of several replies and two windows", () => {
            replySorts = [
                { maxAgeSeconds: WINDOW_S * 7, flat: false, pinnedFirst: false },
                { maxAgeSeconds: WINDOW_S, flat: true, pinnedFirst: false }
            ];
            const generatedAt = T0 + 1000;
            const post = insertComment({ timestamp: T0 });
            const older = insertComment({ timestamp: generatedAt - 900, parent: post });
            const newer = insertComment({ timestamp: generatedAt - 100, parent: post });
            insertPublishedCommentUpdate(older, { updatedAt: generatedAt });
            insertPublishedCommentUpdate(newer, { updatedAt: generatedAt });
            insertPublishedCommentUpdate(post, {
                updatedAt: generatedAt,
                postUpdatesBucket: POST_UPDATES_BUCKETS[0],
                onlyReply: newer,
                replyCount: 2
            });

            const dueAt = older.timestamp + WINDOW_S + 1;
            expect(dbHandler.queryNextWindowedReplySortChangeAt()).to.equal(dueAt);
            setClock(dueAt - 1);
            expect(flagged()).to.have.length(0);
            setClock(dueAt);
            expect(flagged()).to.deep.equal([post.cid]);
        });

        it("flags nothing at any time when the community has no time-windowed reply sort", () => {
            replySorts = [{ flat: false, pinnedFirst: false }];
            postWithReplyInsideWindow({ replyAgeAtGeneration: 500 });
            expect(dbHandler.queryNextWindowedReplySortChangeAt()).to.equal(undefined);
            setClock(T0 + 100 * 365 * 86400);
            expect(flagged()).to.have.length(0);
        });

        it("flags nothing for a reply that was already outside the window when the post's update was generated", () => {
            replySorts = [{ maxAgeSeconds: WINDOW_S, flat: false, pinnedFirst: false }];
            postWithReplyInsideWindow({ replyAgeAtGeneration: WINDOW_S + 10 });
            expect(dbHandler.queryNextWindowedReplySortChangeAt()).to.equal(undefined);
            setClock(T0 + 100 * 365 * 86400);
            expect(flagged()).to.have.length(0);
        });
    });

    // Not a step that time gives work to, but one a cycle can leave behind: a publication stored while the cycle was
    // running, after it had read which comments to update, and posts the cycle itself marked to be written again (a
    // postUpdates bucket that MFS lost). Their rows say so in the DB and nothing asks for a record. The cycle every
    // publishInterval used to find them; now the loop asks after each cycle whether any is left.
    describe("comments a cycle left flagged for an update", () => {
        const dueAtMs = (communityUpdateTrigger = false) =>
            nextTimeDrivenStepDueAtMs({
                settings: {},
                postUpdates: undefined,
                _postUpdatesBuckets: POST_UPDATES_BUCKETS,
                _communityUpdateTrigger: communityUpdateTrigger,
                _dbHandler: dbHandler
            } as unknown as LocalCommunity);

        it("nothing is due in a community whose comments all have their CommentUpdate written", () => {
            const post = insertComment({ timestamp: T0 });
            insertPublishedCommentUpdate(post, { updatedAt: T0, postUpdatesBucket: 3153600000 });
            setClock(T0 + 10);
            expect(dbHandler.queryHasCommentsToBeUpdated()).to.equal(false);
            expect(dueAtMs()).to.equal(undefined);
        });

        it("a cycle is due at once for a comment stored with no CommentUpdate yet", () => {
            const post = insertComment({ timestamp: T0 });
            insertPublishedCommentUpdate(post, { updatedAt: T0, postUpdatesBucket: 3153600000 });
            setClock(T0 + 10);
            insertComment({ timestamp: T0 + 10 });
            expect(dbHandler.queryHasCommentsToBeUpdated()).to.equal(true);
            expect(dueAtMs()).to.be.at.most(Date.now());
        });

        it("a cycle is due at once for a post marked to be written to its postUpdates bucket again", () => {
            const post = insertComment({ timestamp: T0 });
            insertPublishedCommentUpdate(post, { updatedAt: T0, postUpdatesBucket: 3153600000 });
            setClock(T0 + 10);
            dbHandler.forceUpdateOnAllCommentsWithCid([post.cid]);
            expect(dbHandler.queryHasCommentsToBeUpdated()).to.equal(true);
            expect(dueAtMs()).to.be.at.most(Date.now());
        });

        it("the DB is not asked when a record was already asked for: the cycle that follows looks for itself", () => {
            insertComment({ timestamp: T0 });
            const query = vi.spyOn(dbHandler, "queryHasCommentsToBeUpdated");
            expect(dueAtMs(true)).to.equal(undefined);
            expect(query).not.toHaveBeenCalled();
        });

        it("asking leaves the comments flagged for the cycle that follows", () => {
            insertComment({ timestamp: T0 });
            expect(dbHandler.queryHasCommentsToBeUpdated()).to.equal(true);
            expect(dbHandler.queryCommentsToBeUpdated()).to.have.length(1);
        });
    });
});
