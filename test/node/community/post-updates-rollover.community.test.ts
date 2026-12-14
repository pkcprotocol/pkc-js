import { expect, it, vi } from "vitest";
import { createSubWithNoChallenge, mockPKC, publishVote, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import { seedLargeBoard } from "../../manual-e2e/large-board-seeder.js";

// RPC owns the host clock and SQLite connection. These checks need the same process as the publish loop.
describeSkipIfRpc("postUpdates age rollover", () => {
    it("moves one file without re-signing the author's 84 threads", async () => {
        const pkc = await mockPKC({ publishInterval: 120_000 });
        const community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        const db = community._dbHandler;
        try {
            await db.initDbIfNeeded();
            await db.createOrMigrateTablesIfNeeded();
            const first = Math.floor(Date.now() / 1000) - 86400 + 300;
            // All posts have the same author. A second author writes a reply under each post.
            await seedLargeBoard({
                community,
                pkc,
                posts: 84,
                minReplies: 1,
                maxReplies: 1,
                postsPerAuthor: 42,
                firstPostTimestamp: first
            });
            db["_backfillApprovedCommentNumbers"]();
            const cid = db._db.prepare("SELECT cid FROM comments WHERE depth = 0 ORDER BY timestamp LIMIT 1").pluck().get() as string;
            await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => Boolean(community.postUpdates?.["86400"]) });
            const kubo = community._clientsManager.getDefaultKuboRpcClient()._client;
            const path = (bucket: number) => `/${community.address}/postUpdates/${bucket}/${cid}/update`;
            const oldFile = await kubo.files.stat(path(86400));
            const oldRow = db.queryStoredCommentUpdate({ cid });
            const upserts = vi.spyOn(db, "upsertCommentUpdates");
            const now = Date.now;
            let offset = (first + 86401) * 1000 - now();
            vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
            expect(db.queryPostsWithOutdatedBuckets(community._postUpdatesBuckets).map((post) => post.cid)).toEqual([cid]);
            community._communityUpdateTrigger = true;
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => Boolean(community.postUpdates?.["604800"]) });

            expect(upserts.mock.calls.flatMap(([rows]) => rows).filter((row) => row.postUpdatesBucket)).toHaveLength(0);
            expect(db.queryStoredCommentUpdate({ cid })).toEqual({ ...oldRow, postUpdatesBucket: 604800 });
            expect((await kubo.files.stat(path(604800))).cid.toString()).toBe(oldFile.cid.toString());
            await expect(kubo.files.stat(path(86400))).rejects.toThrow("file does not exist");
            expect(db.queryCidsToBeUpdatedByDepth().size).toBe(0);

            // Next minute a real vote wakes the host at the cutoff. The new bucket must get
            // the freshly signed update, even though the post was also due to move.
            offset += 60_000;
            const [next] = db.queryPostsWithOutdatedBuckets(community._postUpdatesBuckets);
            const previousWeek = community.postUpdates!["604800"];
            await publishVote({ commentCid: next.cid, communityAddress: community.address, vote: 1, pkc });
            await resolveWhenConditionIsTrue({
                toUpdate: community,
                predicate: async () => community.postUpdates?.["604800"] !== previousWeek
            });
            const chunks: Uint8Array[] = [];
            for await (const chunk of kubo.cat(`/ipfs/${community.postUpdates!["604800"]}/${next.cid}/update`)) chunks.push(chunk);
            expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({ cid: next.cid, upvoteCount: 1 });
        } finally {
            vi.restoreAllMocks();
            await community.delete();
            await pkc.destroy();
        }
    }, 120_000);
});
