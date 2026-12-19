import {
    mockPKC,
    publishRandomPost,
    createSubWithNoChallenge,
    resolveWhenConditionIsTrue,
    forceLocalSubPagesToAlwaysGenerateMultipleChunks
} from "../../../dist/node/test/test-util.js";
import { beforeAll, afterAll, it, expect } from "vitest";
import { calculateLocalMfsPathForCommentUpdate } from "../../../dist/node/runtime/node/community/local-community/comment-updates.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { Comment } from "../../../dist/node/publications/comment/comment.js";
import type Database from "better-sqlite3";
import { describeOnKuboHostOnly } from "../../helpers/community-host.js";

// Issue #636. The v49 -> v50 migration purges the comments signed for a `.eth` community name. The migration test
// (v49-to-v50.migration.db.community.test.ts) checks what the migration queues for cleanup, on an in-memory database
// with no node behind it. This one checks the node: a real community with a post, replies and reply pages in kubo is
// upgraded from v49, and afterwards kubo no longer serves the purged post's CommentUpdate file and no longer pins the
// purged comments or their reply pages, while a post that stays keeps both. The second suite kills the process during
// the upgrade.
// The v51 -> v52 migration (issue #669) purges the comments in the format from before the community rename through
// the same two steps, so the first suite runs for it too.
// RPC skipped: reaches into a LocalCommunity's DbHandler, cleanup queue and kubo client.

interface DbHandlerPrivate {
    _db: Database.Database;
    _queueCleanupOfCommentsAMigrationWillPurge: (purged: { where: string; params: string[] }) => void;
    _signedForAnEthName: () => { where: string; params: string[] };
}

// A stopped community's database made to look like one from before an upgrade that purges the given post
const UPGRADES_THAT_PURGE = [
    {
        title: "v49 → v50 DB migration: what kubo holds after the purge (#636)",
        // the post was signed for a .eth name. Its replies are signed for the community itself and go with it
        markPostAndStampVersion: (sqlite: Database.Database, postCid: string) => {
            sqlite.prepare("UPDATE comments SET communityName = 'gone.eth' WHERE cid = ?").run(postCid);
            sqlite.pragma("user_version = 49");
        }
    },
    {
        title: "v51 → v52 DB migration: what kubo holds after the purge (#669)",
        // the post is in the format from before the community rename. Its replies are in the current one and go with it
        markPostAndStampVersion: (sqlite: Database.Database, postCid: string) => {
            sqlite
                .prepare("UPDATE comments SET extraProps = json_object('subplebbitAddress', communityPublicKey) WHERE cid = ?")
                .run(postCid);
            sqlite.pragma("user_version = 51");
        }
    }
];

// Not on a Helia host: No community hosted on Helia has a database as old as v49
describeOnKuboHostOnly.each(UPGRADES_THAT_PURGE)("$title", ({ markPostAndStampVersion }) => {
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

        const stopped = (await pkc.createCommunity({ address })) as LocalCommunity;
        await stopped._dbHandler.initDbIfNeeded();
        const sqlite = (<DbHandlerPrivate>(<unknown>stopped._dbHandler))._db;
        markPostAndStampVersion(sqlite, purgedPostCid);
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

    // No waiting for the 30-minute grace period a superseded cid gets (issue #305): the node stops pinning purged
    // content in the upgrade's first cycle
    it("kubo no longer pins the purged comments or their reply pages after the upgrade's first cycle", async () => {
        for (const cid of [purgedPostCid, ...purgedReplyCids, ...purgedReplyPageCids]) expect(await isPinned(cid), cid).toBe(false);
        expect(await isPinned(keptPostCid), "the kept post").toBe(true);
    }, 300_000);
});

