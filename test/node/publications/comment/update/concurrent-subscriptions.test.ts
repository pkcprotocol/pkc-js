import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PKC from "../../../../../dist/node/index.js";
import type { PKC as PKCType } from "../../../../../dist/node/pkc/pkc.js";
import { calculateIpfsCid } from "../../../../../dist/node/ipfs-cid.js";
import { getPKCAddressFromPublicKeySync } from "../../../../../dist/node/signer/util.js";
import namedCommunity from "../../../../fixtures/signatures/community/valid_community_ipfs_new_format_with_name.json" with { type: "json" };
import { trackUpdatingCommunity } from "../../../../../dist/node/pkc/tracked-instance-registry-util.js";
import { CommentClientsManager } from "../../../../../dist/node/publications/comment/comment-client-manager.js";
import { CommunityClientsManager } from "../../../../../dist/node/community/community-client-manager.js";
import { CommunityIpfsSchema } from "../../../../../dist/node/community/schema.js";
import { CommentIpfsSchema, CommentUpdateSchema } from "../../../../../dist/node/publications/comment/schema.js";
import communityFixture from "../../../../fixtures/signatures/community/valid_community_ipfs_new_format.json" with { type: "json" };
import postFixture from "../../../../fixtures/signatures/comment/valid_comment_with_replies_raw.json" with { type: "json" };

