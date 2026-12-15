import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import { it, expect, vi } from "vitest";
import { CID } from "multiformats/cid";
import { updateCommentsThatNeedToBeUpdated } from "../../../../dist/node/runtime/node/community/local-community/comment-updates.js";
import { timestamp } from "../../../../dist/node/util.js";
import {
    createCommunityWithDefaultDb,
    getPageGenerator,
    regenerateAllCommentUpdates,
    seedComments,
    sortedKeys,
    NO_BUMP_KEYWORD_SORT_PATH,
    THROWING_SORT_PATH,
    KEYWORD_FILTER_SORT_PATH,
    MOST_REPLIES_SORT_PATH,
    type CommunityContext,
    type TreeNode
} from "./page-sorts-test-util.js";

import { wirePagesFromGeneration } from "../../../../dist/node/runtime/node/community/page-generator.js";
import { DEFAULT_RESERVED_OPTIONS } from "../../../../dist/node/pages/page-sort-options.js";
import mostRepliesPageSort from "../../../fixtures/page-sorts/most-replies.js";
import { resortPageLikeAUi } from "../../../node-and-browser/pages/page-sorts-client-test-util.js";

import type { CommunitySettings, PageSortFileFactoryInput } from "../../../../dist/node/community/types.js";
import type { PageIpfs } from "../../../../dist/node/pages/types.js";

const DEFAULT_POST_SORTS = ["active", "hot", "new", "topAll", "topDay", "topHour", "topMonth", "topWeek", "topYear"];
const DEFAULT_POST_REPLY_SORTS = ["best", "new", "newFlat", "old", "oldFlat"];

// Big enough that a preloaded first chunk holds a handful of comments, small enough that a dozen 300-byte
// comments overflow it, so generation takes the multi-chunk path (pageCids for the other sorts).
const SMALL_PRELOAD_BUDGET = 8 * 1024;
const LARGE_PRELOAD_BUDGET = 1024 * 1024;

const manyPosts = (count: number, contentBytes = 300): TreeNode[] =>
    Array.from({ length: count }, (_, i) => ({ label: `post-${i}`, contentBytes }));

const postWithManyReplies = (replyCount: number, contentBytes = 300): TreeNode => ({
    label: "post",
    children: Array.from({ length: replyCount }, (_, i) => ({
        label: `reply-${i}`,
        contentBytes,
        children: i === 0 ? [{ label: "reply-0-child", contentBytes }] : undefined
    }))
});

// Edits on a community that is not started close its DB connection; reopen it so the tests can keep seeding.
async function editPages(context: CommunityContext, pages: NonNullable<CommunitySettings["pages"]>): Promise<void> {
    await context.community.edit({ settings: { ...context.community.settings, pages } });
    await context.community._dbHandler.initDbIfNeeded();
}

function commentCidsOfPage(page: PageIpfs | undefined): string[] {
    return (page?.comments ?? []).map((entry) => entry.commentUpdate.cid);
}