// The cleanup above is queued by the migration, and the queue used to live only in memory: a process that died before
// its first publish cycle had cleaned up lost it, and the purged post's update file stayed in postUpdates for good.
// The queue is now stored with the community's state before the migration changes anything.
// RPC skipped: same reason as above.
// Not on a Helia host: No community hosted on Helia has a database as old as v49
describeOnKuboHostOnly("v49 → v50 DB migration: a process that dies during the upgrade still cleans up (#636)", () => {
    let pkc: PKCType;
    const started: LocalCommunity[] = [];

    const kubo = () => pkc._clientsManager.getDefaultKuboRpcClient()._client;
    const existsInMfs = (mfsPath: string) =>
        kubo()
            .files.stat(mfsPath)
            .then(
                () => true,
                () => false
            );

    // A board with one post whose CommentUpdate file is in postUpdates, stopped and stamped as a v49 database in which
    // that post was signed for a .eth name. Returned with its database open, as start() has it when it migrates
    const boardAtV49WithAPostSignedForEth = async () => {
        const community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        const post = await publishRandomPost({ communityAddress: community.address, pkc });
        let updateFile: string | undefined;
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => {
                const bucket = community._dbHandler.queryCommentUpdateBucketAndReplies({ cid: post.cid! })?.postUpdatesBucket;
                if (!bucket) return false;
                updateFile = calculateLocalMfsPathForCommentUpdate(community, { cid: post.cid! }, bucket);
                return existsInMfs(updateFile);
            }
        });
        const address = community.address;
        await community.stop();

        const stopped = (await pkc.createCommunity({ address })) as LocalCommunity;
        await stopped._dbHandler.initDbIfNeeded();
        const sqlite = (<DbHandlerPrivate>(<unknown>stopped._dbHandler))._db;
        sqlite.prepare("UPDATE comments SET communityName = 'gone.eth'").run();
        sqlite.pragma("user_version = 49");
        return { address, postCid: post.cid!, updateFile: updateFile!, stopped, sqlite };
    };

    const startAndRunACycle = async (address: string) => {
        const community = (await pkc.createCommunity({ address })) as LocalCommunity;
        started.push(community);
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        // a second record, so one whole cycle certainly ran after the start
        const updatedAt = community.updatedAt!;
        await community.edit({ description: `after the upgrade ${Date.now()}` });
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.updatedAt! > updatedAt });
        return community;
    };

    beforeAll(async () => {
        pkc = await mockPKC();
    });

    afterAll(async () => {
        for (const community of started) await community.stop().catch(() => {});
        await pkc?.destroy();
    });

    it("dies after the migration and before its first publish cycle: the next start removes the purged post's update file", async () => {
        const board = await boardAtV49WithAPostSignedForEth();
        // what start() does first. The purge commits here
        await board.stopped._dbHandler.createOrMigrateTablesIfNeeded();
        expect(board.stopped._dbHandler.queryComment(board.postCid), "the post is purged").toBeUndefined();
        // the process dies: no publish cycle, no stop()
        await board.stopped._dbHandler.destoryConnection();

        const community = await startAndRunACycle(board.address);

        expect(await existsInMfs(board.updateFile), "the purged post's update file is still in postUpdates").toBe(false);
        expect([...community._mfsPathsToRemove]).toEqual([]);
    }, 300_000);

    it("dies in the middle of the migration, after commentUpdates was dropped: the next start purges the post and removes its update file", async () => {
        const board = await boardAtV49WithAPostSignedForEth();
        // The first two steps of the migration, then the process dies: the version is still 49, the post is still
        // stored, and the table that says where its update file is has been dropped
        const dbHandler = <DbHandlerPrivate>(<unknown>board.stopped._dbHandler);
        dbHandler._queueCleanupOfCommentsAMigrationWillPurge(dbHandler._signedForAnEthName());
        board.sqlite.exec("DROP TABLE commentUpdates");
        await board.stopped._dbHandler.destoryConnection();

        const community = await startAndRunACycle(board.address);

        expect(community._dbHandler.queryComment(board.postCid), "the post is purged").toBeUndefined();
        expect(await existsInMfs(board.updateFile), "the purged post's update file is still in postUpdates").toBe(false);
    }, 300_000);
});