// Stored comments as loaded by a feed or thread: each already has its immutable record,
// but none of the mutable updates. Deliver the first parent update only after everyone
// has subscribed, without a second network poll that could hide a missed first update.
describe("concurrent cold subscriptions (#516)", () => {
    let pkc: PKCType;
    const { comment, commentUpdate } = postFixture.raw;
    const createStored = ({ comment, commentUpdate }: { comment: unknown; commentUpdate: { cid: string } }) =>
        pkc.createComment({ ...CommentIpfsSchema.parse(comment), cid: commentUpdate.cid });
    const posts = communityFixture.posts.pages.hot.comments.slice(0, 3);

    beforeEach(async () => {
        vi.spyOn(CommunityClientsManager.prototype, "updateOnce").mockResolvedValue(undefined);
        pkc = await PKC({
            noData: true,
            ipfsGatewayUrls: ["http://127.0.0.1:23426"],
            httpRoutersOptions: [],
            pubsubKuboRpcClientsOptions: []
        });
    });

    afterEach(async () => {
        await pkc.destroy();
        vi.restoreAllMocks();
    });

    it("a CID-only subscriber receives a simultaneous stored record exactly once", async () => {
        const stored = await createStored(postFixture.raw);
        const byCid = await pkc.createComment({ cid: commentUpdate.cid });
        pkc._memCaches.commentIpfs.set(commentUpdate.cid, CommentIpfsSchema.parse(comment));
        const onUpdate = vi.fn();
        byCid.on("update", onUpdate);
        await Promise.all([stored.update(), byCid.update()]);
        await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled());
        expect(stored._updatingCommentInstance?.comment).not.to.equal(byCid._updatingCommentInstance?.comment);
        expect(byCid.raw.comment).to.deep.equal(stored.raw.comment);
        expect(onUpdate).toHaveBeenCalledTimes(1);
        await Promise.all([stored.stop(), byCid.stop()]);
    });

    it("a concurrent caller-supplied body cannot replace the verified CID-only result", async () => {
        const unverified = await createStored({ comment: { ...comment, content: "inconsistent body" }, commentUpdate });
        const byCid = await pkc.createComment({ cid: commentUpdate.cid });
        pkc._memCaches.commentIpfs.set(commentUpdate.cid, CommentIpfsSchema.parse(comment));
        await Promise.all([unverified.update(), byCid.update()]);
        await vi.waitFor(() => expect(byCid.raw.comment?.content).to.equal(comment.content));
        expect(unverified.raw.comment?.content).to.equal("inconsistent body");
        await Promise.all([unverified.stop(), byCid.stop()]);
        expect(pkc._updatingComments.size()).to.equal(0);
    });

    it("a stalled CID-only fetch does not hold up a stored post that starts alongside it", async () => {
        const byCid = await pkc.createComment({ cid: commentUpdate.cid });
        const stored = await createStored(postFixture.raw);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(CommentClientsManager.prototype, "fetchAndVerifyCommentCid").mockImplementationOnce(async () => {
            await gate;
            return CommentIpfsSchema.parse(comment);
        });
        try {
            await Promise.all([byCid.update(), stored.update()]);
            await vi.waitFor(() => expect(pkc._updatingCommunities.size()).to.equal(1));
            expect(byCid.raw.comment).to.be.undefined;
            expect(stored._updatingCommentInstance?.comment).not.to.equal(byCid._updatingCommentInstance?.comment);
        } finally {
            release();
        }
        await vi.waitFor(() => expect(byCid.raw.comment?.content).to.equal(comment.content));
        await Promise.all([byCid.stop(), stored.stop()]);
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("different caller-supplied mutable data cannot spread between cold loads", async () => {
        const [a, b] = await Promise.all([createStored(postFixture.raw), createStored(postFixture.raw)]);
        a._initCommentUpdate({ ...CommentUpdateSchema.parse(commentUpdate), upvoteCount: 1234567 });
        await Promise.all([a.update(), b.update()]);
        expect(b.upvoteCount).to.be.undefined;
        expect(b.raw.commentUpdate).to.be.undefined;
        await Promise.all([a.stop(), b.stop()]);
        expect(pkc._updatingComments.size()).to.equal(0);
    });

    it("all siblings receive their own update from one post", async () => {
        pkc._memCaches.commentIpfs.set(commentUpdate.cid, CommentIpfsSchema.parse(comment));
        const entries = commentUpdate.replies.pages.best.comments;
        const replies = await Promise.all(entries.map(createStored));
        await Promise.all(replies.map((reply) => reply.update()));
        await vi.waitFor(() => expect(pkc._updatingCommunities.size()).to.equal(1));
        const parents = pkc._updatingComments.values().filter((candidate) => candidate.cid === commentUpdate.cid);
        expect(parents).to.have.length(1);
        const [parent] = parents;
        expect(parent._numOfListenersForUpdatingInstance).to.equal(replies.length);

        const [community] = pkc._updatingCommunities.values();
        community.raw.communityIpfs = CommunityIpfsSchema.parse(communityFixture);
        parent._initCommentUpdate(CommentUpdateSchema.parse(commentUpdate), community.raw.communityIpfs);
        parent.emit("update", parent);
        await vi.waitFor(() =>
            expect(replies.map((reply) => reply.raw.commentUpdate?.cid)).to.deep.equal(entries.map((entry) => entry.commentUpdate.cid))
        );

        await replies[0].stop();
        expect(parent._numOfListenersForUpdatingInstance).to.equal(replies.length - 1);
        expect(parent.state).to.equal("updating");
        await Promise.all(replies.slice(1).map((reply) => reply.stop()));
        expect(parent._numOfListenersForUpdatingInstance).to.equal(0);
        expect(pkc._updatingComments.size()).to.equal(0);
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("posts attach directly to the first community loop and release it independently", async () => {
        const comments = await Promise.all(posts.map(createStored));
        const create = vi.spyOn(pkc, "createCommunity");
        await Promise.all(comments.map((post) => post.update()));
        await vi.waitFor(() => expect(pkc._updatingCommunities.values()[0]?._numOfListenersForUpdatingInstance).to.equal(comments.length));
        expect(create).toHaveBeenCalledTimes(2); // one mirror and its shared updating community
        const [community] = pkc._updatingCommunities.values();
        await comments[0].stop();
        expect(community._numOfListenersForUpdatingInstance).to.equal(2);
        community.initCommunityIpfsPropsNoMerge(CommunityIpfsSchema.parse(communityFixture));
        community.updateCid = communityFixture.statsCid;
        community.emit("update", community);
        await vi.waitFor(() =>
            expect(comments.map((post) => post.raw.commentUpdate?.cid)).to.deep.equal([undefined, comments[1].cid, comments[2].cid])
        );
        await Promise.all(comments.slice(1).map((post) => post.stop()));
        expect(community._numOfListenersForUpdatingInstance).to.equal(0);
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("a cancelled first post does not cancel its siblings or leave listeners behind", async () => {
        const [first, second, third] = await Promise.all(posts.map(createStored));
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const create = pkc.createCommunity.bind(pkc);
        const creating = vi.spyOn(pkc, "createCommunity").mockImplementationOnce(async (...args) => {
            const candidate = await create(...args);
            await gate;
            return candidate;
        });
        await first.update();
        await vi.waitFor(() => expect(creating).toHaveBeenCalledTimes(1));
        await Promise.all([second.update(), third.update()]);
        await first.stop();
        try {
            await vi.waitFor(() => expect(pkc._updatingCommunities.values()[0]?._numOfListenersForUpdatingInstance).to.equal(2));
        } finally {
            release();
        }
        await new Promise((resolve) => setImmediate(resolve));
        expect(pkc._updatingCommunities.size()).to.equal(1);
        await Promise.all([second.stop(), third.stop()]);
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("a failed parent creation leaves another post free to attach and the first free to retry", async () => {
        const [a, b] = await Promise.all(posts.slice(0, 2).map(createStored));
        vi.spyOn(pkc, "createCommunity").mockRejectedValueOnce(new Error("first attach failed"));
        await Promise.all([a.update(), b.update()]);
        await vi.waitFor(() => expect(pkc._updatingCommunities.size()).to.equal(1));
        const [shared] = pkc._updatingCommunities.values();
        expect(shared._numOfListenersForUpdatingInstance).to.equal(1);
        await a.stop();
        await a.update();
        await vi.waitFor(() => expect(shared._numOfListenersForUpdatingInstance).to.equal(2));
        await Promise.all([a.stop(), b.stop()]);
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("counts the first post when its community becomes the tracked instance itself", async () => {
        const [a, b] = await Promise.all(posts.slice(0, 2).map(createStored));
        // Like a hosted LocalCommunity, this parent updates in place instead of
        // creating a private mirror that holds a reference on the first post's behalf.
        const create = pkc.createCommunity.bind(pkc);
        vi.spyOn(pkc, "createCommunity").mockImplementationOnce(async (...args) => {
            const parent = await create(...args);
            trackUpdatingCommunity(pkc, parent);
            return parent;
        });
        await Promise.all([a.update(), b.update()]);
        await vi.waitFor(() => expect(pkc._updatingCommunities.values()[0]?._numOfListenersForUpdatingInstance).to.equal(2));
        const [shared] = pkc._updatingCommunities.values();
        await b.stop();
        expect(shared.state).to.equal("updating");
        expect(shared._numOfListenersForUpdatingInstance).to.equal(1);
        await a.stop();
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("a stopped attach cannot overwrite a restarted mirror", async () => {
        const community = await pkc.createCommunity({ publicKey: comment.communityPublicKey });
        const create = pkc.createCommunity.bind(pkc);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(pkc, "createCommunity").mockImplementationOnce(async (...args) => {
            const stale = await create(...args);
            await gate;
            return stale;
        });
        const stale = community.update();
        await community.stop();
        await community.update();
        const [current] = pkc._updatingCommunities.values();
        release();
        await stale;
        expect(community._updatingCommunityInstanceWithListeners?.community).to.equal(current);
        expect(current._numOfListenersForUpdatingInstance).to.equal(1);
        await community.stop();
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it.each([false, true])(
        "a name-only caller replays only an equivalent lookup while resolution is pending (key hint: %s)",
        async (hinted) => {
            const { name } = namedCommunity;
            const publicKey = getPKCAddressFromPublicKeySync(namedCommunity.signature.publicKey);
            const first = await pkc.createCommunity(hinted ? { name, publicKey } : { name });
            await first.update();
            const [owner] = pkc._updatingCommunities.values();
            owner.initCommunityIpfsPropsNoMerge(CommunityIpfsSchema.parse(namedCommunity));
            owner.updateCid = await calculateIpfsCid(JSON.stringify(namedCommunity));
            expect(owner.nameResolved).to.be.undefined;

            const second = await pkc.createCommunity({ name });
            expect(second.updateCid).to.equal(hinted ? undefined : owner.updateCid);
            expect(second.publicKey).to.equal(hinted ? undefined : publicKey);
            await second.update();
            expect(pkc._updatingCommunities.size()).to.equal(hinted ? 2 : 1);
            await first.stop();
            expect(second.state).to.equal("updating");
            await second.stop();
            expect(pkc._updatingCommunities.size()).to.equal(0);
        }
    );

    it("concurrent name lookups with different key hints never invent a migration", async () => {
        const name = "cold.bso";
        const firstKey = comment.communityPublicKey;
        const secondKey = (await pkc.createSigner()).address;
        const communities = await Promise.all([
            pkc.createCommunity({ name, publicKey: firstKey }),
            pkc.createCommunity({ name, publicKey: secondKey }),
            pkc.createCommunity({ name })
        ]);
        const onError = vi.fn();
        for (const community of communities) community.on("error", onError);
        await Promise.all(communities.map((community) => community.update()));
        expect(onError).not.toHaveBeenCalled();
        expect(communities.map((community) => community.publicKey)).to.deep.equal([firstKey, secondKey, undefined]);
        await Promise.all(communities.map((community) => community.stop()));
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("a listener can cancel from the initial client state without releasing another subscriber", async () => {
        const [first, second] = await Promise.all([createCommunity(), createCommunity()]);
        function createCommunity() {
            return pkc.createCommunity({ publicKey: comment.communityPublicKey });
        }
        await first.update();
        const [shared] = pkc._updatingCommunities.values();
        const [client] = Object.values(shared.clients.ipfsGateways);
        const [mirroring] = Object.values(second.clients.ipfsGateways);
        const priorListeners = client.listenerCount("statechange");
        client.state = "fetching-ipns";
        let stopped: Promise<void> | undefined;
        mirroring.once("statechange", () => (stopped = second.stop()));
        await second.update();
        await stopped;
        expect(second.state).to.equal("stopped");
        expect(first.state).to.equal("updating");
        expect(client.listenerCount("statechange")).to.equal(priorListeners);
        expect(shared._numOfListenersForUpdatingInstance).to.equal(1);
        await first.stop();
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });
});
