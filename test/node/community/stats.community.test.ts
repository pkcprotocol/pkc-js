import assert from "assert";
import Logger from "@pkcprotocol/pkc-logger";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { TIMEFRAMES_TO_SECONDS } from "../../../dist/node/pages/util.js";
import { describe, it, beforeEach, afterEach } from "vitest";
import type { CommunityStats } from "../../../dist/node/community/types.js";
import type {
    CommentsTableRow,
    CommentsTableRowInsert,
    CommentUpdatesTableRowInsert
} from "../../../dist/node/publications/comment/types.js";
import type { VotesTableRowInsert } from "../../../dist/node/publications/vote/types.js";
import signers from "../../fixtures/signers.js";

// DbHandler and the community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:stats" });

const PROTOCOL_VERSION = "1.0.0";
const BUFFER_SECONDS = 60;

const activeUserCountKeys: (keyof CommunityStats)[] = [
    "allActiveUserCount",
    "yearActiveUserCount",
    "monthActiveUserCount",
    "weekActiveUserCount",
    "dayActiveUserCount",
    "hourActiveUserCount"
];

const replyCountKeys: (keyof CommunityStats)[] = [
    "allReplyCount",
    "yearReplyCount",
    "monthReplyCount",
    "weekReplyCount",
    "dayReplyCount",
    "hourReplyCount"
];

const postCountKeys: (keyof CommunityStats)[] = [
    "allPostCount",
    "yearPostCount",
    "monthPostCount",
    "weekPostCount",
    "dayPostCount",
    "hourPostCount"
];

// Type aliases derived from pkc-js types
type InsertedComment = Pick<CommentsTableRow, "cid" | "depth" | "parentCid" | "postCid" | "timestamp" | "authorSignerAddress">;

type InsertCommentOptions = Partial<
    Pick<CommentsTableRowInsert, "depth" | "parentCid" | "postCid" | "authorSignerAddress" | "timestamp">
> & {
    parent?: InsertedComment | null;
    overrides?: Partial<CommentsTableRowInsert>;
};

type InsertReplyOptions = Omit<InsertCommentOptions, "parent"> & { parent: InsertedComment };

type InsertVoteOptions = Partial<Pick<VotesTableRowInsert, "authorSignerAddress" | "timestamp" | "vote">>;

type AliasRowInsert = Parameters<DbHandler["insertPseudonymityAliases"]>[0][number];

type InsertCommentUpdateOptions = Partial<Omit<CommentUpdatesTableRowInsert, "cid" | "protocolVersion" | "signature" | "author">>;

function createMockEdit(
    comment: InsertedComment,
    communityAddress: string,
    deleted: boolean
): NonNullable<CommentUpdatesTableRowInsert["edit"]> {
    return {
        timestamp: Math.floor(Date.now() / 1000),
        signature: {
            type: "ed25519",
            signature: "sig",
            publicKey: "pk",
            signedPropertyNames: []
        },
        communityPublicKey: communityAddress,
        protocolVersion: PROTOCOL_VERSION,
        commentCid: comment.cid,
        author: { address: comment.authorSignerAddress },
        deleted
    };
}

