import signers from "../../../../fixtures/signers.js";
import Logger from "@pkcprotocol/pkc-logger";
import { it, describe, expect, beforeAll, afterAll } from "vitest";
import {
    createAuthorWalletEntry,
    generateMockPost,
    publishRandomReply,
    publishWithExpectedResult,
    publishRandomPost,
    getAvailablePKCConfigsToTestAgainst,
    iterateThroughPagesToFindCommentInParentPagesInstance,
    waitTillPostInCommunityInstancePages,
    waitTillReplyInParentPagesInstance,
    publishCommentWithDepth
} from "../../../../../dist/node/test/test-util.js";
import { itSkipIfRpc } from "../../../../helpers/conditional-tests.js";
import { signComment } from "../../../../../dist/node/signer/signatures.js";
import { calculateIpfsCid as calculateIpfsHash } from "../../../../../dist/node/ipfs-cid.js";
import type { PKCError } from "../../../../../dist/node/pkc-error.js";
import type {
    CommentIpfsWithCidDefined,
    CommentPubsubMessagPublicationSignature
} from "../../../../../dist/node/publications/comment/types.js";
import type { PKC } from "../../../../../dist/node/pkc/pkc.js";
import type { RemoteCommunity } from "../../../../../dist/node/community/remote-community.js";
import type { Comment } from "../../../../../dist/node/publications/comment/comment.js";

// Free signer/verify helpers and raw clients take a required log (issue #493); tests use the process-default root
const testLog = Logger({ namespace: "pkc-js:test:publish" });

// Helper type for replies that requires both cid and parentCid
type ReplyWithRequiredFields = Required<Pick<CommentIpfsWithCidDefined, "cid" | "parentCid"> & { communityAddress: string }>;

const communityAddress = signers[0].address;

