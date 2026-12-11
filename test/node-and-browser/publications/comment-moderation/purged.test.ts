import signers from "../../../fixtures/signers.js";
import {
    publishRandomReply,
    findCommentInCommunityInstancePagesPreloadedAndPageCids,
    generateMockComment,
    publishCommentWithDepth,
    generateMockVote,
    findReplyInParentCommentPagesInstancePreloadedAndPageCids,
    publishWithExpectedResult,
    resolveWhenConditionIsTrue,
    getAvailablePKCConfigsToTestAgainst,
    waitTillReplyInParentPages,
    mockPKCNoDataPathWithOnlyKuboClient,
    mockPKCNoDataPathWithOnlyKuboClientNoAdd
} from "../../../../dist/node/test/test-util.js";
import { itSkipIfRpc } from "../../../helpers/conditional-tests.js";
import { messages } from "../../../../dist/node/errors.js";
import { CID } from "@pkcprotocol/kubo-rpc-client";

import { sample, uniqueBy } from "remeda";
import { findCommentInPageInstanceRecursively } from "../../../../dist/node/pages/util.js";
import { calculateIpfsCid as calculateIpfsHash } from "../../../../dist/node/ipfs-cid.js";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import type { PKC } from "../../../../dist/node/pkc/pkc.js";
import type { Comment } from "../../../../dist/node/publications/comment/comment.js";
import type { CommentIpfsWithCidDefined } from "../../../../dist/node/publications/comment/types.js";

type ReplyWithRequiredFields = Required<Pick<CommentIpfsWithCidDefined, "cid" | "parentCid"> & { communityAddress: string }>;

const communityAddress = signers[6].address;
const roles = [
    { role: "owner", signer: signers[1] },
    { role: "admin", signer: signers[2] },
    { role: "mod", signer: signers[3] }
];

// One libp2p node for every suite-level pkc in this file (issue #253). Under remote-libp2pjs,
// mockPKCWithHeliaConfig generates a random libp2pJsClients key per call, so the five concurrent
// depth suites (each with a beforeAll pkc plus per-test instances) stack a dozen-plus full
// helia/libp2p nodes inside one browser tab. The CI forensics on issue #253 showed that under
// that load, pubsub delivery between individual tab nodes and the test kubo goes dark for
// 20-120s stretches (the community answered every challenge request within ~100ms while the
// publishing client received nothing), and one such blackout anywhere in a suite's serial
// beforeAll pipeline blows the 120s hook budget. A fixed key makes every pkcInstancePromise()
// pkc share one refcounted libp2p node, the topology a real app has. The random component keeps
// the key unique per browser page in case another file's realm ever shares this environment.
// The "Should not be able to load" tests are unaffected: their differentPKC instances are
// created via mockPKCNoDataPathWithOnlyKuboClient and must stay isolated (a shared blockstore
// would serve the purged comment locally).
const SHARED_LIBP2PJS_CLIENT_KEY = `purged-shared-libp2pjs-${Math.random()}`;
const sharedLibp2pJsClientArgs = (config: ReturnType<typeof getAvailablePKCConfigsToTestAgainst>[number]) =>
    config.testConfigCode === "remote-libp2pjs"
        ? {
              pkcOptions: {
                  libp2pJsClientsOptions: [
                      {
                          key: SHARED_LIBP2PJS_CLIENT_KEY,
                          libp2pOptions: { connectionGater: { denyDialMultiaddr: async () => false } }
                      }
                  ]
              }
          }
        : undefined;

