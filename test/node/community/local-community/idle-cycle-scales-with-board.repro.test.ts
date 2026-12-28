// Repro for issue #361 as seen in production: on a board where nothing changed, the update phase of every publish
// cycle (updateCommentsThatNeedToBeUpdated) still runs the flag query over the whole board before it finds nothing to
// do. better-sqlite3 is synchronous, so that whole time is the Node main thread blocked, and every other community in
// the process (challenge exchanges, pubsub, RPC, their own publish timers) waits for it. A production board of 56,892
// comments spent 7.8 to 8.5 s in this phase on every ~20 s cycle, freezing the daemon's event loop about 22% of the
// hour.
//
// The expected behaviour: an idle phase costs about the same on a small and a large board, because there is nothing
// to find. The test builds two idle boards, the large one the production board's size and the small one a quarter of
// it, and compares the phase's duration. A ratio of 4 or more means the idle phase still scans the board; a fix
// (tracking what changed instead of re-deriving it, or not running the phase when nothing is due, #643) brings it near
// 1. A ratio of board sizes, not an absolute time, so the verdict does not depend on how fast the machine is.
//
// The boards are shaped like that production board (measured on a copy of its database), since the flag query's cost
// depends on what it joins and parses, not only on the row count:
// - about 9.4 comments per post, heavy-tailed (31% of posts have no reply, the largest thread has 661), in reply trees
//   whose depth profile matches (30% of comments at depth 1, 26% at depth 2, 16% at depth 3, 8% at depth 4, a tail
//   past 10), not flat replies;
// - one author signs every comment;
// - about a third of the comments carry an author edit (a commentEdits row, and the edit's whole signed record, about
//   1.3 KB, in commentUpdates.edit, which the child-count arms json_extract on every child) and a moderation that set
//   flairs (a commentModerations row and commentUpdates.flairs);
// - every comment with children has its reply page refs in commentUpdates.replies;
// - comment content about 800 bytes, post titles about 95, real-length signatures and public keys.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { DbHandler } from "../../../../dist/node/runtime/node/community/db-handler.js";
import { updateCommentsThatNeedToBeUpdated } from "../../../../dist/node/runtime/node/community/local-community/comment-updates.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { CommentsTableRowInsert, CommentUpdatesTableRowInsert } from "../../../../dist/node/publications/comment/types.js";
import type { CommentEditsTableRowInsert } from "../../../../dist/node/publications/comment-edit/types.js";
import type { CommentModerationsTableRowInsert } from "../../../../dist/node/publications/comment-moderation/types.js";

const testLog = Logger({ namespace: "pkc-js:test:idle-cycle-scales-with-board" });

const PROTOCOL_VERSION = "1.0.0";
const LARGE_POSTS = 6_000; // 60,152 comments with the shape below, near the production board's 56,892
const SMALL_POSTS = LARGE_POSTS / 4;
// Replies per post: floor(2.7 * (u^-0.86 - 1)) for uniform u, capped at the largest production thread. Fitted to the
// production board: 31% of posts with no reply, 35% with 1 to 4, 21% with 5 to 16, 10% with 17 to 50, 3% above
const repliesPerPost = (u: number) => Math.min(700, Math.floor(2.7 * ((1 - u) ** -0.86 - 1)));
// A reply answers a random earlier reply of the same thread this often, and the post otherwise: with the thread sizes
// above it gives the production board's depth profile
const NESTED_REPLY_SHARE = 0.7;
const EDITED_AND_MODERATED_SHARE = 0.34;
const RUNS = 3;
// Twice the small board's time is generous noise headroom for a phase that should not depend on board size at all;
// a whole-board scan lands at 4 or above
const MAX_LARGE_TO_SMALL_RATIO = 2;

const PUBLIC_KEY = "L".repeat(43); // a 32-byte ed25519 key in unpadded base64
const signature = (signedPropertyNames: string[]) => ({
    type: "ed25519",
    signature: "S".repeat(86), // a 64-byte signature in unpadded base64
    publicKey: PUBLIC_KEY,
    signedPropertyNames
});
const COMMENT_SIGNED_PROPS = ["content", "title", "author", "communityPublicKey", "protocolVersion", "timestamp"];
const EDIT_SIGNED_PROPS = ["communityPublicKey", "protocolVersion", "timestamp", "commentCid", "content"];
const MODERATION_SIGNED_PROPS = ["communityPublicKey", "protocolVersion", "timestamp", "commentModeration", "commentCid"];
const UPDATE_SIGNED_PROPS = ["cid", "edit", "flairs", "replyCount", "childCount", "upvoteCount", "downvoteCount", "updatedAt", "author"];
const CONTENT = "lorem ipsum dolor sit amet ".repeat(30).slice(0, 800);
const TITLE = "a post title about as long as the production board's average title, which is ninety-five chars".slice(0, 95);
const EDITED_CONTENT = "edited by its author ".repeat(12).slice(0, 250);
const FLAIRS = [{ text: "moderator flair" }];