getAvailablePKCConfigsToTestAgainst().map((config) => {
    describe.concurrent("publishing posts - " + config.name, async () => {
        let pkc: PKC, community: RemoteCommunity;

        beforeAll(async () => {
            pkc = await config.pkcInstancePromise();
            community = (await pkc.createCommunity({ address: communityAddress })) as RemoteCommunity;
            await community.update();
        });

        afterAll(async () => {
            await pkc.destroy();
        });

        it("Can publish a post", async () => {
            const title = "Test of ability to publish posts" + Date.now();
            const post = await publishRandomPost({ communityAddress: communityAddress, pkc: pkc, postProps: { title } });
            expect(post.depth).to.equal(0);
            expect(post.title).to.equal(title);
            await waitTillPostInCommunityInstancePages(post as Comment & { cid: string }, community);
            const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(post.cid, community.posts);
            expect(postInPage.title).to.equal(title);
        });

        it(`Can Publish a post with only link`, async () => {
            const link = "https://demo.plebbit.eth.limo";
            const post = await generateMockPost({ communityAddress: communityAddress, pkc: pkc, postProps: { link } });
            expect(post.link).to.equal(link);
            await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
            await waitTillPostInCommunityInstancePages(post as Comment & { cid: string }, community);
            const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(post.cid, community.posts);
            expect(postInPage.link).to.equal(link);
        });

        it("Can publish posts with emoji for title and content", async () => {
            const emojiContents = [
                "Hey 👋 Mate.\nCongratulations 🎉, Your Project Listed On CoinGecko.\n\nhttps://www.coingecko.com/en/coins/plebbit\n\nWe have best service for help grow your project.\n\n🌟 CG Watchlist $8 / 1000\n🌟 CG Thumb 👍 Votes \n\n⭐️ CoinGecko Trendings\n    🔘 Reginal Trend\nhttps://www.coingecko.com/en/watchlists/trending-crypto/united-states\n\nUSA, UK, Brazil, India, Philippines, Turkey, Indonesia,\n    \n    🔘 Main & Searches Bar Trend \nhttps://www.coingecko.com/en/watchlists/trending-crypto\n\nTop Spot -   #1 to #3\nHighly probably top #1",
                "Hey \ud83d\udc4b Mate.\nCongratulations \ud83c\udf89, Your Project Listed On CoinGecko.\n\nhttps://www.coingecko.com/en/coins/plebbit\n\nWe have best service for help grow your project.\n\n\ud83c\udf1f CG Watchlist $8 / 1000\n\ud83c\udf1f CG Thumb \ud83d\udc4d Votes \n\n⭐️ CoinGecko Trendings\n    \ud83d\udd18 Reginal Trend\nhttps://www.coingecko.com/en/watchlists/trending-crypto/united-states\n\nUSA, UK, Brazil, India, Philippines, Turkey, Indonesia,\n    \n    \ud83d\udd18 Main & Searches Bar Trend \nhttps://www.coingecko.com/en/watchlists/trending-crypto\n\nTop Spot -   #1 to #3\nHighly probably top #1",
                "Lorem ipsum dolor...\n...there's a mouse on the floor\\s\\s\nand it's running for the door\\s\\s\nin front of the the zombie Moor.\n...thank you, I'll let myself out.\n💂\n",
                " 😜 😀 you will never be fixed"
            ];

            await Promise.all(
                emojiContents.map(async (content) => {
                    const publishedPostWithEmojiContent = await publishRandomPost({
                        communityAddress: communityAddress,
                        pkc: pkc,
                        postProps: {
                            content,
                            title: content
                        }
                    });
                    expect(publishedPostWithEmojiContent.content).to.equal(content);
                    expect(publishedPostWithEmojiContent.title).to.equal(content);

                    const publishedPostIpfs = JSON.stringify(publishedPostWithEmojiContent.raw.comment!);
                    expect(await calculateIpfsHash(publishedPostIpfs)).to.equal(publishedPostWithEmojiContent.cid);

                    const remotePost = await pkc.getComment({ cid: publishedPostWithEmojiContent.cid });
                    const remotePostIpfs = JSON.stringify(remotePost.raw.comment!);
                    expect(await calculateIpfsHash(remotePostIpfs)).to.equal(publishedPostWithEmojiContent.cid);

                    await waitTillPostInCommunityInstancePages(publishedPostWithEmojiContent as Comment & { cid: string }, community);
                    const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(
                        publishedPostWithEmojiContent.cid,
                        community.posts
                    );
                    expect(postInPage.content).to.equal(content);
                    expect(postInPage.title).to.equal(content);
                })
            );
        });

        it(`post.author.shortAddress is defined throughout publishing`, async () => {
            const post = await generateMockPost({ communityAddress: communityAddress, pkc: pkc });
            expect(post.author.shortAddress).to.be.a("string").with.length.above(0);
            expect(JSON.parse(JSON.stringify(post)).author.shortAddress)
                .to.be.a("string")
                .with.length.above(0);
            await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
            expect(JSON.parse(JSON.stringify(post)).author.shortAddress)
                .to.be.a("string")
                .with.length.above(0);
            // Attach update listener BEFORE update() to avoid race where the update event
            // arrives during update() initialization via emitAllPendingMessages
            const updatePromise = new Promise((resolve) => post.once("update", resolve));
            await post.update();
            await updatePromise;
            expect(JSON.parse(JSON.stringify(post)).author.shortAddress)
                .to.be.a("string")
                .with.length.above(0);
            await post.stop();
        });

        it(`Can publish a post with author.avatar. Can also validate it after publishing`, async () => {
            const commentProps = {
                title: "Random " + Math.random(),
                content: "Random " + Math.random(),
                communityAddress: communityAddress,
                author: {
                    address: signers[6].address,
                    avatar: {
                        address: "0x890a2e81836e0E76e0F49995e6b51ca6ce6F39ED",
                        chainTicker: "matic",
                        timestamp: 123456,
                        id: "8",
                        signature: {
                            signature:
                                "0x52d29d32fcb1c5b3cd3638ccd67573985c4b01816a5e77fdfb0122488a0fdeb854ca6dae4fbdb0594db88e36ba83e87a321321fcfde498f84310a6b5cd543f3f1c",
                            type: "eip191"
                        }
                    }
                }
            };
            const post = await pkc.createComment({ ...commentProps, signer: signers[6] });

            await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
            await waitTillPostInCommunityInstancePages(post as Comment & { cid: string }, community);
            const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(post.cid, community.posts);
            expect(postInPage.author.avatar).to.deep.equal(commentProps.author.avatar);
            expect(postInPage.author.address).to.equal(commentProps.author.address);
            expect(postInPage.content).to.equal(commentProps.content);
            expect(postInPage.title).to.equal(commentProps.title);
            expect(postInPage.communityAddress).to.equal(commentProps.communityAddress);
        });

        it(`Can publish a post with spoiler`, async () => {
            const spoilerValues = [false, true, undefined];

            await Promise.all(
                spoilerValues.map(async (spoilerValue) => {
                    const post = await generateMockPost({
                        communityAddress: communityAddress,
                        pkc: pkc,
                        postProps: { spoiler: spoilerValue }
                    });

                    expect(post.spoiler).to.equal(spoilerValue);

                    await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
                    expect(post.spoiler).to.equal(spoilerValue);
                    const remotePostFromCid = await pkc.getComment({ cid: post.cid });
                    expect(remotePostFromCid.spoiler).to.equal(spoilerValue);
                    await waitTillPostInCommunityInstancePages(post as Comment & { cid: string }, community);
                    const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(post.cid, community.posts);
                    expect(postInPage.spoiler).to.equal(spoilerValue);
                    await post.stop();
                })
            );
        });

        it(`Can publish a post with nsfw`, async () => {
            const nsfwValues = [false, true, undefined];

            await Promise.all(
                nsfwValues.map(async (nsfwValue) => {
                    const post = await generateMockPost({
                        communityAddress: communityAddress,
                        pkc: pkc,
                        postProps: { nsfw: nsfwValue }
                    });

                    expect(post.nsfw).to.equal(nsfwValue);

                    await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
                    expect(post.nsfw).to.equal(nsfwValue);
                    const remotePostFromCid = await pkc.getComment({ cid: post.cid });
                    expect(remotePostFromCid.nsfw).to.equal(nsfwValue);
                    await waitTillPostInCommunityInstancePages(post as Comment & { cid: string }, community);
                    const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(post.cid, community.posts);
                    expect(postInPage.nsfw).to.equal(nsfwValue);
                    await post.stop();
                })
            );
        });

        it(`Can publish a post with author.wallets`, async () => {
            const signer = await pkc.createSigner();
            // community acceptance verifies every wallet proof (BSIP-22), so the entry has to be a real one
            const wallets = { eth: createAuthorWalletEntry({ authorPublicKey: signer.address }) };
            const post = await generateMockPost({
                communityAddress: communityAddress,
                pkc: pkc,
                postProps: { author: { wallets }, signer }
            });
            expect(post.author.wallets).to.deep.equal(wallets);
            await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
            await waitTillPostInCommunityInstancePages(post as Comment & { cid: string }, community);
            const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(post.cid, community.posts);
            expect(postInPage.author.wallets).to.deep.equal(wallets);
            await post.stop();
        });

        it(`Can publish a post that was created from another comment instance`, async () => {
            const comment1 = await generateMockPost({ communityAddress: communityAddress, pkc: pkc });
            const commentToPublish = await pkc.createComment(comment1);
            await publishWithExpectedResult({ publication: commentToPublish, expectedChallengeSuccess: true });
            // Ensure comment1 has a signed pubsub message for comparison.
            if (!comment1.raw.pubsubMessageToPublish) {
                await comment1._initCommunity();
                await comment1._signPublicationWithCommunityFields();
            }
            expect(commentToPublish.raw.pubsubMessageToPublish!).to.deep.equal(comment1.raw.pubsubMessageToPublish!);
        });

        it(`Can publish a post that was created from jsonfied comment instance`, async () => {
            const comment1 = await generateMockPost({ communityAddress: communityAddress, pkc: pkc });
            const commentToPublish = await pkc.createComment(JSON.parse(JSON.stringify(comment1)));
            await publishWithExpectedResult({ publication: commentToPublish, expectedChallengeSuccess: true });
            // Ensure comment1 has a signed pubsub message for comparison.
            if (!comment1.raw.pubsubMessageToPublish) {
                await comment1._initCommunity();
                await comment1._signPublicationWithCommunityFields();
            }
            expect(commentToPublish.raw.pubsubMessageToPublish!).to.deep.equal(comment1.raw.pubsubMessageToPublish!);
            expect(commentToPublish.toJSONPubsubRequestToEncrypt()).to.deep.equal(comment1.toJSONPubsubRequestToEncrypt());
        });

        it(`Can publish a post with linkHtmlTagName defined`, async () => {
            const post = await generateMockPost({
                communityAddress: communityAddress,
                pkc: pkc,
                postProps: {
                    linkHtmlTagName: "img",
                    link: "https://google.com"
                }
            });
            expect(post.linkHtmlTagName).to.equal("img");
            expect(post.link).to.equal("https://google.com");

            await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
            expect(post.linkHtmlTagName).to.equal("img");
            expect(post.link).to.equal("https://google.com");

            const remotePost = await pkc.getComment({ cid: post.cid });
            expect(remotePost.linkHtmlTagName).to.equal("img");
            expect(remotePost.link).to.equal("https://google.com");
        });

        it.sequential(`A post with author.wallet = {} doesn't cause issues with pages or signatures`, async () => {
            const post = await generateMockPost({
                communityAddress: communityAddress,
                pkc: pkc,
                postProps: { author: { wallets: {} } }
            });
            // pkc.createComment will remove empty {}, so author.wallets will be undefined
            expect(post.author.wallets).to.be.undefined;
            await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
            expect(post.author.wallets).to.be.undefined;

            await waitTillPostInCommunityInstancePages(post as Comment & { cid: string }, community);
            const postInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(post.cid, community.posts);
            expect(postInPage.author.wallets).to.be.undefined;

            const loadedPost = await pkc.getComment({ cid: post.cid }); // should fail if signature is incorrect
            expect(loadedPost.author.wallets).to.be.undefined;
        });

        itSkipIfRpc(`publish() can be caught if community failed to load`, async () => {
            const randomSigner = await pkc.createSigner();
            const downCommunityAddress = randomSigner.address; // an offline community
            const post = await generateMockPost({ communityAddress: downCommunityAddress, pkc: pkc });
            pkc._timeouts["community-ipns"] = 100; // need to change time out from 5 minutes to 100ms

            try {
                await post.publish();
                expect.fail("should fail");
            } catch (e) {
                expect((e as PKCError).code).to.be.oneOf([
                    "ERR_IPNS_RESOLUTION_P2P_TIMEOUT", // for kubo-rpc-client
                    "ERR_FAILED_TO_FETCH_COMMUNITY_FROM_GATEWAYS", // for ipfs gateways
                    "ERR_RESOLVED_IPNS_P2P_TO_UNDEFINED", // for kubo-rpc-client
                    "ERR_FAILED_TO_RESOLVE_IPNS_VIA_IPFS_P2P" // for libp2p/helia
                ]);
            }
            expect(post.publishingState).to.equal("failed");
            expect(post.state).to.equal("stopped");
        });

        it(`Can publish a post whose signature is defined prior to pkc.createComment()`, async () => {
            const signer = await pkc.createSigner();
            const communityPublicKey = "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR";
            const propsToSign: {
                communityAddress: string;
                communityPublicKey: string;
                timestamp: number;
                author: { displayName: string };
                protocolVersion: string;
                content: string;
                title: string;
            } = {
                communityAddress: communityPublicKey,
                communityPublicKey,
                timestamp: Math.round(Date.now() / 1000),
                author: { displayName: "Mock Author - 1690130836.1711266" + Math.random() },
                protocolVersion: "1.0.0",
                content: "Mock content - 1690130836.1711266" + Math.random(),
                title: "Mock Post - 1690130836.1711266" + Math.random()
            };
            const signature = await signComment({ comment: { ...propsToSign, signer }, pkc: pkc, log: testLog });
            const post = await pkc.createComment({
                communityPublicKey,
                timestamp: propsToSign.timestamp,
                author: propsToSign.author,
                protocolVersion: propsToSign.protocolVersion,
                content: propsToSign.content,
                title: propsToSign.title,
                signature
            });
            expect(post.signature).to.deep.equal(signature);
            await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
            await post.stop();
        });
    });

    describe.concurrent(`Publishing replies - ${config.name}`, async () => {
        let pkc: PKC;

        beforeAll(async () => {
            pkc = await config.pkcInstancePromise();
        });

        afterAll(async () => await pkc.destroy());

        it(`Can publish a reply with title, content and link defined`, async () => {
            const title = `Test title on Comment ${Date.now()} ${Math.random()}`;
            const content = "Random Content" + Math.random();
            const link = "https://pkc.com";
            const post = await publishRandomPost({ communityAddress: communityAddress, pkc: pkc });
            await post.update();
            const reply = await publishRandomReply({
                parentComment: post as CommentIpfsWithCidDefined,
                pkc: pkc,
                commentProps: {
                    title,
                    content,
                    link
                }
            });
            expect(reply.title).to.equal(title);
            expect(reply.content).to.equal(content);
            expect(reply.link).to.equal(link);

            await waitTillReplyInParentPagesInstance(reply as unknown as ReplyWithRequiredFields, post);
            const replyInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(reply.cid, post.replies);
            expect(replyInPage.title).to.equal(title);
            expect(replyInPage.content).to.equal(content);
            expect(replyInPage.link).to.equal(link);
        });

        [2, 3, 10, 30].map((depth) =>
            it(`Can publish reply with depth = ${depth}`, async () => {
                const community = await pkc.getCommunity({ address: communityAddress });
                const reply = await publishCommentWithDepth({ depth, community: community });
                expect(reply.depth).to.be.equal(depth);

                const parentComment = await pkc.getComment({ cid: reply.parentCid });
                await parentComment.update();

                await waitTillReplyInParentPagesInstance(reply as unknown as ReplyWithRequiredFields, parentComment);
                const replyInPage = await iterateThroughPagesToFindCommentInParentPagesInstance(reply.cid, parentComment.replies);
                expect(replyInPage).to.exist;
                expect(replyInPage.content).to.equal(reply.content);
                expect(replyInPage.timestamp).to.equal(reply.timestamp);
                expect(replyInPage.depth).to.equal(reply.depth);
            })
        );
    });
});