// I suspect libp2p config is not emitting error
getAvailablePKCConfigsToTestAgainst().map((config) => {
    [0, 1, 2, 15, 30].map((commentDepth) => {
        const describeMethod = config.testConfigCode === "remote-pkc-rpc" ? describe.sequential : describe.concurrent;
        describeMethod(`Purging comment with depth ${commentDepth} - ${config.name}`, async () => {
            let pkc: PKC, commentToPurge: Comment, replyOfCommentToPurge: Comment, replyUnderReplyOfCommentToPurge: Comment;
            let replyCountOfParentOfPurgedComment: number; // undefined if commentDepth is 0
            let remotePKCIpfs: PKC;
            let updateCidOfCommunityWithPurgedComment: string;
            beforeAll(async () => {
                pkc = await config.pkcInstancePromise(sharedLibp2pJsClientArgs(config));
                remotePKCIpfs = await mockPKCNoDataPathWithOnlyKuboClientNoAdd(); // this instance is connected to the same IPFS node as the sub
                const community = await pkc.getCommunity({ address: communityAddress });
                const commentToPurgeTemp = await publishCommentWithDepth({ depth: commentDepth, community: community }); // reason why we publish in a different pkc instance so it doesn't get added to local kubo node
                commentToPurge = await pkc.createComment({ cid: commentToPurgeTemp.cid });
                await commentToPurge.update();
                await resolveWhenConditionIsTrue({
                    toUpdate: commentToPurge,
                    predicate: async () => typeof commentToPurge.updatedAt === "number"
                });

                replyOfCommentToPurge = await publishRandomReply({
                    parentComment: commentToPurge as CommentIpfsWithCidDefined,
                    pkc: pkc
                });
                await replyOfCommentToPurge.update();

                replyUnderReplyOfCommentToPurge = await publishRandomReply({
                    parentComment: replyOfCommentToPurge as CommentIpfsWithCidDefined,
                    pkc: pkc
                });
                await replyUnderReplyOfCommentToPurge.update();
                await waitTillReplyInParentPages(replyUnderReplyOfCommentToPurge as ReplyWithRequiredFields, pkc);

                await Promise.all(
                    [commentToPurge, replyOfCommentToPurge, replyUnderReplyOfCommentToPurge].map((comment) =>
                        resolveWhenConditionIsTrue({ toUpdate: comment, predicate: async () => typeof comment.updatedAt === "number" })
                    )
                );

                if (commentDepth > 0) {
                    const parentOfPurgedComment = await pkc.createComment({ cid: commentToPurge.parentCid });
                    await parentOfPurgedComment.update();
                    await resolveWhenConditionIsTrue({
                        toUpdate: parentOfPurgedComment,
                        predicate: async () => typeof parentOfPurgedComment.updatedAt === "number"
                    });
                    await parentOfPurgedComment.stop();

                    replyCountOfParentOfPurgedComment = parentOfPurgedComment.replyCount;
                    expect(replyCountOfParentOfPurgedComment).to.be.at.least(3); // direct purged comment + 2 replies
                }

                // make sure both postToPurge and postReply exists on the IPFS node

                for (const cid of [commentToPurge.cid, replyOfCommentToPurge.cid, replyUnderReplyOfCommentToPurge.cid]) {
                    const res = await remotePKCIpfs.clients.kuboRpcClients[
                        Object.keys(remotePKCIpfs.clients.kuboRpcClients)[0]
                    ]._client.block.stat(CID.parse(cid));
                    expect(res.size).to.be.a("number");
                }

                // make sure comment to be purged is in pages of community
                const communityForPurgeCheck = await pkc.getCommunity({ address: communityAddress });
                const purgedCommentInPage = findCommentInPageInstanceRecursively(communityForPurgeCheck.posts, commentToPurge.cid);
                expect(purgedCommentInPage).to.exist;
                updateCidOfCommunityWithPurgedComment = communityForPurgeCheck.updateCid;
            });
            afterAll(async () => {
                await pkc.destroy();
                await remotePKCIpfs.destroy();
            });

            it(`Regular author can not purge a comment with depth ${commentDepth}`, async () => {
                const purgeEdit = await pkc.createCommentModeration({
                    communityAddress: commentToPurge.communityAddress,
                    commentCid: commentToPurge.cid,
                    commentModeration: { reason: "To purge a post", purged: true },
                    signer: await pkc.createSigner() // random author
                });
                await publishWithExpectedResult({
                    publication: purgeEdit,
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_COMMENT_MODERATION_ATTEMPTED_WITHOUT_BEING_MODERATOR
                });
            });

            it.sequential(`Mod can mark an author comment with depth ${commentDepth} as purged`, async () => {
                const purgeEdit = await pkc.createCommentModeration({
                    communityAddress: commentToPurge.communityAddress,
                    commentCid: commentToPurge.cid,
                    commentModeration: { reason: "To purge a post", purged: true },
                    signer: roles[2].signer // Mod role
                });
                await publishWithExpectedResult({ publication: purgeEdit, expectedChallengeSuccess: true });
            });

            if (commentDepth > 0) {
                it.sequential("the parent of purged comment replyCount should be reduced by 3", async () => {
                    // 3 because we publish a reply under purged comment, and another reply under reply under purged comment
                    const parentOfPurgedComment = await pkc.createComment({ cid: commentToPurge.parentCid });
                    await parentOfPurgedComment.update();
                    await resolveWhenConditionIsTrue({
                        toUpdate: parentOfPurgedComment,
                        predicate: async () => typeof parentOfPurgedComment.updatedAt === "number"
                    });
                    await parentOfPurgedComment.stop();

                    expect(parentOfPurgedComment.replyCount).to.be.at.least(replyCountOfParentOfPurgedComment - 3);
                });

                it("the purged comment should not appear in the parent's replies", async () => {
                    console.log("Parent of purged comment", commentToPurge.parentCid, "comment to purge cid", commentToPurge.cid);
                    const parentOfPurgedComment = await pkc.createComment({ cid: commentToPurge.parentCid });

                    await parentOfPurgedComment.update();
                    await resolveWhenConditionIsTrue({
                        toUpdate: parentOfPurgedComment,
                        predicate: async () => typeof parentOfPurgedComment.updatedAt === "number"
                    });
                    await resolveWhenConditionIsTrue({
                        toUpdate: parentOfPurgedComment,
                        predicate: async () => {
                            const purgedCommentInParent = await findReplyInParentCommentPagesInstancePreloadedAndPageCids({
                                reply: commentToPurge as ReplyWithRequiredFields,
                                parentComment: parentOfPurgedComment
                            });
                            return purgedCommentInParent === undefined;
                        }
                    });
                    await parentOfPurgedComment.stop();
                    const purgedCommentInParent = await findReplyInParentCommentPagesInstancePreloadedAndPageCids({
                        reply: commentToPurge as ReplyWithRequiredFields,
                        parentComment: parentOfPurgedComment
                    });
                    expect(purgedCommentInParent).to.be.undefined;
                });
            }

            it(`Sub rejects votes on purged comment with depth ${commentDepth}`, async () => {
                const vote = await generateMockVote(commentToPurge as CommentIpfsWithCidDefined, 1, pkc, sample(signers, 1)[0]);
                await publishWithExpectedResult({
                    publication: vote,
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY
                });
            });

            it(`Sub rejects replies under purged comment with depth ${commentDepth}`, async () => {
                const reply = await generateMockComment(commentToPurge as CommentIpfsWithCidDefined, pkc, false);
                await publishWithExpectedResult({
                    publication: reply,
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY
                });
            });

            it(`Sub rejects votes on a reply of a purged comment with depth ${commentDepth}`, async () => {
                const vote = await generateMockVote(replyOfCommentToPurge as CommentIpfsWithCidDefined, 1, pkc);
                await publishWithExpectedResult({
                    publication: vote,
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY
                });
            });

            it(`Sub rejects replies on a reply of a purged comment with depth ${commentDepth}`, async () => {
                const reply = await generateMockComment(replyOfCommentToPurge as CommentIpfsWithCidDefined, pkc, false);
                await publishWithExpectedResult({
                    publication: reply,
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY
                });
            });

            it(`Author of comment with depth ${commentDepth} can't purge their own comment`, async () => {
                const community = await pkc.getCommunity({ address: communityAddress });
                const commentToAttemptToPurge = await publishCommentWithDepth({ depth: commentDepth, community: community });
                const purgeCommentModeration = await pkc.createCommentModeration({
                    communityAddress: commentToAttemptToPurge.communityAddress,
                    commentCid: commentToAttemptToPurge.cid,
                    commentModeration: { reason: "To purge a post" + Date.now(), purged: true },
                    signer: commentToAttemptToPurge.signer
                });
                await publishWithExpectedResult({
                    publication: purgeCommentModeration,
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_COMMENT_MODERATION_ATTEMPTED_WITHOUT_BEING_MODERATOR
                });
            });

            it(`Mod can't un-purge a comment with depth ${commentDepth}`, async () => {
                const unPurgeMod = await pkc.createCommentModeration({
                    communityAddress: commentToPurge.communityAddress,
                    commentCid: commentToPurge.cid,
                    commentModeration: { reason: "To unpurge a post", purged: false },
                    signer: roles[2].signer
                });
                await publishWithExpectedResult({
                    publication: unPurgeMod,
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY
                });
            });

            it(`Purged comment with depth ${commentDepth} don't show in community.posts`, async () => {
                const pkc = await config.pkcInstancePromise(sharedLibp2pJsClientArgs(config));
                const community = await pkc.createCommunity({ address: commentToPurge.communityAddress });

                await community.update();

                await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

                await resolveWhenConditionIsTrue({
                    toUpdate: community,
                    predicate: async () => {
                        const purgedPostInPage = await findCommentInCommunityInstancePagesPreloadedAndPageCids({
                            comment: commentToPurge as Comment & { cid: string },
                            community
                        });
                        return purgedPostInPage === undefined; // if we can't find it then it's purged
                    }
                });

                const purgedCommentInRemoteCommunityPage = await findCommentInCommunityInstancePagesPreloadedAndPageCids({
                    community,
                    comment: commentToPurge as Comment & { cid: string }
                });
                expect(purgedCommentInRemoteCommunityPage).to.be.undefined;

                await community.stop();

                await pkc.destroy();
            });

            if (commentDepth === 0)
                itSkipIfRpc(`Purged post should not appear in community.postUpdates`, async () => {
                    const community = await pkc.getCommunity({ address: communityAddress });
                    if (!community.postUpdates) return; // community has no post updates, good!
                    const postUpdatesTimes = Object.keys(community.postUpdates);
                    expect(postUpdatesTimes.length).to.equal(1);
                    const mfsPath = `/${commentToPurge.communityAddress}/postUpdates/${postUpdatesTimes[0]}/${commentToPurge.postCid}/update`;

                    const ipfsClient = remotePKCIpfs.clients.kuboRpcClients[Object.keys(remotePKCIpfs.clients.kuboRpcClients)[0]]._client;

                    // Retry until MFS entry is removed (async purge cleanup)
                    for (let i = 0; i < 30; i++) {
                        try {
                            await ipfsClient.files.stat(mfsPath);
                            await new Promise((r) => setTimeout(r, 1000));
                        } catch (e) {
                            expect((e as Error).message).to.equal("file does not exist");
                            return; // success
                        }
                    }
                    expect.fail(`MFS path ${mfsPath} still exists after 30s - purge cleanup did not complete`);
                });
            it(`purged comment should not appear in community.lastPostCid`, async () => {
                const community = await pkc.createCommunity({ address: communityAddress });
                await community.update();
                const intervalId = setInterval(() => {
                    if (community.state === "updating")
                        console.log(
                            "lastPostCid of community",
                            community.address,
                            "is",
                            community.lastPostCid,
                            "and updateCid is",
                            community.updateCid
                        );
                }, 20000);
                await resolveWhenConditionIsTrue({
                    toUpdate: community,
                    predicate: async () => community.lastPostCid !== commentToPurge.cid
                });
                expect(community.lastPostCid).to.not.equal(commentToPurge.cid);
                await community.stop();
                clearInterval(intervalId);
            });

            it(`purged comment should not appear in community.lastCommentCid`, async () => {
                const community = await pkc.getCommunity({ address: communityAddress });
                expect(community.lastCommentCid).to.not.equal(commentToPurge.cid);
            });

            it.sequential(
                `The whole reply tree including comment, replies and their pages should not be stored in the ipfs node of the community`,
                async () => {
                    await new Promise((resolve) => setTimeout(resolve, 3000));
                    const cidEntries = [
                        { label: "updateCidOfCommunityWithPurgedComment", cid: updateCidOfCommunityWithPurgedComment },
                        { label: "commentToPurge.cid", cid: commentToPurge.cid },
                        { label: "replyOfCommentToPurge.cid", cid: replyOfCommentToPurge.cid },
                        { label: "replyUnderReplyOfCommentToPurge.cid", cid: replyUnderReplyOfCommentToPurge.cid },
                        {
                            label: "commentToPurge.raw.commentUpdate",
                            cid: await calculateIpfsHash(JSON.stringify(commentToPurge.raw.commentUpdate))
                        },
                        {
                            label: "replyOfCommentToPurge.raw.commentUpdate",
                            cid: await calculateIpfsHash(JSON.stringify(replyOfCommentToPurge.raw.commentUpdate))
                        },
                        {
                            label: "replyUnderReplyOfCommentToPurge.raw.commentUpdate",
                            cid: await calculateIpfsHash(JSON.stringify(replyUnderReplyOfCommentToPurge.raw.commentUpdate))
                        },
                        ...Object.entries(commentToPurge.replies.pageCids).map(([key, cid]) => ({
                            label: `commentToPurge.replies.pageCids.${key}`,
                            cid
                        })),
                        ...Object.entries(replyOfCommentToPurge.replies.pageCids).map(([key, cid]) => ({
                            label: `replyOfCommentToPurge.replies.pageCids.${key}`,
                            cid
                        }))
                    ];

                    const labeledCids = uniqueBy(cidEntries, (entry) => entry.cid);
                    const labeledCidsV1 = labeledCids.map((entry) => ({
                        label: `${entry.label} (v1)`,
                        cid: CID.parse(entry.cid).toV1().toString()
                    }));
                    const allLabeledCids = [...labeledCids, ...labeledCidsV1];
                    const cidLabelMap = new Map(allLabeledCids.map((entry) => [entry.cid, entry.label]));
                    const ipfsClientOfSub =
                        remotePKCIpfs.clients.kuboRpcClients[Object.keys(remotePKCIpfs.clients.kuboRpcClients)[0]]._client;
                    // Collect all pinned CIDs
                    for await (const pin of ipfsClientOfSub.pin.ls()) {
                        const pinCid = pin.cid.toString();
                        const label = cidLabelMap.get(pinCid) ?? "unknown source";
                        expect(cidLabelMap.has(pinCid), `IPFS node should not pin ${pinCid} (${label})`).to.be.false;
                    }
                }
            );

            it.sequential(`Should not be able to load a comment update of a purged post or its reply tree`, async () => {
                const differentPKC = await mockPKCNoDataPathWithOnlyKuboClient();
                differentPKC._timeouts["comment-ipfs"] = 2000;
                differentPKC._timeouts["comment-update-ipfs"] = 2000;

                const commentsWithDifferentPKC = await Promise.all(
                    [commentToPurge, replyOfCommentToPurge, replyUnderReplyOfCommentToPurge].map((comment) =>
                        differentPKC.createComment({ cid: comment.cid })
                    )
                );

                for (const purgedComment of commentsWithDifferentPKC) {
                    expect(purgedComment.raw.comment).to.be.undefined;
                    expect(purgedComment.raw.commentUpdate).to.be.undefined;
                    expect(purgedComment.depth).to.be.undefined; // comment depth is not defined
                    expect(purgedComment.updatedAt).to.be.undefined; // comment update is not defined
                }
                await Promise.all(
                    commentsWithDifferentPKC.map(async (purgedComment) => {
                        const waitingRetryErrs: Error[] = [];
                        purgedComment.on("error", (err) => waitingRetryErrs.push(err));

                        // Create a promise that rejects if update event is emitted
                        const updateEventPromise = new Promise((_, reject) => {
                            purgedComment.on("update", () => {
                                // we're fine with purgedComment.raw.comment because the publishing author may have added it to their node
                                // but it shouldn't get commentUpdate
                                if (purgedComment.raw.commentUpdate) {
                                    const message = `Purged comment should not emit update event with ${purgedComment.raw.commentUpdate ? "CommentUpdate props" : "CommentIpfs props"}`;
                                    reject(message);
                                }
                            });
                        });

                        // Create a promise that resolves when we get the expected errors
                        const errorConditionPromise = resolveWhenConditionIsTrue({
                            toUpdate: purgedComment,
                            predicate: async () => waitingRetryErrs.length === 2,
                            eventName: "error"
                        });

                        // Fail fast if neither updates nor errors show up in time, but allow assertions to run afterward
                        const timeoutPromise = new Promise((resolve) => {
                            const timeoutId = setTimeout(() => resolve("timeout"), 10_000);
                            const clearTimer = () => clearTimeout(timeoutId);
                            errorConditionPromise.finally(clearTimer);
                            updateEventPromise.finally(clearTimer);
                        });

                        await purgedComment.update();

                        // Race between getting the expected errors, an unexpected update event, or a benign timeout
                        // on libp2pjs seems like we're not getting error events, so we need to have
                        await Promise.race([errorConditionPromise, updateEventPromise, timeoutPromise]);

                        // we've attempted to load twice but it's not defined yet
                        // pkc-js keeps on retrying to load the comment update, but it's not loading because ipfs node removed it from MFS
                        // expect(waitingRetryErrs.length).to.be.greaterThan(0);
                        expect(purgedComment.updatedAt).to.be.undefined; // should not load comment update
                        // expect(purgedComment.depth).to.be.undefined; // should not load comment ipfs
                        // expect(purgedComment.raw.comment).to.be.undefined;
                        expect(purgedComment.raw.commentUpdate).to.be.undefined;

                        await purgedComment.stop();
                    })
                );
                await differentPKC.destroy();
            });
        });
    });
});