type Board = { dbHandler: DbHandler; community: LocalCommunity; comments: number; maxDepth: number };
type Node = { cid: string; depth: number; parentCid: string | null; timestamp: number; children: Node[] };

async function createIdleBoard(posts: number): Promise<Board> {
    // No "." in the address, so the community is addressed by key and its own comments match the identity rule
    const address = `idle-board-${posts}-${Math.random().toString(36).slice(2)}`;
    const fakeCommunity = { _log: testLog, address, _pkc: { noData: true } };
    const dbHandler = new DbHandler(fakeCommunity as DbHandler extends { _community: infer T } ? T : never);
    await dbHandler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
    await dbHandler.createOrMigrateTablesIfNeeded();

    // Deterministic, so both boards and every run have the same shape (xorshift32)
    let seed = 361;
    const random = () => {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return ((seed >>> 0) % 1_000_000) / 1_000_000;
    };

    // Every comment, edit and moderation is older than every CommentUpdate, and every CommentUpdate is published and
    // matches its children: the state of a board on each cycle where nothing new arrived
    const commentsAt = Math.floor(Date.now() / 1000) - 30 * 24 * 3600;
    let clock = commentsAt;
    const tick = () => ++clock;
    let cidCounter = 0;
    const nextCid = () => `QmIdleBoard${String(cidCounter++).padStart(35, "0")}`; // a CIDv0's 46 characters
    const authorSignerAddress = `12D3KooWAuthor${"A".repeat(38)}`; // one author for the whole board, like production

    let comments: CommentsTableRowInsert[] = [];
    let edits: CommentEditsTableRowInsert[] = [];
    let moderations: CommentModerationsTableRowInsert[] = [];
    const threads: Node[][] = [];
    const editedAndModerated = new Set<string>();
    let total = 0;
    let maxDepth = 0;

    const flushPublications = () => {
        dbHandler.insertComments(comments);
        dbHandler.insertCommentEdits(edits);
        dbHandler.insertCommentModerations(moderations);
        comments = [];
        edits = [];
        moderations = [];
    };
    const addComment = (node: Node, postCid: string) => {
        comments.push({
            cid: node.cid,
            authorSignerAddress,
            author: { displayName: "u/an-author" },
            parentCid: node.parentCid,
            postCid,
            communityPublicKey: address,
            content: CONTENT,
            title: node.depth === 0 ? TITLE : undefined,
            timestamp: node.timestamp,
            depth: node.depth,
            signature: signature(COMMENT_SIGNED_PROPS),
            protocolVersion: PROTOCOL_VERSION,
            insertedAt: node.timestamp
        } as CommentsTableRowInsert);
        if (random() >= EDITED_AND_MODERATED_SHARE) return;
        editedAndModerated.add(node.cid);
        edits.push({
            commentCid: node.cid,
            authorSignerAddress,
            signature: signature(EDIT_SIGNED_PROPS),
            protocolVersion: PROTOCOL_VERSION,
            communityPublicKey: address,
            timestamp: tick(),
            content: EDITED_CONTENT,
            isAuthorEdit: true,
            insertedAt: clock
        } as unknown as CommentEditsTableRowInsert);
        moderations.push({
            commentCid: node.cid,
            author: { address: "12D3KooWModerator" },
            signature: signature(MODERATION_SIGNED_PROPS),
            modSignerAddress: "12D3KooWModerator",
            protocolVersion: PROTOCOL_VERSION,
            communityPublicKey: address,
            timestamp: tick(),
            commentModeration: { flairs: FLAIRS },
            insertedAt: clock
        } as unknown as CommentModerationsTableRowInsert);
    };

    for (let p = 0; p < posts; p++) {
        const post: Node = { cid: nextCid(), depth: 0, parentCid: null, timestamp: tick(), children: [] };
        const thread: Node[] = [post];
        addComment(post, post.cid);
        const replyCount = repliesPerPost(random());
        for (let r = 0; r < replyCount; r++) {
            const nested = thread.length > 1 && random() < NESTED_REPLY_SHARE;
            const parent = nested ? thread[1 + Math.floor(random() * (thread.length - 1))] : post;
            const reply: Node = { cid: nextCid(), depth: parent.depth + 1, parentCid: parent.cid, timestamp: tick(), children: [] };
            parent.children.push(reply);
            thread.push(reply);
            addComment(reply, post.cid);
            maxDepth = Math.max(maxDepth, reply.depth);
        }
        threads.push(thread);
        total += thread.length;
        if (comments.length >= 5_000) flushPublications();
    }
    flushPublications();

    const updatedAt = tick() + 3600; // after the newest comment, edit and moderation
    let updates: CommentUpdatesTableRowInsert[] = [];
    for (const node of threads.flat()) {
        const lastChild = node.children[node.children.length - 1];
        updates.push({
            cid: node.cid,
            replyCount: node.children.length,
            childCount: node.children.length,
            lastChildCid: lastChild?.cid,
            lastReplyTimestamp: lastChild?.timestamp,
            upvoteCount: 0,
            downvoteCount: 0,
            postUpdatesBucket: node.depth === 0 ? 0 : undefined,
            updatedAt,
            protocolVersion: PROTOCOL_VERSION,
            signature: signature(UPDATE_SIGNED_PROPS),
            author: {
                community: {
                    postScore: 0,
                    replyScore: 0,
                    lastCommentCid: node.cid,
                    flairs: [{ text: "author flair" }],
                    firstCommentTimestamp: commentsAt
                }
            },
            ...(editedAndModerated.has(node.cid)
                ? {
                      edit: {
                          signature: signature(EDIT_SIGNED_PROPS),
                          communityPublicKey: address,
                          protocolVersion: PROTOCOL_VERSION,
                          timestamp: node.timestamp + 1,
                          commentCid: node.cid,
                          content: EDITED_CONTENT
                      },
                      flairs: FLAIRS
                  }
                : {}),
            ...(lastChild ? { replies: { best: { allPageCids: [nextCid()] } } } : {}),
            publishedToPostUpdatesMFS: true,
            insertedAt: updatedAt
        } as unknown as CommentUpdatesTableRowInsert);
        if (updates.length >= 5_000) {
            dbHandler.upsertCommentUpdates(updates);
            updates = [];
        }
    }
    dbHandler.upsertCommentUpdates(updates);

    const community = { _log: testLog, address, _dbHandler: dbHandler, _communityUpdateTrigger: false } as unknown as LocalCommunity;
    return { dbHandler, community, comments: total, maxDepth };
}

