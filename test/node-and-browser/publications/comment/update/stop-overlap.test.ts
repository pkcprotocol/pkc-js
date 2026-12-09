import { describe, it, expect } from "vitest";
import {
    getAvailablePKCConfigsToTestAgainst,
    publishStaticCommunityWithPostInPages,
    resolveWhenConditionIsTrue
} from "../../../../../dist/node/test/test-util.js";
import {
    findUpdatingComment,
    listUpdatingComments,
    listUpdatingCommunities
} from "../../../../../dist/node/pkc/tracked-instance-registry-util.js";
import { describeSkipIfRpc } from "../../../../helpers/conditional-tests.js";
import type { Comment } from "../../../../../dist/node/publications/comment/comment.js";
import type { RemoteCommunity } from "../../../../../dist/node/community/remote-community.js";
import type { PKC } from "../../../../../dist/node/pkc/pkc.js";

// Issue #695: pkc.destroy() threw "Need to define communityForUpdating first" when a second stop()
// reached a post that another stop() was already tearing down. In CI the two stops were destroy()'s
// listUpdatingComments loop and a reply whose stop() cascades into its post (cleanUpUpdatingPostInstance).
// The first stop() releases the post's community (its clients manager drops the reference) and only then
// clears the comment's own reference, so a second stop() landing in between sees one set and the other not.

// The second stop() is lined up with the moment the first stop() finishes stopping the community, then
// shifted by every offset in this range, so it lands on each step of the first stop()'s remaining teardown.
// The window is a single microtask (offset 0), so the offsets are awaited inline: a helper function's own
// await would add a tick and step over it. Every iteration reuses one PKC and one static community: a fresh PKC per
// iteration timed out on firefox with libp2p-js
const MAX_MICROTASK_OFFSET = 8;

type CommentWithCommunityForUpdating = { _communityForUpdating?: { community: RemoteCommunity } };

