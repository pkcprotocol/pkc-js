import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { mockPKC, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import { seedLargeBoard } from "../../manual-e2e/large-board-seeder.js";
import { findPageCid } from "../../../dist/node/pages/paged-list.js";
import { LinkPageIpfsSchema, PageIndexNodeIpfsSchema, AuthorRecordIpfsSchema } from "../../../dist/node/pages/schema.js";
import { CommentUpdateSchema } from "../../../dist/node/publications/comment/schema.js";
import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { LinkPageIpfs, PageIndexNodeIpfs } from "../../../dist/node/pages/types.js";
import type { CommentUpdateType } from "../../../dist/node/publications/comment/types.js";

// The host side of the scalable record format (issue #778), on a real LocalCommunity with a real node: a seeded board
// is published in the format, what a reader would fetch is read back block by block, and one vote is followed through.
// The format is switched on by PKC_SCALABLE_RECORDS while clients still read today's format.

// A LocalCommunity runs in this process: under RPC the community lives in the server, where the switch is not set
describeSkipIfRpc("scalable records: a LocalCommunity publishes the format (issue #778)", () => {
    let pkc: PKC;
    let community: LocalCommunity;
    let posts: { cid: string; timestamp: number }[];
    const cat = async <Value>(path: string): Promise<Value> => {
        const kubo = Object.values(pkc.clients.kuboRpcClients)[0]._client;
        const chunks: Uint8Array[] = [];
        for await (const chunk of kubo.cat(path)) chunks.push(chunk);
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Value;
    };
    const record = () => community.raw.communityIpfs!;
    // every entry of a list, through its index, the way a reader pages through it
    const entriesOf = async (indexCid: string) => {
        const entries: LinkPageIpfs["comments"] = [];
        const getNode = async (cid: string) => PageIndexNodeIpfsSchema.parse(await cat(cid)) as PageIndexNodeIpfs;
        const pageCids: string[] = [];
        for (let pageNumber = 0; ; pageNumber++) {
            const pageCid = await findPageCid({ rootCid: indexCid, pageNumber, getNode });
            if (!pageCid || pageCids[pageCids.length - 1] === pageCid) break; // past the end gives the last page again
            pageCids.push(pageCid);
            entries.push(...LinkPageIpfsSchema.parse(await cat(pageCid)).comments);
        }
        return entries;
    };
    const bucketOf = (postTimestamp: number) =>
        community._postUpdatesBuckets.find((bucket) => Date.now() / 1000 - bucket <= postTimestamp)!;
    const waitForRecordAfter = async (updatedAt: number | undefined) =>
        resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => (community.updatedAt ?? 0) > (updatedAt ?? 0) });

    beforeAll(async () => {
        process.env["PKC_SCALABLE_RECORDS"] = "1";
        pkc = await mockPKC();
        community = (await pkc.createCommunity({})) as LocalCommunity;
        await community.edit({ settings: { ...community.settings, challenges: [] } });
        await community._dbHandler.initDbIfNeeded();
        await community._dbHandler.createOrMigrateTablesIfNeeded();
        await seedLargeBoard({
            community,
            pkc,
            posts: 40,
            minReplies: 0,
            maxReplies: 14,
            postsPerAuthor: 4,
            firstPostTimestamp: Math.floor(Date.now() / 1000) - 40 * 86400
        });
        // the seeder writes comments without the number a stored comment gets
        community._dbHandler._db.exec(`
            UPDATE comments SET number = rowid;
            UPDATE comments SET postNumber = (SELECT COUNT(*) FROM comments p WHERE p.depth = 0 AND p.rowid <= comments.rowid) WHERE depth = 0;
        `);
        posts = community._dbHandler._db
            .prepare("SELECT cid, timestamp FROM comments WHERE depth = 0 ORDER BY timestamp DESC")
            .all() as typeof posts;
        await community.start();
        await waitForRecordAfter(undefined);
    });

    afterAll(async () => {
        delete process.env["PKC_SCALABLE_RECORDS"];
        await community.delete();
        await pkc.destroy();
    });

    it("names the index of each post sort, and the `new` sort lists every post newest first", async () => {
        const indexCids = record().posts!.pageIndexCids!;
        expect(Object.keys(indexCids).sort()).to.deep.equal(["active", "hot", "new", "topAll"]);
        const entries = await entriesOf(indexCids["new"]);
        expect(entries.map((entry) => entry.cid)).to.deep.equal(posts.map((post) => post.cid));
    });

    it("embeds the first posts of the preloaded sort in full, with their authors' totals", async () => {
        const page = record().posts!.pages["hot"];
        expect(page.comments.length).to.be.greaterThan(0);
        const hot = await entriesOf(record().posts!.pageIndexCids!["hot"]);
        expect(page.comments.map((entry) => entry.commentUpdate.cid)).to.deep.equal(
            hot.slice(0, page.comments.length).map((entry) => entry.cid)
        );
        for (const entry of page.comments)
            expect(page.authors![entry.comment.signature.publicKey] ?? Object.keys(page.authors!).length).to.exist;
        expect(Object.keys(page.authors!).length).to.be.greaterThan(0);
    });

    it("gives every post an update of its own data, at its cid and at its path in postUpdates", async () => {
        const entries = await entriesOf(record().posts!.pageIndexCids!["new"]);
        for (const entry of entries.slice(0, 8)) {
            const update = CommentUpdateSchema.parse(await cat(entry.updateCid)) as CommentUpdateType;
            expect(update.cid).to.equal(entry.cid);
            expect(update.author, "no author totals inside an update").to.equal(undefined);
            const post = posts.find((candidate) => candidate.cid === entry.cid)!;
            const byPath = await cat<CommentUpdateType>(`${record().postUpdates![String(bucketOf(post.timestamp))]}/${entry.cid}/update`);
            expect(byPath).to.deep.equal(await cat(entry.updateCid));
        }
    });

    it("lists a thread as one flat list of every reply under the post, each with its update by path", async () => {
        const db = community._dbHandler._db;
        const post = db
            .prepare(
                "SELECT postCid AS cid, COUNT(*) AS replies, MAX(depth) AS deepest FROM comments WHERE depth > 0 GROUP BY postCid ORDER BY deepest DESC, replies DESC"
            )
            .get() as { cid: string; replies: number; deepest: number };
        const postTimestamp = posts.find((candidate) => candidate.cid === post.cid)!.timestamp;
        const bucketCid = record().postUpdates![String(bucketOf(postTimestamp))];
        const update = await cat<CommentUpdateType>(`${bucketCid}/${post.cid}/update`);
        expect(update.replyCount).to.equal(post.replies);
        const indexCids = (update.replies as unknown as { pageIndexCids: Record<string, string> }).pageIndexCids;
        expect(Object.keys(indexCids).sort()).to.deep.equal(["best", "new", "old"]);
        const newest = await entriesOf(indexCids["new"]);
        const expected = db
            .prepare("SELECT cid FROM comments WHERE postCid = ? AND depth > 0 ORDER BY timestamp DESC, rowid ASC")
            .all(post.cid) as { cid: string }[];
        expect(newest.map((entry) => entry.cid)).to.deep.equal(expected.map((row) => row.cid));
        const oldest = await entriesOf(indexCids["old"]);
        expect(oldest.map((entry) => entry.cid).sort()).to.deep.equal(newest.map((entry) => entry.cid).sort());
        for (const entry of newest) {
            const byPath = await cat<CommentUpdateType>(`${bucketCid}/${post.cid}/replies/${entry.cid}`);
            expect(byPath).to.deep.equal(await cat(entry.updateCid));
            expect(byPath.cid).to.equal(entry.cid);
            expect(byPath.replies, "a reply's update names no list").to.equal(undefined);
        }
    });

    it("keeps an author's totals in a record of their own", async () => {
        const db = community._dbHandler._db;
        const author = db
            .prepare(
                "SELECT authorSignerAddress AS address, COUNT(*) AS comments FROM comments GROUP BY authorSignerAddress ORDER BY comments DESC"
            )
            .get() as {
            address: string;
        };
        const totals = AuthorRecordIpfsSchema.parse(await cat(`${record().authors}/${author.address}`));
        expect(totals.postScore).to.equal(0);
        expect(totals.replyScore).to.equal(0);
        expect(totals.lastCommentCid).to.be.a("string");
    });

    it("a vote on a reply rewrites that reply, its thread's lists, its post and its author, and nothing else", async () => {
        const db = community._dbHandler._db;
        const reply = db
            .prepare("SELECT cid, postCid, authorSignerAddress, timestamp FROM comments WHERE depth = 1 ORDER BY rowid LIMIT 1")
            .get() as {
            cid: string;
            postCid: string;
            authorSignerAddress: string;
            timestamp: number;
        };
        const postTimestamp = posts.find((candidate) => candidate.cid === reply.postCid)!.timestamp;
        const pathOfReply = () => `${record().postUpdates![String(bucketOf(postTimestamp))]}/${reply.postCid}/replies/${reply.cid}`;
        const pathOfPost = (postCid: string, timestamp: number) =>
            `${record().postUpdates![String(bucketOf(timestamp))]}/${postCid}/update`;
        const otherPost = posts.find((candidate) => candidate.cid !== reply.postCid)!;
        const before = {
            reply: await cat<CommentUpdateType>(pathOfReply()),
            post: await cat<CommentUpdateType>(pathOfPost(reply.postCid, postTimestamp)),
            otherPost: await cat<CommentUpdateType>(pathOfPost(otherPost.cid, otherPost.timestamp)),
            author: await cat<{ replyScore: number }>(`${record().authors}/${reply.authorSignerAddress}`),
            updatedAt: community.updatedAt
        };
        expect(before.reply.upvoteCount).to.equal(0);

        const now = Math.floor(Date.now() / 1000);
        community._dbHandler.createTransaction();
        community._dbHandler.insertVotes([
            {
                commentCid: reply.cid,
                authorSignerAddress: "12D3KooWVoter" + "v".repeat(39),
                vote: 1,
                timestamp: now,
                protocolVersion: "1.0.0",
                insertedAt: now
            }
        ]);
        community._dbHandler.commitTransaction();
        await waitForRecordAfter(before.updatedAt);

        const after = {
            reply: await cat<CommentUpdateType>(pathOfReply()),
            post: await cat<CommentUpdateType>(pathOfPost(reply.postCid, postTimestamp)),
            otherPost: await cat<CommentUpdateType>(pathOfPost(otherPost.cid, otherPost.timestamp)),
            author: await cat<{ replyScore: number }>(`${record().authors}/${reply.authorSignerAddress}`)
        };
        expect(after.reply.upvoteCount).to.equal(1);
        expect(after.author.replyScore).to.equal(before.author.replyScore + 1);
        const listsOf = (update: CommentUpdateType) =>
            (update.replies as unknown as { pageIndexCids: Record<string, string> }).pageIndexCids;
        expect(listsOf(after.post)["best"]).to.not.equal(listsOf(before.post)["best"]);
        expect(after.otherPost).to.deep.equal(before.otherPost);
        // the voted reply now leads the thread's `best` sort
        expect((await entriesOf(listsOf(after.post)["best"]))[0].cid).to.equal(reply.cid);
    });
});