// The fastest of a few runs: the phase is synchronous up to its first await when nothing is flagged, so its wall time
// is the time the event loop was blocked
async function idlePhaseMs(board: Board): Promise<number> {
    let best = Infinity;
    for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const updated = await updateCommentsThatNeedToBeUpdated(board.community);
        best = Math.min(best, performance.now() - start);
        expect(updated, "the board is idle, so nothing may be flagged").to.deep.equal([]);
    }
    return best;
}

describe("an idle board's update phase (issue #361)", () => {
    let small: Board;
    let large: Board;

    beforeAll(async () => {
        small = await createIdleBoard(SMALL_POSTS);
        large = await createIdleBoard(LARGE_POSTS);
    });

    afterAll(() => {
        small?.dbHandler.destoryConnection();
        large?.dbHandler.destoryConnection();
    });

    it("costs about the same on a board four times larger, since there is nothing to update", async () => {
        const smallMs = await idlePhaseMs(small);
        const largeMs = await idlePhaseMs(large);
        const ratio = largeMs / smallMs;
        testLog(
            `idle update phase: ${small.comments} comments ${smallMs.toFixed(1)} ms, ${large.comments} comments (max depth ${large.maxDepth}) ${largeMs.toFixed(1)} ms, ratio ${ratio.toFixed(2)}`
        );
        expect(
            ratio,
            `idle phase took ${smallMs.toFixed(1)} ms on ${small.comments} comments and ${largeMs.toFixed(1)} ms on ${large.comments}: it scans the whole board`
        ).to.be.lessThan(MAX_LARGE_TO_SMALL_RATIO);
    });
});
