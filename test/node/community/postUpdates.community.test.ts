import {
    mockPKC,
    publishRandomPost,
    createSubWithNoChallenge,
    publishRandomReply,
    mockCommentToNotUsePagesForUpdates,
    resolveWhenConditionIsTrue,
    waitTillPostInCommunityPages,
    mockPKCNoDataPathWithOnlyKuboClient,
    forceLocalSubPagesToAlwaysGenerateMultipleChunks,
    publishCommentWithDepth
} from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import Logger from "@pkcprotocol/pkc-logger";
import { describe, it, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";
import type { Comment } from "../../../dist/node/publications/comment/comment.js";
import type { CommentIpfsWithCidDefined } from "../../../dist/node/publications/comment/types.js";

const depthsToTest = [1, 2, 3, 5, 15, 30];

describeSkipIfRpc("community.postUpdates", async () => {
    let pkc: PKC;
    let community: LocalCommunity | RpcLocalCommunity;
    let remotePKC: PKC;
    const replyCidByDepth: Record<number, string> = {};

    beforeAll(async () => {
        pkc = await mockPKC();
        community = await createSubWithNoChallenge({}, pkc);
        community.setMaxListeners(200);
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
    });

    beforeEach(async () => {
        remotePKC = await mockPKCNoDataPathWithOnlyKuboClient();
    });
    afterEach(async () => {
        await remotePKC.destroy();
    });

    afterAll(async () => {
        await community.delete();
        await pkc.destroy();
        for (const depth of Object.keys(replyCidByDepth)) delete replyCidByDepth[Number(depth)];
    });

    it(`community.postUpdates is undefined if there are no comments`, async () => {
        expect(community.postUpdates).to.be.undefined;
    });

    it(`community.postUpdates = {86400} when a post is published`, async () => {
        const post = await publishRandomPost({ communityAddress: community.address, pkc: remotePKC });
        await waitTillPostInCommunityPages(post as Comment & { cid: string }, remotePKC);

        const postRecreated = await remotePKC.createComment({ cid: post.cid });
        await postRecreated.update();
        mockCommentToNotUsePagesForUpdates(postRecreated);

        await resolveWhenConditionIsTrue({ toUpdate: postRecreated, predicate: async () => typeof postRecreated.updatedAt === "number" });
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => Boolean(community.postUpdates) });

        expect(postRecreated._commentUpdateIpfsPath?.endsWith("/update")).to.be.true; // should fetch from post updates directory
        expect(postRecreated.updatedAt).to.be.a("number"); // check for commentUpdate props
        expect(postRecreated.content).to.be.a("string"); // check for CommentIpfs props
        expect(community.postUpdates).to.exist;
        expect(Object.keys(community.postUpdates!)).to.deep.equal(["86400"]);
        await postRecreated.stop();
    });

    depthsToTest.map((depth) => {
        it(`Can publish a reply with depth = ${depth} to a post and fetch updates from its post's pages`, async () => {
            const log = Logger({ namespace: "pkc-js:test:community:postUpdates:publishReplyWithDepth" });

            // is it possibly only failing when reply is fetched using pages?
            const parentCommentInstance = await publishCommentWithDepth({ depth: depth - 1, community });

            await parentCommentInstance.update();
            await resolveWhenConditionIsTrue({
                toUpdate: parentCommentInstance,
                predicate: async () => typeof parentCommentInstance.updatedAt === "number"
            });

            await parentCommentInstance.stop(); // seems like this line fixes the flakiness

            const reply = await publishRandomReply({
                parentComment: parentCommentInstance as CommentIpfsWithCidDefined,
                pkc: remotePKC
            });
            const { cleanup } = await forceLocalSubPagesToAlwaysGenerateMultipleChunks({
                community,
                parentComment: parentCommentInstance
            });

            log("Published reply under comment", parentCommentInstance.cid, "with cid", reply.cid, "and depth", reply.depth);
            expect(reply.depth).to.equal(depth);
            replyCidByDepth[depth] = reply.cid!;

            // is it possible that local community is publishing a parent comment with outdated pageCids
            // maybe we should have a setInterval printing pageCids of parent comment, with local pkc

            log("Creating and updating reply", reply.cid, "and depth", reply.depth);
            const replyRecreated = await remotePKC.createComment({ cid: reply.cid });

            await replyRecreated.update();

            await resolveWhenConditionIsTrue({
                toUpdate: replyRecreated,
                predicate: async () => typeof replyRecreated.updatedAt === "number"
            });

            expect(replyRecreated._commentUpdateIpfsPath).to.be.undefined; // should be undefined for replies since we're not including them in post updates
            expect(replyRecreated.updatedAt).to.be.a("number"); // check for commentUpdate props
            expect(replyRecreated.content).to.be.a("string"); // check for CommentIpfs props

            // Access private properties for testing
            const replyPrivate = replyRecreated as never as Record<string, { _updatingComments: Record<string, Comment> }>;
            const updatingReply = replyPrivate._pkc._updatingComments[replyRecreated.cid!];
            const updatingReplyPrivate = updatingReply as never as Record<string, { _parentFirstPageCidsAlreadyLoaded: Set<string> }>;
            expect(updatingReplyPrivate._clientsManager._parentFirstPageCidsAlreadyLoaded.size).to.be.greaterThan(0);

            expect(Object.keys(community.postUpdates!)).to.deep.equal(["86400"]);

            await replyRecreated.stop();
            await parentCommentInstance.stop();
            await cleanup();
        });
    });

    it(`community.postUpdates moves posts from bucket to more accurate bucket`, async () => {
        // For example, we have a bucket 86400 which is for the last 24 hours,
        // But if we have a new bucket, 43200 for the last 12 hours, the post from previous tests should be moved to it
        const subPrivate = community as never as Record<string, number[]>;
        const currentBuckets = subPrivate._postUpdatesBuckets;
        subPrivate._postUpdatesBuckets = [43200, ...currentBuckets];
        // No write changes the bucket list of a running community, so nothing has asked for a cycle: ask as a write
        // does (issue #643)
        (community as LocalCommunity)._communityUpdateTrigger = true;
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () =>
                Object.keys(community.postUpdates || {}).length === 1 && Object.keys(community.postUpdates!)[0] === "43200"
        });
        expect(Object.keys(community.postUpdates!)).to.deep.equal(["43200"]);
    });

    it(`Can fetch post updates with new bucket`, async () => {
        const postCid = community.posts.pages.hot!.comments[0].cid;
        const post = await remotePKC.createComment({ cid: postCid });
        await post.update();
        mockCommentToNotUsePagesForUpdates(post);

        await resolveWhenConditionIsTrue({ toUpdate: post, predicate: async () => typeof post.updatedAt === "number" });
        expect(post.content).to.be.a("string"); // comment ipfs has been loaded
        expect(post.updatedAt).to.be.a("number"); // comment update has been loaded

        expect(post._commentUpdateIpfsPath).to.be.a("string");
        expect(post._commentUpdateIpfsPath?.endsWith("/update")).to.be.true; // should fetch from post updates directory

        await post.stop();
    });

    depthsToTest.map((depth) => {
        it(`Can fetch updates from reply with depth = ${depth} with new bucket`, async () => {
            const replyCid = replyCidByDepth[depth];

            // Create and update the reply comment
            expect(replyCid).to.be.a("string");
            const reply = await remotePKC.createComment({ cid: replyCid });
            await reply.update();

            // Wait for CommentIpfs update
            await resolveWhenConditionIsTrue({ toUpdate: reply, predicate: async () => typeof reply.updatedAt === "number" });
            expect(reply.content).to.be.a("string"); // should load commentIpfs
            expect(reply.updatedAt).to.be.a("number"); // should load commentUpdate
            expect(reply._commentUpdateIpfsPath).to.be.undefined; // should be undefined for replies since we're not including them in post updates

            // Cleanup
            await reply.stop();
        });
    });
});