// Under RPC the client comment is a thin mirror of the RPC server's comment: it never attaches a community
// instance of its own, so the client-side stop() this reproduces does not exist there
describeSkipIfRpc("comment.stop() overlapping on one comment (issue #695)", () => {
    getAvailablePKCConfigsToTestAgainst().map((config) => {
        describe.sequential(config.name, () => {
            const startUpdatingPost = async (pkc: PKC, staticCommunity: { commentCid: string }) => {
                const post = await pkc.createComment({ cid: staticCommunity.commentCid });
                await post.update();
                await resolveWhenConditionIsTrue({ toUpdate: post, predicate: async () => typeof post.updatedAt === "number" });
                // The instance destroy() stops is the tracked one, the user's instance only mirrors it
                const trackedPost = findUpdatingComment(pkc, { cid: staticCommunity.commentCid }) as Comment;
                expect(trackedPost).to.exist;
                const community = (trackedPost as unknown as CommentWithCommunityForUpdating)._communityForUpdating?.community;
                expect(community).to.exist;
                // Resolves once the first stop() has finished stopping the community, the start of the window
                const communityStopped = new Promise<void>((resolve) => {
                    const originalStop = community!.stop.bind(community!);
                    community!.stop = async () => {
                        await originalStop();
                        resolve();
                    };
                });
                return { post, trackedPost, communityStopped };
            };

            const destroyBoth = async (pkc: PKC, ipnsPKC: PKC) => {
                if (!pkc.destroyed) await pkc.destroy().catch(() => {});
                await ipnsPKC.destroy();
            };

            it("a second stop() landing anywhere in the first stop()'s teardown resolves without throwing", async () => {
                const failures: { offset: number; error: string }[] = [];
                const pkc = await config.pkcInstancePromise();
                const staticCommunity = await publishStaticCommunityWithPostInPages();
                try {
                    for (let offset = 0; offset <= MAX_MICROTASK_OFFSET; offset++) {
                        const { post, trackedPost, communityStopped } = await startUpdatingPost(pkc, staticCommunity);
                        const firstStop = trackedPost.stop();
                        await communityStopped;
                        for (let i = 0; i < offset; i++) await Promise.resolve();
                        const secondStop = trackedPost.stop();
                        const results = await Promise.allSettled([firstStop, secondStop]);
                        for (const result of results)
                            if (result.status === "rejected") failures.push({ offset, error: String(result.reason) });
                        expect(trackedPost.state).to.equal("stopped");
                        await post.stop();
                    }
                } finally {
                    await destroyBoth(pkc, staticCommunity.ipnsObj.pkc);
                }
                expect(failures).to.deep.equal([]);
            });

            it("two overlapping stop() calls on one reply release its post exactly once", async () => {
                // The first stop() awaits post.stop() inside the cleanup before clearing its reference, so a second stop()
                // ran the cleanup again and took the post's listener count below zero
                type ReplyWithPostForUpdating = { _postForUpdating?: { comment: Comment }; stop: () => Promise<void> };
                const failures: { offset: number; problem: string }[] = [];
                const pkc = await config.pkcInstancePromise();
                const staticCommunity = await publishStaticCommunityWithPostInPages({ withReplyInPostPages: true });
                try {
                    for (let offset = 0; offset <= MAX_MICROTASK_OFFSET; offset++) {
                        const reply = await pkc.createComment({ cid: staticCommunity.replyCid! });
                        await reply.update();
                        await resolveWhenConditionIsTrue({ toUpdate: reply, predicate: async () => typeof reply.updatedAt === "number" });
                        // The instance destroy() stops is the tracked one, the user's instance only mirrors it
                        const trackedReply = findUpdatingComment(pkc, {
                            cid: staticCommunity.replyCid!
                        }) as unknown as ReplyWithPostForUpdating;
                        const post = trackedReply._postForUpdating?.comment;
                        expect(post).to.exist;

                        const firstStop = trackedReply.stop();
                        for (let i = 0; i < offset; i++) await Promise.resolve();
                        const secondStop = trackedReply.stop();
                        const results = await Promise.allSettled([firstStop, secondStop]);
                        for (const result of results)
                            if (result.status === "rejected") failures.push({ offset, problem: String(result.reason) });
                        if (post!._numOfListenersForUpdatingInstance < 0)
                            failures.push({ offset, problem: `post listener count ${post!._numOfListenersForUpdatingInstance}` });
                        await reply.stop();
                    }
                } finally {
                    await destroyBoth(pkc, staticCommunity.ipnsObj.pkc);
                }
                expect(failures).to.deep.equal([]);
            });

            it("a post stopped right after its update loop attached to the updating community does not keep that community running", async () => {
                // The update loop attaches to the community (an updating one gains a listener count) and only then
                // checks whether the post was stopped meanwhile. A stop() in between found nothing attached yet and
                // the loop returned without releasing what it had just attached (seen in the #695 CI trace)
                const pkc = await config.pkcInstancePromise();
                const staticCommunity = await publishStaticCommunityWithPostInPages();
                type AttachingClientsManager = {
                    _publication: { cid?: string; stop: () => Promise<void> };
                    _createCommunityInstanceWithStateTranslation: (opts?: { byPublicKey?: boolean }) => Promise<unknown>;
                };
                const post = await pkc.createComment({ cid: staticCommunity.commentCid });
                const clientsManagerPrototype = Object.getPrototypeOf(
                    (post as unknown as { _clientsManager: AttachingClientsManager })._clientsManager
                ) as AttachingClientsManager;
                const originalAttach = clientsManagerPrototype._createCommunityInstanceWithStateTranslation;
                let stopDuringAttach: Promise<void> | undefined;
                let onStopIssued!: (stop: Promise<void>) => void;
                const stopIssued = new Promise<Promise<void>>((resolve) => (onStopIssued = resolve));
                try {
                    const community = await pkc.createCommunity({ address: staticCommunity.communityAddress });
                    await community.update();
                    await resolveWhenConditionIsTrue({
                        toUpdate: community,
                        predicate: async () => typeof community.updatedAt === "number"
                    });

                    // Defined like a class method (non-enumerable): pkc-js hides enumerable props of new instances as
                    // runtime fields, which shadowed an assigned method with undefined
                    Object.defineProperty(clientsManagerPrototype, "_createCommunityInstanceWithStateTranslation", {
                        configurable: true,
                        writable: true,
                        enumerable: false,
                        value: async function (this: AttachingClientsManager, opts?: { byPublicKey?: boolean }) {
                            const attached = await originalAttach.call(this, opts);
                            if (this._publication.cid === staticCommunity.commentCid && !stopDuringAttach) {
                                stopDuringAttach = this._publication.stop();
                                onStopIssued(stopDuringAttach);
                            }
                            return attached;
                        }
                    });

                    await post.update();
                    await await stopIssued;
                    await post.stop();
                    await community.stop();

                    expect(listUpdatingCommunities(pkc)).to.deep.equal([]);
                } finally {
                    // Drop the patch so lookups reach the original method on the parent prototype again
                    delete (clientsManagerPrototype as Partial<AttachingClientsManager>)._createCommunityInstanceWithStateTranslation;
                    await destroyBoth(pkc, staticCommunity.ipnsObj.pkc);
                }
            });

            it("a reply stopped right after its update loop attached to the updating post does not keep that post running", async () => {
                // Same shape as the community case: the reply's loop attaches to pkc._updatingComments[postCid] (which
                // gains a listener count) and only then checks whether the reply was stopped meanwhile
                const pkc = await config.pkcInstancePromise();
                const staticCommunity = await publishStaticCommunityWithPostInPages({ withReplyInPostPages: true });
                type AttachingClientsManager = {
                    _comment: { cid?: string; stop: () => Promise<void> };
                    _createPostInstanceWithStateTranslation: () => Promise<unknown>;
                };
                const post = await pkc.createComment({ cid: staticCommunity.commentCid });
                const reply = await pkc.createComment({ cid: staticCommunity.replyCid! });
                const clientsManagerPrototype = Object.getPrototypeOf(
                    (reply as unknown as { _clientsManager: AttachingClientsManager })._clientsManager
                ) as AttachingClientsManager;
                const originalAttach = clientsManagerPrototype._createPostInstanceWithStateTranslation;
                // Declared on this prototype itself, so it is restored from its descriptor rather than deleted
                const originalDescriptor = Object.getOwnPropertyDescriptor(
                    clientsManagerPrototype,
                    "_createPostInstanceWithStateTranslation"
                );
                expect(originalDescriptor).to.exist;
                let stopDuringAttach: Promise<void> | undefined;
                let onStopIssued!: (stop: Promise<void>) => void;
                const stopIssued = new Promise<Promise<void>>((resolve) => (onStopIssued = resolve));
                try {
                    await post.update();
                    await resolveWhenConditionIsTrue({ toUpdate: post, predicate: async () => typeof post.updatedAt === "number" });

                    // Defined like a class method (non-enumerable): pkc-js hides enumerable props of new instances as
                    // runtime fields, which shadowed an assigned method with undefined
                    Object.defineProperty(clientsManagerPrototype, "_createPostInstanceWithStateTranslation", {
                        configurable: true,
                        writable: true,
                        enumerable: false,
                        value: async function (this: AttachingClientsManager) {
                            const attached = await originalAttach.call(this);
                            if (this._comment.cid === staticCommunity.replyCid && !stopDuringAttach) {
                                stopDuringAttach = this._comment.stop();
                                onStopIssued(stopDuringAttach);
                            }
                            return attached;
                        }
                    });

                    await reply.update();
                    await await stopIssued;
                    await reply.stop();
                    await post.stop();

                    expect(listUpdatingComments(pkc)).to.deep.equal([]);
                } finally {
                    Object.defineProperty(clientsManagerPrototype, "_createPostInstanceWithStateTranslation", originalDescriptor!);
                    await destroyBoth(pkc, staticCommunity.ipnsObj.pkc);
                }
            });

            it("destroy() keeps stopping the other updating comments when one comment's stop() throws", async () => {
                // One throwing stop() used to abort destroy() and leave every later comment and community running
                const pkc = await config.pkcInstancePromise();
                const staticCommunity = await publishStaticCommunityWithPostInPages({ withReplyInPostPages: true });
                try {
                    const post = await pkc.createComment({ cid: staticCommunity.commentCid });
                    const reply = await pkc.createComment({ cid: staticCommunity.replyCid! });
                    await post.update();
                    await reply.update();
                    await resolveWhenConditionIsTrue({ toUpdate: post, predicate: async () => typeof post.updatedAt === "number" });
                    await resolveWhenConditionIsTrue({ toUpdate: reply, predicate: async () => typeof reply.updatedAt === "number" });

                    const updatingComments = listUpdatingComments(pkc);
                    expect(updatingComments.length).to.be.greaterThanOrEqual(2);
                    // The first comment destroy() reaches throws, as the overlapping stop() of issue #695 did
                    const throwingComment = updatingComments[0];
                    const originalStop = throwingComment.stop.bind(throwingComment);
                    throwingComment.stop = async () => {
                        await originalStop();
                        throw Error("stop() failed (issue #695 test)");
                    };

                    await pkc.destroy();

                    for (const comment of updatingComments) expect(comment.state).to.equal("stopped");
                    expect(listUpdatingComments(pkc)).to.deep.equal([]);
                } finally {
                    await destroyBoth(pkc, staticCommunity.ipnsObj.pkc);
                }
            });
        });
    });
});