// These tests drive the page generator and the DB directly, which only exists on a LocalCommunity in this process.
describeSkipIfRpc.concurrent("settings.pages: page generation", () => {
    it("refreshes only changed post rows and keeps public page objects separate from later generations", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            const { community } = context;
            await editPages(context, { posts: [{ name: "new", preloaded: true }], replies: [] });
            await seedComments(community, manyPosts(5));
            await regenerateAllCommentUpdates(community);
            const db = community._dbHandler;
            const generate = async () => {
                const result = await getPageGenerator(community).generateCommunityPosts({ preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET });
                if (!result || !("singlePreloadedPage" in result)) throw Error("expected the posts to fit");
                return result.singlePreloadedPage.new.comments;
            };
            const first = await generate();
            const expected = structuredClone(first);
            first[0].comment.content = "mutated";
            first[0].commentUpdate.author.community!.postScore = 123;
            expect(await generate()).toEqual(expected);
            const changed = expected[2].commentUpdate.cid;
            const fetch = vi.spyOn(db, "queryCommentAndCommentUpdateByCids");
            db._db.prepare("UPDATE commentUpdates SET updatedAt = updatedAt + 1, upvoteCount = 7 WHERE cid = ?").run(changed);
            const refreshed = await generate();
            expect(fetch).toHaveBeenCalledWith([changed]);
            expect(refreshed[2].commentUpdate.upvoteCount).toBe(7);
            expect(refreshed[0]).toEqual(expected[0]);
        } finally {
            await context.cleanup();
        }
    });

    it("absorbs a shift of the embedded page without rewriting the rest of the post chain", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            const { community } = context;
            await editPages(context, { posts: [{ name: "new", preloaded: true }], replies: [] });
            const { rows } = await seedComments(community, manyPosts(160, 28_000));
            await regenerateAllCommentUpdates(community);
            const client = community._clientsManager.getDefaultKuboRpcClient()._client;
            const add = vi.spyOn(client, "add");
            const stored = new Map<string, PageIpfs>();
            Object.assign(client.pin, {
                async *ls({ paths }: { paths: string }) {
                    if (stored.has(paths)) yield { type: "recursive", cid: CID.parse(paths) };
                }
            });
            const generate = async (kib: number) => {
                add.mockClear();
                const posts = await getPageGenerator(community).generateCommunityPosts({ preloadedPageSizeBytes: kib * 1024 });
                if (!posts || "singlePreloadedPage" in posts) throw Error("expected a post chain");
                for (const [index, [content]] of add.mock.calls.entries()) {
                    const { path } = await add.mock.results[index].value;
                    stored.set(path, JSON.parse(String(content)));
                }
                let page = posts.pages.new;
                const cids = commentCidsOfPage(page);
                const links: string[] = [];
                while (page.nextCid) {
                    links.push(page.nextCid);
                    page = stored.get(page.nextCid)!;
                    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024 * 2 ** (links.length - 1));
                    cids.push(...commentCidsOfPage(page));
                }
                expect(links).toEqual(posts.allPageCids.new);
                expect(cids).toEqual(rows.map((row) => row.cid).reverse());
                community._postsAllPageCids = posts.allPageCids;
                return links;
            };
            const original = await generate(128);
            expect(original.length).toBe(3);
            for (const kib of [96, 64, 128]) {
                const shifted = await generate(kib);
                expect(shifted.slice(1)).toEqual(original.slice(1));
                expect(add).toHaveBeenCalledOnce();
            }
            // A shift larger than the remaining room spills into the second continuation.
            await generate(672);
            const moved = await generate(96);
            expect(moved.at(-1)).toBe(original.at(-1));
            expect(add).toHaveBeenCalledTimes(2);

            // The oldest post is on the last page. A real change there must invalidate every nextCid leading to it.
            const oldTail = stored.get(moved.at(-1)!)!.comments.at(-1)!.commentUpdate;
            community._dbHandler._db.prepare("UPDATE commentUpdates SET updatedAt = updatedAt + 1 WHERE cid = ?").run(oldTail.cid);
            const changed = await generate(96);
            expect(stored.get(changed.at(-1)!)!.comments.at(-1)!.commentUpdate.updatedAt).toBe(oldTail.updatedAt + 1);
            expect(add).toHaveBeenCalledTimes(moved.length);
        } finally {
            await context.cleanup();
        }
    });

    it.each([false, true])("keeps the linked tail after prepending a post to a pageCids sort (preloaded: %s)", async (preloaded) => {
        const context = await createCommunityWithDefaultDb();
        try {
            const { community } = context;
            // A requested preload also goes through pageCids when the first post cannot fit.
            await editPages(context, { posts: [{ name: "new", preloaded }], replies: [] });
            await seedComments(community, manyPosts(175, 28_000));
            await regenerateAllCommentUpdates(community);
            const client = community._clientsManager.getDefaultKuboRpcClient()._client;
            const add = vi.spyOn(client, "add");
            Object.assign(client.pin, {
                async *ls({ paths }: { paths: string }) {
                    yield { type: "recursive", cid: CID.parse(paths) };
                }
            });
            const generate = async () => {
                const posts = await getPageGenerator(community).generateCommunityPosts({ preloadedPageSizeBytes: SMALL_PRELOAD_BUDGET });
                if (!posts || "singlePreloadedPage" in posts) throw new Error("expected a pageCids chain");
                expect(posts.pageCids?.new).toBe(posts.allPageCids.new[0]);
                community._postsAllPageCids = posts.allPageCids;
                return posts.allPageCids.new;
            };
            const original = await generate();
            expect(original.length).toBeGreaterThan(2);
            await seedComments(community, [{ label: "latest", timestamp: timestamp(), contentBytes: 28_000 }]);
            await regenerateAllCommentUpdates(community);
            add.mockClear();
            const shifted = await generate();
            expect(shifted[0]).not.toBe(original[0]);
            expect(shifted[1]).not.toBe(original[1]);
            expect(shifted.slice(2)).toEqual(original.slice(2));
            expect(add).toHaveBeenCalledTimes(2);
        } finally {
            await context.cleanup();
        }
    });

    it("reuses an unchanged pinned continuation and rebuilds it after pin loss or a changed entry", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            const { community } = context;
            await editPages(context, { posts: [{ name: "active", preloaded: true }], replies: [{ name: "old", preloaded: true }] });
            await seedComments(community, manyPosts(20));
            await updateCommentsThatNeedToBeUpdated(community);
            const generate = async () => {
                const posts = await getPageGenerator(community).generateCommunityPosts({ preloadedPageSizeBytes: SMALL_PRELOAD_BUDGET });
                if (!posts || "singlePreloadedPage" in posts) throw new Error("expected a continuation");
                community._postsAllPageCids = posts.allPageCids;
                return posts.pages.active.nextCid!;
            };
            const client = community._clientsManager.getDefaultKuboRpcClient()._client;
            const add = vi.spyOn(client, "add");
            const original = await generate();
            let pinned = true;
            Object.assign(client.pin, {
                async *ls({ paths }: { paths: string }) {
                    if (!pinned) throw Error("not pinned");
                    yield { type: "recursive", cid: CID.parse(paths) };
                }
            });
            add.mockClear();
            expect(await generate()).toBe(original);
            expect(add).not.toHaveBeenCalled();
            pinned = false;
            await generate();
            expect(add).toHaveBeenCalledOnce();
            pinned = true;
            add.mockClear();
            community._dbHandler._db.exec("UPDATE commentUpdates SET updatedAt = updatedAt + 1");
            await generate();
            expect(add).toHaveBeenCalledOnce();
        } finally {
            await context.cleanup();
        }
    });

    it("unset settings.pages generates all nine post sorts with hot preloaded and all five reply sorts with best preloaded", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            const { cidOf } = await seedComments(context.community, [postWithManyReplies(14), ...manyPosts(14)]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            const generator = getPageGenerator(context.community);

            const posts = await generator.generateCommunityPosts({ preloadedPageSizeBytes: SMALL_PRELOAD_BUDGET });
            expect(posts).to.exist;
            if (!posts || "singlePreloadedPage" in posts) throw new Error("expected the multi-chunk path for posts");
            expect(sortedKeys(posts.pages)).to.deep.equal(["hot"]);
            expect(sortedKeys(posts.pageCids)).to.deep.equal(DEFAULT_POST_SORTS.filter((s) => s !== "hot"));
            expect(posts.pages.hot.nextCid).to.be.a("string");

            const post = context.community._dbHandler.queryComment(cidOf("post"))!;
            const postReplies = await generator.generatePostPages(post, SMALL_PRELOAD_BUDGET);
            if (!postReplies || "singlePreloadedPage" in postReplies) throw new Error("expected the multi-chunk path for post replies");
            expect(sortedKeys(postReplies.pages)).to.deep.equal(["best"]);
            expect(sortedKeys(postReplies.pageCids)).to.deep.equal(DEFAULT_POST_REPLY_SORTS.filter((s) => s !== "best"));

            // A reply's own replies never get the flat sorts, same as today
            const reply = context.community._dbHandler.queryComment(cidOf("reply-0"))!;
            const replyReplies = await generator.generateReplyPages(reply, LARGE_PRELOAD_BUDGET);
            if (!replyReplies || !("singlePreloadedPage" in replyReplies))
                throw new Error("expected a single preloaded page for reply replies");
            expect(sortedKeys(replyReplies.singlePreloadedPage)).to.deep.equal(["best"]);
        } finally {
            await context.cleanup();
        }
    });

    it("a 5chan-shaped config generates exactly one post sort and one reply sort", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [{ path: NO_BUMP_KEYWORD_SORT_PATH, options: { noBumpKeywords: "sage" }, preloaded: true }],
                replies: [{ name: "old", preloaded: true }]
            });
            const { cidOf } = await seedComments(context.community, [postWithManyReplies(14), ...manyPosts(14)]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            const generator = getPageGenerator(context.community);

            // Everything fits: the single-chunk shortcut still applies and nothing else is generated
            const smallBoard = await generator.generateCommunityPosts({ preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET });
            if (!smallBoard || !("singlePreloadedPage" in smallBoard)) throw new Error("expected the single preloaded page shortcut");
            expect(sortedKeys(smallBoard.singlePreloadedPage)).to.deep.equal(["active"]);

            // Overflowing the preload budget still generates only the configured sort
            const posts = await generator.generateCommunityPosts({ preloadedPageSizeBytes: SMALL_PRELOAD_BUDGET });
            if (!posts || "singlePreloadedPage" in posts) throw new Error("expected the multi-chunk path for posts");
            expect(sortedKeys(posts.pages)).to.deep.equal(["active"]);
            expect(sortedKeys(posts.pageCids)).to.deep.equal([]);
            expect(sortedKeys(posts.allPageCids)).to.deep.equal(["active"]);

            const post = context.community._dbHandler.queryComment(cidOf("post"))!;
            const postReplies = await generator.generatePostPages(post, SMALL_PRELOAD_BUDGET);
            if (!postReplies || "singlePreloadedPage" in postReplies) throw new Error("expected the multi-chunk path for post replies");
            expect(sortedKeys(postReplies.pages)).to.deep.equal(["old"]);
            expect(sortedKeys(postReplies.pageCids)).to.deep.equal([]);

            const reply = context.community._dbHandler.queryComment(cidOf("reply-0"))!;
            const replyReplies = await generator.generateReplyPages(reply, LARGE_PRELOAD_BUDGET);
            if (!replyReplies || !("singlePreloadedPage" in replyReplies))
                throw new Error("expected a single preloaded page for reply replies");
            expect(sortedKeys(replyReplies.singlePreloadedPage)).to.deep.equal(["old"]);
        } finally {
            await context.cleanup();
        }
    });

    it("keyword no-bump: a reply carrying the keyword does not bump, one without does, and a prose mention does not trigger", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [{ path: NO_BUMP_KEYWORD_SORT_PATH, options: { noBumpKeywords: "sage,nobump" }, preloaded: true }]
            });
            const base = timestamp() - 10_000;
            const { cidOf } = await seedComments(context.community, [
                { label: "saged", timestamp: base + 100, children: [{ label: "sage-reply", content: "sage", timestamp: base + 900 }] },
                {
                    label: "prose",
                    timestamp: base + 200,
                    children: [{ label: "prose-reply", content: "sage is overused", timestamp: base + 800 }]
                },
                { label: "bumped", timestamp: base + 300, children: [{ label: "bump-reply", content: "hello", timestamp: base + 700 }] },
                { label: "quiet", timestamp: base + 400 },
                {
                    label: "saged-then-bumped",
                    timestamp: base + 50,
                    children: [
                        {
                            label: "nobump-reply",
                            content: "first line\nnobump",
                            timestamp: base + 600,
                            children: [{ label: "grandchild", content: "still bumps", timestamp: base + 1000 }]
                        }
                    ]
                }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);

            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!posts || !("singlePreloadedPage" in posts)) throw new Error("expected the single preloaded page shortcut");
            // Scores: saged-then-bumped 1000 (grandchild of a no-bump reply bumps), prose 800, bumped 700, quiet 400, saged 100
            expect(commentCidsOfPage(posts.singlePreloadedPage.active)).to.deep.equal(
                ["saged-then-bumped", "prose", "bumped", "quiet", "saged"].map(cidOf)
            );

            // The built-in active, on the same data, is bumped by the keyword replies
            await editPages(context, { posts: [{ name: "active", preloaded: true }] });
            const builtIn = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!builtIn || !("singlePreloadedPage" in builtIn)) throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(builtIn.singlePreloadedPage.active)).to.deep.equal(
                ["saged-then-bumped", "saged", "prose", "bumped", "quiet"].map(cidOf)
            );
        } finally {
            await context.cleanup();
        }
    });

    it("no entry preloaded ships pages {} with every configured sort in pageCids, even when everything would fit", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, { posts: [{ name: "new" }, { name: "hot" }], replies: [{ name: "old" }] });
            const { cidOf } = await seedComments(context.community, [postWithManyReplies(3), ...manyPosts(3)]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            const generator = getPageGenerator(context.community);

            const posts = await generator.generateCommunityPosts({ preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET });
            if (!posts || "singlePreloadedPage" in posts) throw new Error("expected pageCids-only generation");
            expect(posts.pages).to.deep.equal({});
            expect(sortedKeys(posts.pageCids)).to.deep.equal(["hot", "new"]);

            const post = context.community._dbHandler.queryComment(cidOf("post"))!;
            const postReplies = await generator.generatePostPages(post, LARGE_PRELOAD_BUDGET);
            if (!postReplies || "singlePreloadedPage" in postReplies) throw new Error("expected pageCids-only generation");
            expect(postReplies.pages).to.deep.equal({});
            expect(sortedKeys(postReplies.pageCids)).to.deep.equal(["old"]);
        } finally {
            await context.cleanup();
        }
    });

    it("multiple preloaded sorts share one budget; a sort whose first chunk does not fit drops to pageCids while the others still embed", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [
                    { name: "new", preloaded: true },
                    { name: "old", preloaded: true }
                ]
            });
            const base = timestamp() - 10_000;
            // The newest post is far larger than half the budget, so `new` (newest first) cannot embed its first
            // chunk while `old` (oldest first) fills its half of the budget with the small ones.
            await seedComments(context.community, [
                ...Array.from({ length: 12 }, (_, i) => ({ label: `small-${i}`, contentBytes: 300, timestamp: base + i })),
                { label: "huge-newest", contentBytes: 6 * 1024, timestamp: base + 100 }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            const generator = getPageGenerator(context.community);

            const posts = await generator.generateCommunityPosts({ preloadedPageSizeBytes: SMALL_PRELOAD_BUDGET });
            if (!posts || "singlePreloadedPage" in posts) throw new Error("expected the multi-chunk path for posts");
            expect(sortedKeys(posts.pages)).to.deep.equal(["old"]);
            expect(sortedKeys(posts.pageCids)).to.deep.equal(["new"]);
            // The budget is shared: old's embedded chunk stays within half of it
            expect(Buffer.byteLength(JSON.stringify(posts.pages.old))).to.be.at.most(SMALL_PRELOAD_BUDGET / 2);
        } finally {
            await context.cleanup();
        }
    });

    it("when no preloaded sort fits its share of the budget the record ships pages {} with every sort in pageCids", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [
                    { name: "new", preloaded: true },
                    { name: "old", preloaded: true }
                ]
            });
            const base = timestamp() - 10_000;
            await seedComments(context.community, [
                { label: "huge-oldest", contentBytes: 6 * 1024, timestamp: base },
                ...Array.from({ length: 6 }, (_, i) => ({ label: `small-${i}`, contentBytes: 300, timestamp: base + 1 + i })),
                { label: "huge-newest", contentBytes: 6 * 1024, timestamp: base + 100 }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);

            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: SMALL_PRELOAD_BUDGET
            });
            if (!posts || "singlePreloadedPage" in posts) throw new Error("expected the multi-chunk path for posts");
            expect(posts.pages).to.deep.equal({});
            expect(sortedKeys(posts.pageCids)).to.deep.equal(["new", "old"]);
        } finally {
            await context.cleanup();
        }
    });

    it("pages keys follow the configured order so the first preloaded entry is the client default", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [
                    { name: "old", preloaded: true },
                    { name: "new", preloaded: true },
                    { name: "hot", preloaded: true }
                ]
            });
            await seedComments(context.community, manyPosts(4));
            await updateCommentsThatNeedToBeUpdated(context.community);

            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!posts || !("singlePreloadedPage" in posts)) throw new Error("expected the single preloaded page shortcut");
            expect(Object.keys(posts.singlePreloadedPage)).to.deep.equal(["old", "new", "hot"]);
        } finally {
            await context.cleanup();
        }
    });

    it("maxAge on a non-top sort drops unpinned comments older than the window", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, { posts: [{ name: "new", options: { maxAge: "1h" }, preloaded: true }] });
            const now = timestamp();
            const { cidOf } = await seedComments(context.community, [
                { label: "stale", timestamp: now - 7200 },
                { label: "fresh", timestamp: now - 60 }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);

            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!posts || !("singlePreloadedPage" in posts)) throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(posts.singlePreloadedPage.new)).to.deep.equal([cidOf("fresh")]);
        } finally {
            await context.cleanup();
        }
    });

    it("pinnedFirst true keeps a pinned comment first and inside a maxAge window; false subjects it to the filter and normal ordering", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            const now = timestamp();
            const { cidOf } = await seedComments(context.community, [
                { label: "pinned-stale", timestamp: now - 7200 },
                { label: "fresh-a", timestamp: now - 120 },
                { label: "fresh-b", timestamp: now - 60 }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            context.community._dbHandler["_db"].prepare(`UPDATE commentUpdates SET pinned = 1 WHERE cid = ?`).run(cidOf("pinned-stale"));

            await editPages(context, { posts: [{ name: "new", options: { maxAge: "1h" }, preloaded: true }] });
            const pinnedFirst = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!pinnedFirst || !("singlePreloadedPage" in pinnedFirst)) throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(pinnedFirst.singlePreloadedPage.new)).to.deep.equal(["pinned-stale", "fresh-b", "fresh-a"].map(cidOf));

            await editPages(context, { posts: [{ name: "new", options: { maxAge: "1h", pinnedFirst: "false" }, preloaded: true }] });
            const notPinnedFirst = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!notPinnedFirst || !("singlePreloadedPage" in notPinnedFirst))
                throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(notPinnedFirst.singlePreloadedPage.new)).to.deep.equal(["fresh-b", "fresh-a"].map(cidOf));

            // Without a window, pinnedFirst false just means normal ordering
            await editPages(context, { posts: [{ name: "new", options: { pinnedFirst: "false" }, preloaded: true }] });
            const plainOrder = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!plainOrder || !("singlePreloadedPage" in plainOrder)) throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(plainOrder.singlePreloadedPage.new)).to.deep.equal(["fresh-b", "fresh-a", "pinned-stale"].map(cidOf));
        } finally {
            await context.cleanup();
        }
    });

    it("a flat reply sort is generated for a post's replies and ignored for a depth-1 comment's replies", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, { replies: [{ name: "old", preloaded: true }, { name: "newFlat" }] });
            const { cidOf } = await seedComments(context.community, [postWithManyReplies(14)]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            const generator = getPageGenerator(context.community);

            // A budget the preloaded sort overflows, so the non-preloaded flat sort is materialised (the single-chunk
            // shortcut would otherwise skip it, by design)
            const post = context.community._dbHandler.queryComment(cidOf("post"))!;
            const postReplies = await generator.generatePostPages(post, SMALL_PRELOAD_BUDGET / 2);
            if (!postReplies || "singlePreloadedPage" in postReplies) throw new Error("expected pageCids for the flat sort");
            expect(sortedKeys(postReplies.pages)).to.deep.equal(["old"]);
            expect(sortedKeys(postReplies.pageCids)).to.deep.equal(["newFlat"]);

            const reply = context.community._dbHandler.queryComment(cidOf("reply-0"))!;
            const replyReplies = await generator.generateReplyPages(reply, LARGE_PRELOAD_BUDGET);
            if (!replyReplies || !("singlePreloadedPage" in replyReplies))
                throw new Error("expected only the preloaded sort for reply replies");
            expect(sortedKeys(replyReplies.singlePreloadedPage)).to.deep.equal(["old"]);
        } finally {
            await context.cleanup();
        }
    });

    it("the single-chunk shortcut needs the embedded page to hold every comment: a windowed preloaded sort next to another sort ships pageCids", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, { posts: [{ name: "topDay", preloaded: true }, { name: "topAll" }] });
            const now = timestamp();
            await seedComments(context.community, [
                ...Array.from({ length: 3 }, (_, i) => ({ label: `today-${i}`, timestamp: now - 60 - i })),
                ...Array.from({ length: 3 }, (_, i) => ({ label: `old-${i}`, timestamp: now - 3 * 86400 - i }))
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);

            // Everything would fit in one chunk, but topDay's page holds only today's three posts: a client cannot
            // build topAll from it, so topAll must still be generated
            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!posts || "singlePreloadedPage" in posts) throw new Error("expected pageCids for topAll, not the single-page shortcut");
            expect(sortedKeys(posts.pages)).to.deep.equal(["topDay"]);
            expect(commentCidsOfPage(posts.pages.topDay)).to.have.length(3);
            expect(sortedKeys(posts.pageCids)).to.deep.equal(["topAll"]);
        } finally {
            await context.cleanup();
        }
    });

    it("the single-chunk shortcut still applies when the unfiltered preloaded page holds the whole board next to non-preloaded sorts", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, { posts: [{ name: "hot", preloaded: true }, { name: "new" }, { name: "topAll" }] });
            await seedComments(context.community, manyPosts(3));
            await updateCommentsThatNeedToBeUpdated(context.community);
            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!posts || !("singlePreloadedPage" in posts)) throw new Error("expected the single-page shortcut");
            expect(sortedKeys(posts.singlePreloadedPage)).to.deep.equal(["hot"]);
            expect(commentCidsOfPage(posts.singlePreloadedPage.hot)).to.have.length(3);
        } finally {
            await context.cleanup();
        }
    });

    it("an error while loading the comment set propagates out of generation instead of counting as every sort failing", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            const { cidOf } = await seedComments(context.community, [postWithManyReplies(2), ...manyPosts(2)]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            const generator = getPageGenerator(context.community);

            const postsSpy = vi.spyOn(context.community._dbHandler, "queryPosts").mockImplementation(() => {
                throw new Error("SQLITE_BUSY: database is locked");
            });
            try {
                await expect(generator.generateCommunityPosts({ preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET })).rejects.toThrow(
                    "SQLITE_BUSY"
                );
            } finally {
                postsSpy.mockRestore();
            }

            const post = context.community._dbHandler.queryComment(cidOf("post"))!;
            const repliesSpy = vi.spyOn(context.community._dbHandler, "queryPageCommentsWithResolvedReplies").mockImplementation(() => {
                throw new Error("SQLITE_BUSY: database is locked");
            });
            try {
                await expect(generator.generatePostPages(post, LARGE_PRELOAD_BUDGET)).rejects.toThrow("SQLITE_BUSY");
            } finally {
                repliesSpy.mockRestore();
            }
        } finally {
            await context.cleanup();
        }
    });

    it("a sort whose file throws is skipped and the rest publish; a throwing preloaded sort drops from pages while its siblings remain", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [{ path: THROWING_SORT_PATH, preloaded: true }, { name: "new", preloaded: true }, { name: "old" }]
            });
            await seedComments(context.community, manyPosts(14));
            await updateCommentsThatNeedToBeUpdated(context.community);

            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: SMALL_PRELOAD_BUDGET
            });
            if (!posts || "singlePreloadedPage" in posts) throw new Error("expected the multi-chunk path");
            expect(sortedKeys(posts.pages)).to.deep.equal(["new"]);
            expect(sortedKeys(posts.pageCids)).to.deep.equal(["old"]);
            expect(sortedKeys(posts.failedSorts)).to.deep.equal(["throwing"]);
            expect(posts.failedSorts.throwing.code).to.equal("ERR_PAGE_SORT_FAILED_TO_GENERATE");
            expect((posts.failedSorts.throwing.details.error as Error).message).to.include("score failed on purpose");
        } finally {
            await context.cleanup();
        }
    });

    it("score returning null drops the comment from that sort only, a pinned comment included; other sorts and the CommentUpdate are untouched", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [
                    { path: KEYWORD_FILTER_SORT_PATH, options: { dropKeywords: "hide" }, preloaded: true },
                    { name: "new", preloaded: true }
                ]
            });
            const base = timestamp() - 10_000;
            const { cidOf } = await seedComments(context.community, [
                { label: "kept-old", timestamp: base + 100, children: [{ label: "kept-old-reply", timestamp: base + 150 }] },
                { label: "hidden", content: "hide", timestamp: base + 200, children: [{ label: "hidden-reply", timestamp: base + 250 }] },
                { label: "kept-new", timestamp: base + 300 },
                { label: "hidden-pinned", content: "first line\nhide", timestamp: base + 400 }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            context.community._dbHandler["_db"].prepare(`UPDATE commentUpdates SET pinned = 1 WHERE cid = ?`).run(cidOf("hidden-pinned"));

            const posts = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!posts || !("singlePreloadedPage" in posts)) throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(posts.singlePreloadedPage.filtered)).to.deep.equal(["kept-new", "kept-old"].map(cidOf));
            // The same set under `new`: declining is per sort, and the pinned comment still leads there
            expect(commentCidsOfPage(posts.singlePreloadedPage.new)).to.deep.equal(
                ["hidden-pinned", "kept-new", "hidden", "kept-old"].map(cidOf)
            );
            // Declining touches nothing beyond that sort's pages
            expect(context.community._dbHandler.queryStoredCommentUpdate({ cid: cidOf("hidden") })?.replyCount).to.equal(1);
        } finally {
            await context.cleanup();
        }
    });

    it("requireReplies: a post is scored over its descendants, and a reply over its own subtree", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [{ path: MOST_REPLIES_SORT_PATH, preloaded: true }],
                replies: [{ path: MOST_REPLIES_SORT_PATH, preloaded: true, options: { excludeRemovedComments: "true" } }]
            });
            const base = timestamp() - 10_000;
            const { cidOf } = await seedComments(context.community, [
                {
                    label: "busy",
                    timestamp: base + 100,
                    children: [
                        {
                            label: "r-two",
                            timestamp: base + 200,
                            children: [
                                { label: "r-two-a", timestamp: base + 300 },
                                { label: "r-two-b", timestamp: base + 400 }
                            ]
                        },
                        { label: "r-none", timestamp: base + 500 },
                        { label: "r-removed-child", timestamp: base + 600, children: [{ label: "removed", timestamp: base + 700 }] }
                    ]
                },
                { label: "one-reply", timestamp: base + 800, children: [{ label: "single", timestamp: base + 900 }] },
                { label: "quiet", timestamp: base + 1000 }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            context.community._dbHandler["_db"].prepare(`UPDATE commentUpdates SET removed = 1 WHERE cid = ?`).run(cidOf("removed"));
            const generator = getPageGenerator(context.community);

            // Posts: busy has 6 descendants (the removed one included, issue #407), one-reply 1, quiet 0
            const posts = await generator.generateCommunityPosts({ preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET });
            if (!posts || !("singlePreloadedPage" in posts)) throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(posts.singlePreloadedPage.mostReplies)).to.deep.equal(["busy", "one-reply", "quiet"].map(cidOf));

            // Replies of busy: each reply is scored over its own subtree, the removed grandchild included even though
            // the sort sets excludeRemovedComments, so r-two (2) beats r-removed-child (1) which beats r-none (0)
            const busy = context.community._dbHandler.queryComment(cidOf("busy"))!;
            const busyReplies = await generator.generatePostPages(busy, LARGE_PRELOAD_BUDGET);
            if (!busyReplies || !("singlePreloadedPage" in busyReplies)) throw new Error("expected the single preloaded page shortcut");
            expect(commentCidsOfPage(busyReplies.singlePreloadedPage.mostReplies)).to.deep.equal(
                ["r-two", "r-removed-child", "r-none"].map(cidOf)
            );
        } finally {
            await context.cleanup();
        }
    });

    // Issue #407: the replies a requireReplies sort receives are not reduced by the sort's exclusion options. A removed
    // or deleted reply is a tombstone (docs/protocol/comment-lifecycle.md, "Which replies count"): it and the present
    // replies under it reach `score`, so a package decides what counts, and the community's set equals what a client
    // walks from the reply pages, which keep tombstones. The reference no-bump file follows the same rule as the
    // built-in active: a tombstone or a pending reply does not bump, a present reply under a tombstone does.
    it("requireReplies: removed and deleted replies and the replies under them reach score, even with the posts scope's exclusions", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, {
                posts: [{ path: MOST_REPLIES_SORT_PATH, preloaded: true }, { path: NO_BUMP_KEYWORD_SORT_PATH }],
                replies: [{ name: "newFlat", preloaded: true }]
            });
            const base = timestamp() - 10_000;
            const { cidOf } = await seedComments(context.community, [
                {
                    label: "under-removed",
                    timestamp: base + 100,
                    children: [
                        {
                            label: "removed-reply",
                            timestamp: base + 200,
                            children: [
                                { label: "removed-child-a", timestamp: base + 900 },
                                { label: "removed-child-b", timestamp: base + 300 }
                            ]
                        }
                    ]
                },
                {
                    label: "under-deleted",
                    timestamp: base + 50,
                    children: [
                        { label: "deleted-reply", timestamp: base + 250, children: [{ label: "deleted-child", timestamp: base + 800 }] }
                    ]
                },
                {
                    label: "two-present",
                    timestamp: base + 600,
                    children: [
                        { label: "present-a", timestamp: base + 650 },
                        { label: "present-b", timestamp: base + 700 }
                    ]
                },
                // A tombstone newer than everything under it, and a reply still in the mod queue: neither may bump
                { label: "newest-removed", timestamp: base + 400, children: [{ label: "late-removed", timestamp: base + 1000 }] },
                { label: "newest-pending", timestamp: base + 450, children: [{ label: "late-pending", timestamp: base + 1100 }] }
            ]);
            await updateCommentsThatNeedToBeUpdated(context.community);
            const db = context.community._dbHandler["_db"];
            for (const label of ["removed-reply", "late-removed"])
                db.prepare(`UPDATE commentUpdates SET removed = 1 WHERE cid = ?`).run(cidOf(label));
            db.prepare(`UPDATE commentUpdates SET edit = ? WHERE cid = ?`).run(JSON.stringify({ deleted: true }), cidOf("deleted-reply"));
            const generator = getPageGenerator(context.community);

            const posts = await generator.generateCommunityPosts({ preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET });
            if (!posts) throw new Error("expected post pages");
            const mostRepliesPage = wirePagesFromGeneration(posts).pages.mostReplies;
            // Descendants: under-removed 3 (tombstone + 2 under it), two-present 2, under-deleted 2 (tombstone + 1),
            // newest-pending 1 (not pending yet), newest-removed 1 (the tombstone)
            expect(commentCidsOfPage(mostRepliesPage)).to.deep.equal(
                ["under-removed", "two-present", "under-deleted", "newest-pending", "newest-removed"].map(cidOf)
            );

            // A client walking the reply pages (newFlat keeps tombstones by default) gets the same set and the same order
            const walked: PageIpfs["comments"] = [];
            for (const label of ["under-removed", "under-deleted", "two-present", "newest-removed", "newest-pending"]) {
                const replyPages = await generator.generatePostPages(
                    context.community._dbHandler.queryComment(cidOf(label))!,
                    LARGE_PRELOAD_BUDGET
                );
                if (!replyPages || !("singlePreloadedPage" in replyPages)) throw new Error("expected the single preloaded page shortcut");
                walked.push(...replyPages.singlePreloadedPage.newFlat!.comments);
            }
            expect(walked.map((entry) => entry.commentUpdate.cid)).to.include.members(
                ["removed-reply", "deleted-reply", "late-removed"].map(cidOf)
            );
            const resorted = resortPageLikeAUi({
                comments: [...mostRepliesPage!.comments].reverse(),
                factory: mostRepliesPageSort as PageSortFileFactoryInput,
                pageSortSettings: { name: "mostReplies", options: DEFAULT_RESERVED_OPTIONS.posts },
                baseTimestamp: timestamp(),
                replies: walked
            });
            expect(resorted.map((entry) => entry.commentUpdate.cid)).to.deep.equal(commentCidsOfPage(mostRepliesPage));

            // Now put late-pending in the mod queue (after the client walk: default reply pages hide pending replies), and
            // recompute the posts' lastReplyTimestamp, which the cycle signed before the moderation state was set
            db.prepare(`UPDATE comments SET pendingApproval = 1 WHERE cid = ?`).run(cidOf("late-pending"));
            for (const label of ["under-removed", "under-deleted", "newest-removed", "newest-pending"]) {
                const { lastReplyTimestamp } = context.community._dbHandler.queryCalculatedCommentUpdate({
                    comment: context.community._dbHandler.queryComment(cidOf(label))!
                });
                db.prepare(`UPDATE commentUpdates SET lastReplyTimestamp = ? WHERE cid = ?`).run(lastReplyTimestamp ?? null, cidOf(label));
            }

            // The no-bump package with no keyword set is the built-in active: a present reply under a tombstone bumps,
            // the tombstone itself and a pending reply do not
            await editPages(context, { posts: [{ path: NO_BUMP_KEYWORD_SORT_PATH, preloaded: true }] });
            const byPackage = await generator.generateCommunityPosts({ preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET });
            if (!byPackage || !("singlePreloadedPage" in byPackage)) throw new Error("expected the single preloaded page shortcut");
            await editPages(context, { posts: [{ name: "active", preloaded: true }] });
            const builtIn = await getPageGenerator(context.community).generateCommunityPosts({
                preloadedPageSizeBytes: LARGE_PRELOAD_BUDGET
            });
            if (!builtIn || !("singlePreloadedPage" in builtIn)) throw new Error("expected the single preloaded page shortcut");
            // Bump times 900, 800, 700, 450 (late-pending skipped), 400 (late-removed skipped)
            const expectedActive = ["under-removed", "under-deleted", "two-present", "newest-pending", "newest-removed"].map(cidOf);
            expect(commentCidsOfPage(builtIn.singlePreloadedPage.active)).to.deep.equal(expectedActive);
            expect(commentCidsOfPage(byPackage.singlePreloadedPage.active)).to.deep.equal(expectedActive);
        } finally {
            await context.cleanup();
        }
    });

    it("nested reply trees are reconstructed from the DB for a non-best preloaded reply sort, and a child's newer update re-flags its parent", async () => {
        const context = await createCommunityWithDefaultDb();
        try {
            await editPages(context, { replies: [{ name: "old", preloaded: true }] });
            const { cidOf } = await seedComments(context.community, [
                { label: "post", children: [{ label: "r1", children: [{ label: "r1a" }, { label: "r1b" }] }, { label: "r2" }] }
            ]);
            await regenerateAllCommentUpdates(context.community);
            expect(context.community._dbHandler.queryCommentsToBeUpdated()).to.deep.equal([]);

            const tree = context.community._dbHandler.queryPageCommentsWithResolvedReplies({
                parentCid: cidOf("post"),
                excludeDeletedComments: false,
                excludeRemovedComments: false,
                excludeCommentWithApprovedFalse: false,
                excludeCommentPendingApproval: true,
                preloadedPage: "old",
                baseTimestamp: timestamp()
            });
            const r1 = tree.find((entry) => entry.commentUpdate.cid === cidOf("r1"));
            expect(r1, "r1 should be a direct child of the post").to.exist;
            expect(sortedKeys(r1!.commentUpdate.replies?.pages)).to.deep.equal(["old"]);
            expect(commentCidsOfPage(r1!.commentUpdate.replies?.pages.old)).to.deep.equal([cidOf("r1a"), cidOf("r1b")]);

            // stale_replies must follow whatever sort is preloaded, not a hardcoded `best`
            context.community._dbHandler["_db"]
                .prepare(`UPDATE commentUpdates SET updatedAt = (SELECT updatedAt FROM commentUpdates WHERE cid = ?) + 5 WHERE cid = ?`)
                .run(cidOf("r1"), cidOf("r1a"));
            const flagged = context.community._dbHandler.queryCommentsToBeUpdated().map((row) => row.cid);
            expect(flagged).to.include(cidOf("r1"));
        } finally {
            await context.cleanup();
        }
    });
});