async function createTestDbHandler(): Promise<{ dbHandler: DbHandler; communityAddress: string }> {
    // No "." in it, so the community is addressed by key (isStringDomain) and a comment carrying another key belongs to
    // another community under the community identity rule (issue #401)
    const communityAddress = `test-sub-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const fakePKC = { noData: true };
    const fakeCommunity = { _log: testLog, address: communityAddress, _pkc: fakePKC };
    const handler = new DbHandler(fakeCommunity as DbHandler extends { _community: infer T } ? T : never);
    await handler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
    await handler.createOrMigrateTablesIfNeeded();
    return { dbHandler: handler, communityAddress: communityAddress };
}

describe(`community.statsCid`, function () {
    let dbHandler: DbHandler | undefined;
    let communityAddress: string;
    let cidCounter = 0;

    function nextCid(prefix = "QmTest"): string {
        return `${prefix}${(cidCounter++).toString().padStart(4, "0")}`;
    }

    function currentTimestamp(): number {
        return Math.floor(Date.now() / 1000);
    }

    function queryStats(): CommunityStats {
        assert(dbHandler, "DbHandler not initialised");
        return dbHandler.queryCommunityStats();
    }

    function insertComment({
        parent,
        depth,
        parentCid,
        postCid,
        authorSignerAddress,
        timestamp = currentTimestamp(),
        overrides = {}
    }: InsertCommentOptions = {}): InsertedComment {
        assert(dbHandler, "DbHandler not initialised");
        const cid = nextCid();
        const resolvedDepth = typeof depth === "number" ? depth : parent ? (parent.depth ?? 0) + 1 : 0;
        const resolvedParentCid = resolvedDepth === 0 ? null : parentCid ?? parent?.cid ?? null;
        const resolvedPostCid = resolvedDepth === 0 ? postCid ?? cid : postCid ?? parent?.postCid ?? resolvedParentCid ?? cid;
        const resolvedAuthorSignerAddress = authorSignerAddress ?? `12D3KooAuthor${cid}`;
        const resolvedAuthor = overrides.author ?? { address: resolvedAuthorSignerAddress };

        const comment: CommentsTableRowInsert = {
            cid,
            authorSignerAddress: resolvedAuthorSignerAddress,
            author: resolvedAuthor,
            parentCid: resolvedParentCid,
            postCid: resolvedPostCid,
            communityPublicKey: overrides.communityPublicKey ?? communityAddress,
            content: overrides.content ?? `content-${cid}`,
            timestamp,
            signature: overrides.signature ?? {
                type: "ed25519",
                signature: "sig",
                publicKey: "pk",
                signedPropertyNames: []
            },
            title: resolvedDepth === 0 ? overrides.title ?? `title-${cid}` : undefined,
            depth: resolvedDepth,
            protocolVersion: PROTOCOL_VERSION,
            insertedAt: overrides.insertedAt ?? timestamp,
            pendingApproval: overrides.pendingApproval
        };

        dbHandler.insertComments([comment]);

        return {
            cid,
            depth: resolvedDepth,
            parentCid: resolvedParentCid,
            postCid: resolvedPostCid,
            timestamp,
            authorSignerAddress: resolvedAuthorSignerAddress
        };
    }

    function insertPost(options: Omit<InsertCommentOptions, "parent" | "depth"> = {}): InsertedComment {
        return insertComment({ ...options, parent: null, depth: 0 });
    }

    function insertReply({ parent, ...options }: InsertReplyOptions): InsertedComment {
        assert(parent, "parent comment is required for replies");
        return insertComment({ parent, ...options });
    }

    function insertCommentUpdate(comment: InsertedComment, options: InsertCommentUpdateOptions = {}): void {
        assert(comment, "comment is required for comment updates");
        assert(dbHandler, "DbHandler not initialised");
        const {
            replyCount = 0,
            childCount = 0,
            upvoteCount = 0,
            downvoteCount = 0,
            removed,
            approved,
            edit,
            lastChildCid,
            lastReplyTimestamp,
            postUpdatesBucket = 0,
            publishedToPostUpdatesMFS = false,
            updatedAt = currentTimestamp(),
            insertedAt
        } = options;
        const resolvedInsertedAt = insertedAt ?? updatedAt;
        const commentUpdate: CommentUpdatesTableRowInsert = {
            cid: comment.cid,
            replyCount,
            childCount,
            upvoteCount,
            downvoteCount,
            removed,
            approved,
            edit,
            lastChildCid,
            lastReplyTimestamp,
            postUpdatesBucket,
            updatedAt,
            protocolVersion: PROTOCOL_VERSION,
            signature: {
                type: "ed25519",
                signature: "sig",
                publicKey: "pk",
                signedPropertyNames: []
            },
            author: {
                community: {
                    postScore: 0,
                    replyScore: 0,
                    lastCommentCid: comment.cid,
                    firstCommentTimestamp: comment.timestamp
                }
            },
            publishedToPostUpdatesMFS,
            insertedAt: resolvedInsertedAt
        };
        dbHandler.upsertCommentUpdates([commentUpdate]);
    }

    function insertVote(comment: InsertedComment, options: InsertVoteOptions = {}): void {
        const { authorSignerAddress, timestamp = currentTimestamp(), vote = 1 } = options;
        assert(comment, "comment is required for votes");
        assert(dbHandler, "DbHandler not initialised");
        const resolvedAuthorSignerAddress = authorSignerAddress ?? `12D3KooVote${comment.cid}`;
        const voteRecord: VotesTableRowInsert = {
            commentCid: comment.cid,
            authorSignerAddress: resolvedAuthorSignerAddress,
            timestamp,
            vote,
            protocolVersion: PROTOCOL_VERSION,
            insertedAt: timestamp
        };
        dbHandler.insertVotes([voteRecord]);
    }

    function insertPseudonymityAlias(opts: {
        commentCid: string;
        originalAuthorPublicKey: string;
        aliasPrivateKey?: string;
        insertedAt?: number;
        mode?: "per-post" | "per-reply" | "per-author";
    }): void {
        assert(dbHandler, "DbHandler not initialised");
        dbHandler.insertPseudonymityAliases([
            {
                commentCid: opts.commentCid,
                aliasPrivateKey: opts.aliasPrivateKey ?? `alias-private-key-${opts.commentCid}`,
                originalAuthorPublicKey: opts.originalAuthorPublicKey,
                originalAuthorName: null,
                mode: opts.mode ?? "per-post",
                insertedAt: opts.insertedAt ?? currentTimestamp()
            }
        ]);
    }

    function expectDelta(keys: (keyof CommunityStats)[], before: CommunityStats, after: CommunityStats, delta: number): void {
        keys.forEach((key) => expect(after[key]).to.equal(before[key] + delta));
    }

    beforeEach(async () => {
        const context = await createTestDbHandler();
        dbHandler = context.dbHandler;
        communityAddress = context.communityAddress;
        cidCounter = 0;
    });

    afterEach(async () => {
        if (dbHandler) {
            dbHandler.destoryConnection();
            dbHandler = undefined;
        }
    });

    it(`stats of community is all zeros by default`, () => {
        const stats = queryStats();
        const expectedKeys = activeUserCountKeys.concat(...replyCountKeys).concat(...postCountKeys);
        expect(Object.keys(stats).sort()).to.deep.equal(expectedKeys.sort());
        expectedKeys.forEach((key) => expect(stats[key]).to.equal(0));
    });

    describe(`community.stats.ActiveUserCount`, () => {
        it(`ActiveUserCount should increase by 1 for new post author`, () => {
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: "author-new-post" });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 1);
        });

        it(`ActiveUserCount does not increase when an existing user is publishing a new post`, () => {
            const author = "repeat-post-author";
            insertPost({ authorSignerAddress: author });
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: author });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ActiveUserCount should increase by 1 for author of new reply`, () => {
            const post = insertPost({ authorSignerAddress: "post-owner" });
            const statsBefore = queryStats();
            insertReply({ parent: post, authorSignerAddress: "new-reply-author" });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 1);
        });

        it(`ActiveUserCount does not increase when an existing user is publishing a new reply`, () => {
            const post = insertPost({ authorSignerAddress: "post-owner" });
            const author = "repeat-replier";
            insertReply({ parent: post, authorSignerAddress: author });
            const statsBefore = queryStats();
            insertReply({ parent: post, authorSignerAddress: author });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ActiveUserCount should increase by 1 for new vote author`, () => {
            const post = insertPost({ authorSignerAddress: "post-owner" });
            const statsBefore = queryStats();
            insertVote(post, { authorSignerAddress: "vote-author-new" });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 1);
        });

        it(`ActiveUserCount does not increase when an existing user is publishing a new vote`, () => {
            const post = insertPost({ authorSignerAddress: "post-owner" });
            const anotherPost = insertPost({ authorSignerAddress: "second-post-owner" });
            const author = "repeat-voter";
            insertVote(post, { authorSignerAddress: author });
            const statsBefore = queryStats();
            insertVote(anotherPost, { authorSignerAddress: author });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
        });

        // The active user counts are the signer addresses readers see on comments, plus the signers of votes. On a
        // pseudonymous board a comment is stored under its alias, so every alias is a user of its own: a count that
        // followed the alias back to the original author would tell every reader which aliases are one person.
        it(`ActiveUserCount counts each per-post alias of the same original author as its own user`, () => {
            const originalSigner = signers[0];
            const statsBefore = queryStats();
            const firstAliasPost = insertPost({ authorSignerAddress: "alias-author-one" });
            insertPseudonymityAlias({
                commentCid: firstAliasPost.cid,
                originalAuthorPublicKey: originalSigner.publicKey
            });
            const secondAliasPost = insertPost({ authorSignerAddress: "alias-author-two" });
            insertPseudonymityAlias({
                commentCid: secondAliasPost.cid,
                originalAuthorPublicKey: originalSigner.publicKey
            });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 2);
        });

        it(`ActiveUserCount counts an author's alias and their later non-pseudonymous comments as two users`, () => {
            const originalSigner = signers[1];
            const pseudonymousPost = insertPost({ authorSignerAddress: "alias-transition-author" });
            insertPseudonymityAlias({
                commentCid: pseudonymousPost.cid,
                originalAuthorPublicKey: originalSigner.publicKey
            });
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: originalSigner.address });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 1);
        });

        it(`ActiveUserCount counts each per-reply alias of the same original author as its own user`, () => {
            const originalSigner = signers[3];
            const post = insertPost({ authorSignerAddress: "per-reply-thread-owner" });
            const statsBefore = queryStats();
            const firstReply = insertReply({ parent: post, authorSignerAddress: "per-reply-alias-one" });
            insertPseudonymityAlias({
                commentCid: firstReply.cid,
                originalAuthorPublicKey: originalSigner.publicKey,
                mode: "per-reply"
            });
            const secondReply = insertReply({ parent: post, authorSignerAddress: "per-reply-alias-two" });
            insertPseudonymityAlias({
                commentCid: secondReply.cid,
                originalAuthorPublicKey: originalSigner.publicKey,
                mode: "per-reply"
            });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 2);
        });

        it(`ActiveUserCount counts a per-author alias and the author's later non-pseudonymous comments as two users`, () => {
            const originalSigner = signers[4];
            const pseudonymousPost = insertPost({ authorSignerAddress: "per-author-alias" });
            insertPseudonymityAlias({
                commentCid: pseudonymousPost.cid,
                originalAuthorPublicKey: originalSigner.publicKey,
                mode: "per-author"
            });
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: originalSigner.address });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 1);
        });

        it(`ActiveUserCount counts an alias and the vote its author signs with their own key as two users`, () => {
            // A vote is stored under the key that signed it, never under an alias
            const originalSigner = signers[2];
            const post = insertPost({ authorSignerAddress: "vote-target-author" });
            const anotherPost = insertPost({ authorSignerAddress: "second-vote-target-author" });
            const pseudonymousReply = insertReply({ parent: post, authorSignerAddress: "alias-comment-author" });
            insertPseudonymityAlias({
                commentCid: pseudonymousReply.cid,
                originalAuthorPublicKey: originalSigner.publicKey
            });
            const statsBefore = queryStats();
            insertVote(post, { authorSignerAddress: originalSigner.address });
            const statsAfterFirstVote = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfterFirstVote, 1);
            insertVote(anotherPost, { authorSignerAddress: originalSigner.address });
            expectDelta(activeUserCountKeys, statsAfterFirstVote, queryStats(), 0);
        });

        it(`ActiveUserCount does not read the alias row: an unusable original public key changes nothing`, () => {
            const statsBefore = queryStats();
            const pseudonymousPost = insertPost({ authorSignerAddress: "invalid-alias-author" });
            insertPseudonymityAlias({
                commentCid: pseudonymousPost.cid,
                originalAuthorPublicKey: "invalid-public-key"
            });
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 1);
        });
    });

    describe(`community.stats.ActiveUserCount on a pseudonymous board`, () => {
        // What the community stores for a comment it re-signed with an alias
        function insertAliasedComment(opts: {
            original: (typeof signers)[number];
            alias: string;
            mode: "per-post" | "per-reply" | "per-author";
            parent?: InsertedComment;
            timestamp?: number;
            overrides?: Partial<CommentsTableRowInsert>;
        }): InsertedComment {
            const comment = insertComment({
                parent: opts.parent ?? null,
                authorSignerAddress: opts.alias,
                timestamp: opts.timestamp,
                overrides: opts.overrides
            });
            insertPseudonymityAlias({ commentCid: comment.cid, originalAuthorPublicKey: opts.original.publicKey, mode: opts.mode });
            return comment;
        }

        // The distinct signer addresses a reader would collect from the pages
        function signerAddressesInComments(comments: InsertedComment[]): number {
            return new Set(comments.map((comment) => comment.authorSignerAddress)).size;
        }

        it(`per-post: 50 posts of one author are 50 users, and their replies inside their own threads add none`, () => {
            const original = signers[0];
            const statsBefore = queryStats();
            const comments: InsertedComment[] = [];
            for (let i = 0; i < 50; i++) {
                const alias = `per-post-alias-${i}`;
                const post = insertAliasedComment({ original, alias, mode: "per-post" });
                comments.push(post);
                // per-post gives the author the same alias for everything inside one thread
                const reply = insertAliasedComment({ original, alias, mode: "per-post", parent: post });
                comments.push(reply, insertAliasedComment({ original, alias, mode: "per-post", parent: reply }));
            }
            expect(signerAddressesInComments(comments)).to.equal(50);
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 50);
        });

        it(`per-post: the same author replying in two threads of other authors is two users`, () => {
            const original = signers[1];
            const firstThread = insertPost({ authorSignerAddress: "first-thread-owner" });
            const secondThread = insertPost({ authorSignerAddress: "second-thread-owner" });
            const statsBefore = queryStats();
            insertAliasedComment({ original, alias: "alias-in-first-thread", mode: "per-post", parent: firstThread });
            insertAliasedComment({ original, alias: "alias-in-first-thread", mode: "per-post", parent: firstThread });
            insertAliasedComment({ original, alias: "alias-in-second-thread", mode: "per-post", parent: secondThread });
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 2);
        });

        it(`per-reply: 40 replies of one author are 40 users`, () => {
            const original = signers[2];
            const post = insertPost({ authorSignerAddress: "per-reply-thread-owner" });
            const statsBefore = queryStats();
            const replies: InsertedComment[] = [];
            for (let i = 0; i < 40; i++)
                replies.push(insertAliasedComment({ original, alias: `per-reply-alias-${i}`, mode: "per-reply", parent: post }));
            expect(signerAddressesInComments(replies)).to.equal(40);
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 40);
        });

        it(`per-author: many posts and replies of one author are one user`, () => {
            const original = signers[3];
            const statsBefore = queryStats();
            const comments: InsertedComment[] = [];
            for (let i = 0; i < 20; i++) {
                const post = insertAliasedComment({ original, alias: "per-author-alias", mode: "per-author" });
                comments.push(post, insertAliasedComment({ original, alias: "per-author-alias", mode: "per-author", parent: post }));
            }
            expect(signerAddressesInComments(comments)).to.equal(1);
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 1);
        });

        it(`two authors posting under aliases are counted apart, as many users as aliases`, () => {
            const statsBefore = queryStats();
            for (let i = 0; i < 3; i++) insertAliasedComment({ original: signers[0], alias: `first-author-alias-${i}`, mode: "per-post" });
            for (let i = 0; i < 4; i++) insertAliasedComment({ original: signers[1], alias: `second-author-alias-${i}`, mode: "per-post" });
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 7);
        });

        it(`each alias is active in the windows of its own comments, not in those of the author's other aliases`, () => {
            const original = signers[4];
            const now = currentTimestamp();
            const ages = [
                0,
                TIMEFRAMES_TO_SECONDS.HOUR + BUFFER_SECONDS,
                TIMEFRAMES_TO_SECONDS.DAY + BUFFER_SECONDS,
                TIMEFRAMES_TO_SECONDS.WEEK + BUFFER_SECONDS,
                TIMEFRAMES_TO_SECONDS.MONTH + BUFFER_SECONDS,
                TIMEFRAMES_TO_SECONDS.YEAR + BUFFER_SECONDS
            ];
            ages.forEach((age, i) => insertAliasedComment({ original, alias: `aged-alias-${i}`, mode: "per-post", timestamp: now - age }));
            const stats = queryStats();
            expect(stats.hourActiveUserCount).to.equal(1);
            expect(stats.dayActiveUserCount).to.equal(2);
            expect(stats.weekActiveUserCount).to.equal(3);
            expect(stats.monthActiveUserCount).to.equal(4);
            expect(stats.yearActiveUserCount).to.equal(5);
            expect(stats.allActiveUserCount).to.equal(6);
        });

        it(`an alias with an old and a new comment is one user in every window`, () => {
            const original = signers[5];
            const now = currentTimestamp();
            const post = insertAliasedComment({
                original,
                alias: "returning-alias",
                mode: "per-post",
                timestamp: now - TIMEFRAMES_TO_SECONDS.YEAR - BUFFER_SECONDS
            });
            insertAliasedComment({ original, alias: "returning-alias", mode: "per-post", parent: post, timestamp: now });
            const stats = queryStats();
            activeUserCountKeys.forEach((key) => expect(stats[key]).to.equal(1));
        });

        it(`a vote signed by the author's own key is active in the vote's windows, the alias in the comment's`, () => {
            const original = signers[6];
            const now = currentTimestamp();
            const target = insertPost({
                authorSignerAddress: "old-vote-target",
                timestamp: now - TIMEFRAMES_TO_SECONDS.YEAR - BUFFER_SECONDS
            });
            insertAliasedComment({
                original,
                alias: "old-alias",
                mode: "per-post",
                timestamp: now - TIMEFRAMES_TO_SECONDS.MONTH - BUFFER_SECONDS
            });
            insertVote(target, { authorSignerAddress: original.address, timestamp: now });
            const stats = queryStats();
            // the voter in every window, the alias from the year window on, the target's author only in "all"
            expect(stats.hourActiveUserCount).to.equal(1);
            expect(stats.dayActiveUserCount).to.equal(1);
            expect(stats.weekActiveUserCount).to.equal(1);
            expect(stats.monthActiveUserCount).to.equal(1);
            expect(stats.yearActiveUserCount).to.equal(2);
            expect(stats.allActiveUserCount).to.equal(3);
        });

        it(`an author who comments and votes with the same key is one user`, () => {
            const post = insertPost({ authorSignerAddress: "same-key-target" });
            const statsBefore = queryStats();
            insertReply({ parent: post, authorSignerAddress: signers[7].address });
            insertVote(post, { authorSignerAddress: signers[7].address });
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 1);
        });

        it(`removed, deleted and pending comments of an alias are not counted, and the author's other aliases still are`, () => {
            const original = signers[0];
            const statsBefore = queryStats();
            insertAliasedComment({ original, alias: "kept-alias", mode: "per-post" });
            const removed = insertAliasedComment({ original, alias: "removed-alias", mode: "per-post" });
            insertCommentUpdate(removed, { removed: true });
            const deleted = insertAliasedComment({ original, alias: "deleted-alias", mode: "per-post" });
            insertCommentUpdate(deleted, { edit: createMockEdit(deleted, communityAddress, true) });
            insertAliasedComment({ original, alias: "pending-alias", mode: "per-post", overrides: { pendingApproval: true } });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 1);
            expectDelta(postCountKeys, statsBefore, statsAfter, 1);
        });

        it(`an alias with one removed comment and one visible comment is still a user`, () => {
            const original = signers[1];
            const statsBefore = queryStats();
            const post = insertAliasedComment({ original, alias: "half-removed-alias", mode: "per-post" });
            const reply = insertAliasedComment({ original, alias: "half-removed-alias", mode: "per-post", parent: post });
            insertCommentUpdate(reply, { removed: true });
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 1);
        });

        it(`votes on a removed comment of an alias are not counted`, () => {
            const original = signers[2];
            const removed = insertAliasedComment({ original, alias: "removed-alias-with-votes", mode: "per-post" });
            insertCommentUpdate(removed, { removed: true });
            const statsBefore = queryStats();
            insertVote(removed, { authorSignerAddress: "voter-on-removed-alias-comment" });
            expectDelta(activeUserCountKeys, statsBefore, queryStats(), 0);
        });
    });

    // Issue #767: the lookup of pseudonymity aliases bound one SQL variable per author who ever commented or voted, and
    // SQLite refuses a statement with more than 32,766 of them ("too many SQL variables"), so the community stopped
    // publishing records.
    describe(`community.stats on a board with more authors than one SQL statement can name (issue #767)`, () => {
        const SQLITE_MAX_VARIABLE_NUMBER = 32_766;

        function insertManyComments(count: number, rowFor: (index: number) => Partial<CommentsTableRowInsert> & { cid: string }): void {
            assert(dbHandler, "DbHandler not initialised");
            const timestamp = currentTimestamp();
            let rows: CommentsTableRowInsert[] = [];
            for (let i = 0; i < count; i++) {
                const row = rowFor(i);
                const authorSignerAddress = row.authorSignerAddress ?? `12D3KooManyAuthors${i}`;
                rows.push({
                    authorSignerAddress,
                    author: { address: authorSignerAddress },
                    parentCid: null,
                    postCid: row.cid,
                    communityPublicKey: communityAddress,
                    content: `content-${row.cid}`,
                    title: `title-${row.cid}`,
                    timestamp,
                    depth: 0,
                    signature: { type: "ed25519", signature: "sig", publicKey: "pk", signedPropertyNames: [] },
                    protocolVersion: PROTOCOL_VERSION,
                    insertedAt: timestamp,
                    ...row
                } as CommentsTableRowInsert);
                if (rows.length === 5_000) {
                    dbHandler.insertComments(rows);
                    rows = [];
                }
            }
            dbHandler.insertComments(rows);
        }

        for (const authorCount of [SQLITE_MAX_VARIABLE_NUMBER, SQLITE_MAX_VARIABLE_NUMBER + 1, 100_000])
            it(`counts ${authorCount} authors with one post each`, () => {
                insertManyComments(authorCount, (i) => ({ cid: `QmManyAuthors${i}` }));
                const stats = queryStats();
                activeUserCountKeys.forEach((key) => expect(stats[key]).to.equal(authorCount));
                postCountKeys.forEach((key) => expect(stats[key]).to.equal(authorCount));
            });

        it(`counts ${SQLITE_MAX_VARIABLE_NUMBER + 1} authors who only voted`, () => {
            assert(dbHandler, "DbHandler not initialised");
            const post = insertPost({ authorSignerAddress: "post-with-many-voters" });
            const timestamp = currentTimestamp();
            const votes: VotesTableRowInsert[] = [];
            for (let i = 0; i < SQLITE_MAX_VARIABLE_NUMBER + 1; i++)
                votes.push({
                    commentCid: post.cid,
                    authorSignerAddress: `12D3KooManyVoters${i}`,
                    timestamp,
                    vote: 1,
                    protocolVersion: PROTOCOL_VERSION,
                    insertedAt: timestamp
                });
            dbHandler.insertVotes(votes);
            const stats = queryStats();
            activeUserCountKeys.forEach((key) => expect(stats[key]).to.equal(SQLITE_MAX_VARIABLE_NUMBER + 2));
        });

        it(`counts ${SQLITE_MAX_VARIABLE_NUMBER + 1} per-reply aliases of one author`, () => {
            assert(dbHandler, "DbHandler not initialised");
            const aliasCount = SQLITE_MAX_VARIABLE_NUMBER + 1;
            const post = insertPost({ authorSignerAddress: "post-with-many-aliased-replies" });
            insertManyComments(aliasCount, (i) => ({
                cid: `QmManyAliases${i}`,
                authorSignerAddress: `12D3KooManyAliases${i}`,
                parentCid: post.cid,
                postCid: post.cid,
                depth: 1,
                title: undefined
            }));
            const insertedAt = currentTimestamp();
            for (let start = 0; start < aliasCount; start += 5_000)
                dbHandler.insertPseudonymityAliases(
                    Array.from(
                        { length: Math.min(5_000, aliasCount - start) },
                        (_, offset): AliasRowInsert => ({
                            commentCid: `QmManyAliases${start + offset}`,
                            aliasPrivateKey: `alias-private-key-${start + offset}`,
                            originalAuthorPublicKey: signers[0].publicKey,
                            originalAuthorName: null,
                            mode: "per-reply",
                            insertedAt
                        })
                    )
                );
            const stats = queryStats();
            activeUserCountKeys.forEach((key) => expect(stats[key]).to.equal(aliasCount + 1));
            replyCountKeys.forEach((key) => expect(stats[key]).to.equal(aliasCount));
        });
    });

    describe(`community.stats.postCount`, () => {
        it(`PostCount should increase by 1 for new post`, () => {
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: "post-author-1" });
            const statsAfter = queryStats();
            expectDelta(postCountKeys, statsBefore, statsAfter, 1);
        });

        it(`PostCount should increase by 1 for new post with existing user`, () => {
            const author = "post-author-existing";
            insertPost({ authorSignerAddress: author });
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: author });
            const statsAfter = queryStats();
            expectDelta(postCountKeys, statsBefore, statsAfter, 1);
        });

        it(`PostCount does not increase by 1 for new reply`, () => {
            const post = insertPost({ authorSignerAddress: "post-author" });
            const statsBefore = queryStats();
            insertReply({ parent: post, authorSignerAddress: "reply-author" });
            const statsAfter = queryStats();
            expectDelta(postCountKeys, statsBefore, statsAfter, 0);
        });
    });

    describe(`community.stats.replyCount`, () => {
        it(`replyCount should increase by 1 for new reply`, () => {
            const post = insertPost({ authorSignerAddress: "post-author" });
            const statsBefore = queryStats();
            insertReply({ parent: post, authorSignerAddress: "new-reply-author" });
            const statsAfter = queryStats();
            expectDelta(replyCountKeys, statsBefore, statsAfter, 1);
        });

        it(`ReplyCount should increase by 1 for new reply with existing author`, () => {
            const post = insertPost({ authorSignerAddress: "post-author" });
            const author = "repeat-reply-author";
            insertReply({ parent: post, authorSignerAddress: author });
            const statsBefore = queryStats();
            insertReply({ parent: post, authorSignerAddress: author });
            const statsAfter = queryStats();
            expectDelta(replyCountKeys, statsBefore, statsAfter, 1);
        });

        it(`ReplyCount does not increase by 1 for new post`, () => {
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: "post-author" });
            const statsAfter = queryStats();
            expectDelta(replyCountKeys, statsBefore, statsAfter, 0);
        });
    });

    describe(`community.stats filters ineligible comments`, () => {
        it(`ignores comments stored under different community address`, () => {
            const statsBefore = queryStats();
            insertPost({
                authorSignerAddress: "foreign-author",
                overrides: { communityPublicKey: "12D3KooWANwdyPERMQaCgiMnTT1t3Lr4XLFbK1z4ptFVhW2ozg1z" }
            });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
            expectDelta(postCountKeys, statsBefore, statsAfter, 0);
            expectDelta(replyCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ignores removed comments`, () => {
            const post = insertPost({ authorSignerAddress: "active-post-author" });
            const statsBefore = queryStats();
            const reply = insertReply({ parent: post, authorSignerAddress: "removed-reply-author" });
            insertCommentUpdate(reply, { removed: true });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
            expectDelta(replyCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ignores deleted comments`, () => {
            const statsBefore = queryStats();
            const post = insertPost({ authorSignerAddress: "deleted-author" });
            insertCommentUpdate(post, { edit: createMockEdit(post, communityAddress, true) });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
            expectDelta(postCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ignores comments pending approval`, () => {
            const statsBefore = queryStats();
            insertPost({ authorSignerAddress: "pending-post-author", overrides: { pendingApproval: true } });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
            expectDelta(postCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ignores replies pending approval`, () => {
            const post = insertPost({ authorSignerAddress: "post-for-pending-reply" });
            const statsBefore = queryStats();
            insertReply({
                parent: post,
                authorSignerAddress: "pending-reply-author",
                overrides: { pendingApproval: true }
            });
            const statsAfter = queryStats();
            expectDelta(replyCountKeys, statsBefore, statsAfter, 0);
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ignores votes tied to comments under different community address`, () => {
            const statsBefore = queryStats();
            const foreignPost = insertPost({
                authorSignerAddress: "foreign-post-vote",
                overrides: { communityPublicKey: "12D3KooWNMYPSuNadceoKsJ6oUQcxGcfiAsHNpVTt1RQ1zSrKKpo" }
            });
            insertVote(foreignPost, { authorSignerAddress: "vote-on-foreign" });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
        });

        it(`ignores votes on removed comments`, () => {
            const post = insertPost({ authorSignerAddress: "removed-post-for-vote" });
            insertCommentUpdate(post, { removed: true });
            const statsBefore = queryStats();
            insertVote(post, { authorSignerAddress: "vote-on-removed" });
            const statsAfter = queryStats();
            expectDelta(activeUserCountKeys, statsBefore, statsAfter, 0);
        });

        it(`respects timeframe boundaries for post counts`, () => {
            const statsBefore = queryStats();
            const timestamp = currentTimestamp() - TIMEFRAMES_TO_SECONDS.HOUR - BUFFER_SECONDS;
            insertPost({ authorSignerAddress: "older-post", timestamp });
            const statsAfter = queryStats();
            expect(statsAfter.hourPostCount).to.equal(statsBefore.hourPostCount);
            expect(statsAfter.dayPostCount).to.equal(statsBefore.dayPostCount + 1);
            expect(statsAfter.weekPostCount).to.equal(statsBefore.weekPostCount + 1);
            expect(statsAfter.monthPostCount).to.equal(statsBefore.monthPostCount + 1);
            expect(statsAfter.yearPostCount).to.equal(statsBefore.yearPostCount + 1);
            expect(statsAfter.allPostCount).to.equal(statsBefore.allPostCount + 1);
        });

        it(`recounts comments when deleted flag is cleared`, () => {
            const statsBefore = queryStats();
            const post = insertPost({ authorSignerAddress: "toggle-deleted-author" });
            const afterInsert = queryStats();
            expectDelta(postCountKeys, statsBefore, afterInsert, 1);

            insertCommentUpdate(post, { edit: createMockEdit(post, communityAddress, true) });
            const afterDelete = queryStats();
            expectDelta(postCountKeys, afterInsert, afterDelete, -1);

            insertCommentUpdate(post, { edit: createMockEdit(post, communityAddress, false) });
            const afterRestore = queryStats();
            expectDelta(postCountKeys, afterDelete, afterRestore, 1);
        });
    });
});
