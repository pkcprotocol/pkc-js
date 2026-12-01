import {
    mockPKC,
    publishRandomPost,
    createSubWithNoChallenge,
    resolveWhenConditionIsTrue,
    forceLocalSubPagesToAlwaysGenerateMultipleChunks
} from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import { beforeAll, afterAll, it, expect } from "vitest";
import { calculateLocalMfsPathForCommentUpdate } from "../../../dist/node/runtime/node/community/local-community/comment-updates.js";
import { unpinStaleCids } from "../../../dist/node/runtime/node/community/local-community/cleanup.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { Comment } from "../../../dist/node/publications/comment/comment.js";
import type Database from "better-sqlite3";

// Issue #636. The v49 -> v50 migration purges the comments signed for a `.eth` community name. The migration test
// (v49-to-v50.migration.db.community.test.ts) checks what the migration queues for cleanup, on an in-memory database
// with no node behind it. This one checks the node: a real community with a post, replies and reply pages in kubo is
// upgraded from v49, and afterwards kubo no longer serves the purged post's CommentUpdate file and no longer pins the
// purged comments or their reply pages, while a post that stays keeps both.
// RPC skipped: reaches into a LocalCommunity's DbHandler, cleanup queue and kubo client.

interface DbHandlerPrivate {
    _db: Database.Database;
}

describeSkipIfRpc("v49 → v50 DB migration: what kubo holds after the purge (#636)", () => {
    let pkc: PKCType;
    let community: LocalCommunity;
    let purgedPostCid: string;
    let keptPostCid: string;
    let purgedReplyCids: string[];
    let purgedReplyPageCids: string[];
    let purgedPostUpdateFile: string;
    let keptPostUpdateFile: string;

    const kubo = () => pkc._clientsManager.getDefaultKuboRpcClient()._client;
    const existsInMfs = (mfsPath: string) =>
        kubo()
            .files.stat(mfsPath)
            .then(
                () => true,
                () => false
            );
    const isPinned = async (cid: string): Promise<boolean> => {
        try {
            for await (const pin of kubo().pin.ls({ paths: [cid] })) void pin;
            return true;
        } catch {
            return false; // kubo throws for a cid that is not pinned
        }
    };
    const updateFileOf = (cid: string) => {
        const bucket = community._dbHandler.queryCommentUpdateBucketAndReplies({ cid })?.postUpdatesBucket;
        return bucket ? calculateLocalMfsPathForCommentUpdate(community, { cid }, bucket) : undefined;
    };
    const replyPageCidsOf = (cid: string): string[] => {
        const replies = community._dbHandler.queryCommentUpdateBucketAndReplies({ cid })?.replies;
        return Object.values(replies ?? {}).flatMap((sort) => (sort && "allPageCids" in sort ? sort.allPageCids ?? [] : []));
    };

    beforeAll(async () => {
        pkc = await mockPKC();
        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

        const keptPost = await publishRandomPost({ communityAddress: community.address, pkc });
        const purgedPost: Comment = await publishRandomPost({ communityAddress: community.address, pkc });
        keptPostCid = keptPost.cid!;
        purgedPostCid = purgedPost.cid!;

        // Replies under the post that will be purged, spread over more than one page so reply pages exist in kubo
        await purgedPost.update();
        await resolveWhenConditionIsTrue({ toUpdate: purgedPost, predicate: async () => typeof purgedPost.updatedAt === "number" });
        const { cleanup } = await forceLocalSubPagesToAlwaysGenerateMultipleChunks({ community, parentComment: purgedPost });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => {
                const purgedFile = updateFileOf(purgedPostCid);
                const keptFile = updateFileOf(keptPostCid);
                return (
                    replyPageCidsOf(purgedPostCid).length > 0 &&
                    Boolean(purgedFile && keptFile) &&
                    (await existsInMfs(purgedFile!)) &&
                    (await existsInMfs(keptFile!))
                );
            }
        });
        cleanup();
        await purgedPost.stop();

        purgedPostUpdateFile = updateFileOf(purgedPostCid)!;
        keptPostUpdateFile = updateFileOf(keptPostCid)!;
        purgedReplyPageCids = replyPageCidsOf(purgedPostCid);
        const sqliteOfStarted = (<DbHandlerPrivate>(<unknown>community._dbHandler))._db;
        purgedReplyCids = (<{ cid: string }[]>(
            sqliteOfStarted.prepare("SELECT cid FROM comments WHERE postCid = ? AND depth > 0").all(purgedPostCid)
        )).map((row) => row.cid);
        const address = community.address;
        await community.stop();

        // The same database as a v49 one in which that post was signed for a .eth name. Its replies are signed for the
        // community itself and go with it
        const stopped = (await pkc.createCommunity({ address })) as LocalCommunity;
        await stopped._dbHandler.initDbIfNeeded();
        const sqlite = (<DbHandlerPrivate>(<unknown>stopped._dbHandler))._db;
        sqlite.prepare("UPDATE comments SET communityName = 'gone.eth' WHERE cid = ?").run(purgedPostCid);
        sqlite.pragma("user_version = 49");
        await stopped._dbHandler.destoryConnection();
    }, 600_000);

    afterAll(async () => {
        await community?.stop().catch(() => {});
        await pkc?.destroy();
    });

    it("before the upgrade kubo serves the post's update file and pins the post, its replies and its reply pages", async () => {
        expect(purgedReplyCids.length, "replies under the post").toBeGreaterThan(0);
        expect(purgedReplyPageCids.length, "reply pages of the post").toBeGreaterThan(0);
        expect(await existsInMfs(purgedPostUpdateFile)).toBe(true);
        for (const cid of [purgedPostCid, ...purgedReplyCids, ...purgedReplyPageCids]) expect(await isPinned(cid), cid).toBe(true);
    });

    it("after the upgrade's first cycle the purged post's update file is gone from postUpdates and the kept post's is there", async () => {
        community = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        // a second record, so one whole cycle certainly ran after the migration
        const updatedAt = community.updatedAt!;
        await community.edit({ description: `after the upgrade ${Date.now()}` });
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.updatedAt! > updatedAt });

        for (const cid of [purgedPostCid, ...purgedReplyCids]) expect(community._dbHandler.queryComment(cid), cid).toBeUndefined();
        expect(community._dbHandler.queryComment(keptPostCid)).toBeDefined();
        expect(await existsInMfs(purgedPostUpdateFile), "the purged post's update file").toBe(false);
        expect(await existsInMfs(keptPostUpdateFile), "the kept post's update file").toBe(true);
    }, 300_000);

    it("kubo no longer pins the purged comments or their reply pages once the unpin grace period is over", async () => {
        // The migration only unpins (it removes no block), so these wait out the 30-minute reader grace period of
        // unpinStaleCids like any other stale cid. Skipped here instead of waited for
        await unpinStaleCids(community, { bypassGracePeriod: true });

        for (const cid of [purgedPostCid, ...purgedReplyCids, ...purgedReplyPageCids]) expect(await isPinned(cid), cid).toBe(false);
        expect(await isPinned(keptPostCid), "the kept post").toBe(true);
    }, 300_000);
});
