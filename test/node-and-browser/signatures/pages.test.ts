import { beforeAll, afterAll, expect } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { mockRemotePKC, createMockNameResolver } from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import { verifyPage } from "../../../dist/node/signer/signatures.js";
import { messages } from "../../../dist/node/errors.js";
import signers from "../../fixtures/signers.js";
import { clone } from "remeda";
import { v4 as uuidV4 } from "uuid";

import validPageIpfsFixture from "../../fixtures/valid_page.json" with { type: "json" };
import validPageWithNameFixture from "../../fixtures/valid_page_with_name.json" with { type: "json" };
import pageWithEditsFixture from "../../fixtures/valid_page_with_edits.json" with { type: "json" };

import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";
import type { PageIpfs } from "../../../dist/node/pages/types.js";

// Free signer/verify helpers and raw clients take a required log (issue #493); tests use the process-default root
const testLog = Logger({ namespace: "pkc-js:test:pages" });

const communityAddress = "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR";

// When parentCid is undefined, it means we're verifying a community posts page (depth -1)
const getParentComment = (parentCid: string | undefined) => {
    if (parentCid === undefined) {
        return { cid: undefined as undefined, depth: -1 as const, postCid: undefined as undefined };
    }
    // For nested pages, we'd need more info, but in these tests we only use undefined
    return { cid: undefined as undefined, depth: -1 as const, postCid: undefined as undefined };
};

const verifyPageJsonAlongWithObject = async (
    pageJson: PageIpfs,
    pkc: PKCType,
    community: RemoteCommunity,
    parentCid: string | undefined
) => {
    // randomize pageCid so that we don't rely on cache
    const parentComment = getParentComment(parentCid);
    const pageObjRes = await verifyPage({
        pageCid: uuidV4(),
        pageSortName: "hot",
        page: JSON.parse(JSON.stringify(pageJson)),
        resolveAuthorNames: pkc.resolveAuthorNames,
        clientsManager: pkc._clientsManager,
        community: community,
        parentComment,
        validatePages: true,
        validateUpdateSignature: true,
        log: testLog
    });
    const pageJsonRes = await verifyPage({
        pageCid: uuidV4(),
        pageSortName: "hot",
        page: pageJson,
        resolveAuthorNames: pkc.resolveAuthorNames,
        clientsManager: pkc._clientsManager,
        community: community,
        parentComment,
        validatePages: true,
        validateUpdateSignature: true,
        log: testLog
    });
    expect(pageObjRes).to.deep.equal(pageJsonRes);
    return pageObjRes;
};

// RPC tests don't need to run this because clients of RPC trust RPC response and won't validate

describeSkipIfRpc(`verify pages`, async () => {
    let pkc: PKCType;
    let community: RemoteCommunity;
    beforeAll(async () => {
        pkc = await mockRemotePKC();
        community = await pkc.getCommunity({ address: communityAddress });
    });

    afterAll(async () => {
        await pkc.destroy();
    });

    it(`Can validate page from live community`, async () => {
        const page = community.raw.communityIpfs.posts.pages.hot;
        const pageVerification = await verifyPageJsonAlongWithObject(page, pkc, community, undefined);
        expect(pageVerification).to.deep.equal({ valid: true });
    });

    it(`A page whose comments carry author edits can be validated`, async () => {
        const page = clone(pageWithEditsFixture) as PageIpfs;
        const verification = await verifyPageJsonAlongWithObject(page, pkc, community, undefined);
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`verifyPage will return valid when comment.author.name (domain) resolves to address different than the signer's`, async () => {
        // verifyPage would override the incorrect domain
        const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
        // New wire format uses author.name for domains
        const commentWithDomainIndex = invalidPage.comments.findIndex(
            (pageComment) => typeof pageComment.comment.author?.name === "string"
        );
        expect(commentWithDomainIndex).to.be.greaterThanOrEqual(0);
        const domainName = invalidPage.comments[commentWithDomainIndex].comment.author!.name!;

        const tempPKC: PKCType = await mockRemotePKC({
            mockResolve: false,
            pkcOptions: {
                nameResolvers: [
                    createMockNameResolver({
                        records: new Map([[domainName, signers[3].address]]), // Resolve to wrong address intentionally
                        includeDefaultRecords: true
                    })
                ]
            }
        });

        const verification = await verifyPageJsonAlongWithObject(invalidPage, tempPKC, community, undefined);
        expect(verification).to.deep.equal({ valid: true });
        expect(invalidPage.comments[commentWithDomainIndex].comment.author!.name).to.equal(domainName);
        await tempPKC.destroy();
    });

    describe(`A community owner changing any of comment fields in page will invalidate`, async () => {
        beforeAll(async () => {
            const page = clone(validPageIpfsFixture) as PageIpfs;
            const verificaiton = await verifyPageJsonAlongWithObject(page, pkc, community, undefined);
            expect(verificaiton).to.deep.equal({ valid: true });
        });

        it(`comment.flairs (original)`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            // Add flairs to a comment that had none. flairs is an author-signable field, so the
            // signable-field guard (issue #249) rejects it before the CID comparison ever runs;
            // previously this surfaced as ERR_COMMENT_UPDATE_DIFFERENT_CID_THAN_COMMENT.
            invalidPage.comments[0].comment.flairs = [{ text: "Injected Flair" }];
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({
                valid: false,
                reason: messages.ERR_COMMENT_IPFS_RECORD_INCLUDES_SIGNABLE_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES
            });
        });
        it("comment.content (author has never modified comment.content before))", async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            const commentWithNoEditIndex = invalidPage.comments.findIndex((pageComment) => !pageComment.commentUpdate.edit?.content);
            invalidPage.comments[commentWithNoEditIndex].comment.content = "Content modified by community illegally";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });

        it(`comment.content (when author has modified comment.content before)`, async () => {
            // This fixture has comments with commentUpdate.edit.content
            const invalidPage = clone(pageWithEditsFixture) as PageIpfs;
            const commentWithEditIndex = invalidPage.comments.findIndex((pageComment) => pageComment.commentUpdate.edit?.content);
            expect(commentWithEditIndex).to.be.greaterThanOrEqual(0);
            invalidPage.comments[commentWithEditIndex].comment.content = "Content modified by community illegally";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });

        // BSIP-2: a signature's type MUST be "ed25519". A page verifies its CommentUpdates without checking their
        // signature bytes (the community record that links the page is signed), so the type needs its own check (#614)
        it(`commentUpdate.signature.type that is not ed25519`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            invalidPage.comments[0].commentUpdate.signature = { ...invalidPage.comments[0].commentUpdate.signature, type: "secp256k1" };
            // validateUpdateSignature: false is how pages loaded from the network are verified (src/pages/pages.ts)
            const verification = await verifyPage({
                pageCid: uuidV4(),
                pageSortName: "hot",
                page: invalidPage,
                resolveAuthorNames: pkc.resolveAuthorNames,
                clientsManager: pkc._clientsManager,
                community,
                parentComment: getParentComment(undefined),
                validatePages: true,
                validateUpdateSignature: false,
                log: testLog
            });
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });

        it(`commentUpdate.edit.content`, async () => {
            // This fixture has comments with commentUpdate.edit.content
            const invalidPage = clone(pageWithEditsFixture) as PageIpfs;
            const commentWithEditIndex = invalidPage.comments.findIndex((pageComment) => pageComment.commentUpdate.edit?.content);
            invalidPage.comments[commentWithEditIndex].commentUpdate.edit!.content = "Content modified by community illegally";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });

        it(`commentUpdate.edit.spoiler`, async () => {
            // This fixture has comments with commentUpdate.edit.spoiler
            const invalidPage = clone(pageWithEditsFixture) as PageIpfs;
            const commentWithSpoilerIndex = invalidPage.comments.findIndex((pageComment) => pageComment.commentUpdate.edit?.spoiler);
            expect(commentWithSpoilerIndex).to.be.greaterThanOrEqual(0);
            invalidPage.comments[commentWithSpoilerIndex].commentUpdate.edit!.spoiler =
                !invalidPage.comments[commentWithSpoilerIndex].commentUpdate.edit!.spoiler;
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });

        it(`commentUpdate.edit.deleted`, async () => {
            // This fixture has comments with commentUpdate.edit
            const invalidPage = clone(pageWithEditsFixture) as PageIpfs;
            const commentWithDeletedIndex = invalidPage.comments.findIndex((pageComment) => pageComment.commentUpdate.edit);
            expect(commentWithDeletedIndex).to.be.greaterThanOrEqual(0);
            invalidPage.comments[commentWithDeletedIndex].commentUpdate.edit!.deleted = !Boolean(
                invalidPage.comments[commentWithDeletedIndex].commentUpdate.edit!.deleted
            );
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });

        it(`comment.link`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            const commentWithLinkIndex = invalidPage.comments.findIndex((pageComment) => pageComment.comment.link);
            expect(commentWithLinkIndex).to.be.greaterThanOrEqual(0);
            invalidPage.comments[commentWithLinkIndex].comment.link = "https://differentLinkzz.com";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });
        it(`comment.parentCid`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            const commentWithRepliesIndex = invalidPage.comments.findIndex(
                (pageComment) => pageComment.commentUpdate.replyCount > 0 && pageComment.commentUpdate.replies?.pages
            );
            expect(commentWithRepliesIndex).to.be.greaterThanOrEqual(0);
            const preloadedPageSortName = Object.keys(invalidPage.comments[commentWithRepliesIndex].commentUpdate.replies!.pages)[0];
            (
                invalidPage.comments[commentWithRepliesIndex].commentUpdate.replies!.pages[preloadedPageSortName] as PageIpfs
            ).comments[0].comment.parentCid += "123"; // Should invalidate page
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });
        it(`comment.communityPublicKey (tampered signed field)`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            (invalidPage.comments[0].comment as Record<string, unknown>).communityPublicKey += "1234";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY });
        });
        it(`comment.communityName (tampered signed field)`, async () => {
            // Use fixture with communityName in signedPropertyNames (domain-based community)
            const invalidPage = clone(validPageWithNameFixture) as PageIpfs;
            (invalidPage.comments[0].comment as Record<string, unknown>).communityName = "fake.eth";
            const domainCommunity = {
                publicKey: "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR",
                name: "testcommunity.eth",
                signature: community.signature
            };
            const parentComment = getParentComment(undefined);
            const verification = await verifyPage({
                pageCid: uuidV4(),
                pageSortName: "hot",
                page: invalidPage,
                resolveAuthorNames: pkc.resolveAuthorNames,
                clientsManager: pkc._clientsManager,
                community: domainCommunity,
                parentComment,
                validatePages: true,
                validateUpdateSignature: true,
                log: testLog
            });
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY });
        });
        it("comment.timestamp", async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            invalidPage.comments[0].comment.timestamp += 1;
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });
        // author.address is a runtime field: a comment that carries one is refused before its signature is checked
        it(`comment.author.address (ed25519)`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            (invalidPage.comments[0].comment.author as { address: string }).address =
                "12D3KooWJJcSwMHrFvsFL7YCNDLD93kBczEfkHpPNdxcjZwR2X2Y"; // Random address
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IPFS_AUTHOR_INCLUDES_RESERVED_FIELD });
        });
        it(`comment.author.previousCommentCid`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            invalidPage.comments[0].comment.author.previousCommentCid! += "1";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });
        it(`comment.author.displayName`, async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            invalidPage.comments[0].comment.author.displayName! += "1";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });
        it("comment.author.wallets", async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            const commentWithWalletsIndex = invalidPage.comments.findIndex((comment) => comment.comment.author.wallets);
            expect(commentWithWalletsIndex).to.be.greaterThanOrEqual(0);
            // Corrupt the wallets by converting to string (this is intentional to test signature validation)
            (invalidPage.comments[commentWithWalletsIndex].comment.author as { wallets: unknown }).wallets =
                String(invalidPage.comments[commentWithWalletsIndex].comment.author.wallets) + "12234";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });
        it("comment.author.avatar", async () => {
            const invalidPage = clone(validPageIpfsFixture) as PageIpfs;
            const commentWithAvatarIndex = invalidPage.comments.findIndex((comment) => comment.comment.author.avatar);
            expect(commentWithAvatarIndex).to.be.greaterThanOrEqual(0);
            invalidPage.comments[commentWithAvatarIndex].comment.author.avatar!.id += "12234";
            const verification = await verifyPageJsonAlongWithObject(invalidPage, pkc, community, undefined);
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
        });
    });

    it(`Page is invalid when verifying key-only community has different publicKey`, async () => {
        const page = clone(validPageIpfsFixture) as PageIpfs;
        const verification = await verifyPage({
            pageCid: uuidV4(),
            pageSortName: "hot",
            page,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager,
            community: { publicKey: "12D3KooWJJcSwMHrFvsFL7YCNDLD93kBczEfkHpPNdxcjZwR2X2Y", signature: community.signature },
            parentComment: { cid: undefined, depth: -1, postCid: undefined },
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY });
    });

    it(`Page is invalid when verifying community has different name than comment's communityName`, async () => {
        const page = clone(validPageIpfsFixture) as PageIpfs;
        // Add communityName to the record — name check in verifyCommentIpfs fires before signature check
        (page.comments[0].comment as Record<string, unknown>).communityName = "real.eth";
        const verification = await verifyPage({
            pageCid: uuidV4(),
            pageSortName: "hot",
            page,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager,
            community: { publicKey: communityAddress, name: "different.eth", signature: community.signature },
            parentComment: { cid: undefined, depth: -1, postCid: undefined },
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY });
    });

    it(`Domain fixture is valid when verified against matching domain community`, async () => {
        const page = clone(validPageWithNameFixture) as PageIpfs;
        const domainCommunity = {
            publicKey: "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR",
            name: "testcommunity.eth",
            signature: community.signature
        };
        const verification = await verifyPage({
            pageCid: uuidV4(),
            pageSortName: "hot",
            page,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager,
            community: domainCommunity,
            parentComment: { cid: undefined, depth: -1, postCid: undefined },
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`Key rotation is allowed for domain communities (different publicKey, same name)`, async () => {
        // Domain fixture has communityName: "testcommunity.eth" and communityPublicKey: "12D3KooWN5..."
        // Verify with a community that has the same name but a DIFFERENT publicKey
        const page = clone(validPageWithNameFixture) as PageIpfs;
        const rotatedKeyCommunity = {
            publicKey: "12D3KooWJJcSwMHrFvsFL7YCNDLD93kBczEfkHpPNdxcjZwR2X2Y", // different key
            name: "testcommunity.eth", // same name
            signature: community.signature
        };
        const verification = await verifyPage({
            pageCid: uuidV4(),
            pageSortName: "hot",
            page,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager,
            community: rotatedKeyCommunity,
            parentComment: { cid: undefined, depth: -1, postCid: undefined },
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`A page is invalid when the community without a name has a different publicKey`, async () => {
        // The fixture's comments are signed for communityPublicKey "12D3KooWN5..."
        const page = clone(pageWithEditsFixture) as PageIpfs;
        const verification = await verifyPage({
            pageCid: uuidV4(),
            pageSortName: "hot",
            page,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager,
            community: { publicKey: "12D3KooWJJcSwMHrFvsFL7YCNDLD93kBczEfkHpPNdxcjZwR2X2Y", signature: community.signature },
            parentComment: { cid: undefined, depth: -1, postCid: undefined },
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY });
    });

    it(`Domain community: tampered communityPublicKey with matching name is caught by CID mismatch`, async () => {
        // When a domain community checks pages, it only validates name (key rotation allowed).
        // Tampering communityPublicKey passes the community check, but changes the CID since it's signed.
        const page = clone(validPageWithNameFixture) as PageIpfs;
        (page.comments[0].comment as Record<string, unknown>).communityPublicKey = "12D3KooWJJcSwMHrFvsFL7YCNDLD93kBczEfkHpPNdxcjZwR2X2Y";
        const domainCommunity = {
            publicKey: "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR",
            name: "testcommunity.eth",
            signature: community.signature
        };
        const verification = await verifyPage({
            pageCid: uuidV4(),
            pageSortName: "hot",
            page,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager,
            community: domainCommunity,
            parentComment: { cid: undefined, depth: -1, postCid: undefined },
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        // communityPublicKey is a signed field, so tampering invalidates the signature
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
    });
});
