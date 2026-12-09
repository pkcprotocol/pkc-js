import { beforeAll, afterAll, expect } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { mockRemotePKC, resolveWhenConditionIsTrue, createMockNameResolver } from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import {
    signComment,
    _signJson,
    verifyCommentUpdate,
    signCommentUpdate,
    signCommentEdit,
    verifyCommentPubsubMessage,
    verifyCommentIpfs
} from "../../../dist/node/signer/signatures.js";
import { messages } from "../../../dist/node/errors.js";
import { parseCommentUpdateSchemaWithPKCErrorIfItFails } from "../../../dist/node/schema/schema-util.js";
import signers from "../../fixtures/signers.js";
import { timestamp } from "../../../dist/node/util.js";
import { clone, omit } from "remeda";
import validCommentFixture from "../../fixtures/signatures/comment/commentUpdate/valid_comment_ipfs.json" with { type: "json" };
import validCommentAvatarFixture from "../../fixtures/signatures/comment/valid_comment_avatar_fixture.json" with { type: "json" };
import validCommentAuthorNameDomainFixture from "../../fixtures/signatures/comment/valid_comment_author_name_as_domain.json" with { type: "json" };
import validCommentUpdateFixture from "../../fixtures/signatures/comment/commentUpdate/valid_comment_update.json" with { type: "json" };
import validCommentUpdateWithAuthorEditFixture from "../../fixtures/signatures/comment/commentUpdate_authorEdit/valid_comment_update.json" with { type: "json" };
import validCommentWithAuthorEditFixture from "../../fixtures/signatures/comment/commentUpdate_authorEdit/valid_comment_ipfs.json" with { type: "json" };
import { comment as fixtureComment } from "../../fixtures/publications.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type {
    CommentOptionsToSign,
    CommentPubsubMessagePublication,
    CommentIpfsType,
    CommentIpfsWithCidPostCidDefined,
    CommentUpdateType
} from "../../../dist/node/publications/comment/types.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";
import type { Comment } from "../../../dist/node/publications/comment/comment.js";

// Free signer/verify helpers and raw clients take a required log (issue #493); tests use the process-default root
const testLog = Logger({ namespace: "pkc-js:test:comment" });

// Protocol version constant
const PROTOCOL_VERSION = "1.0.0";

type LegacyCommentPublication = CommentPubsubMessagePublication & {
    author: {
        address?: string;
        name?: string;
    };
};

const fixtureSignature = {
    signature: "RTBNJ8bEnvEENOAxzk3pqxc9I3a0M9H7qlXsL5yu2frEEbJKqf789eFVnmyccmB99hyBb1Hyw5Soqma+RIxIAw",
    publicKey: "CFhuD55tmzZjWZ113tZbDw/AsuNDkgSdvCCbPeqiF10",
    type: "ed25519",
    signedPropertyNames: Object.keys(fixtureComment).sort()
};

// Helper to create a comment with all required fields for signing
function createCommentToSign(opts: {
    communityAddress: string;
    author?: CommentOptionsToSign["author"];
    signer: (typeof signers)[0];
    title?: string;
    content?: string;
}): CommentOptionsToSign {
    return {
        communityAddress: opts.communityAddress,
        ...(opts.author === undefined ? undefined : { author: opts.author }),
        timestamp: timestamp(),
        protocolVersion: PROTOCOL_VERSION,
        title: opts.title ?? "Test post signature",
        content: opts.content ?? "some content...",
        signer: opts.signer
    };
}

describe("sign comment", async () => {
    let pkc: PKCType;
    let signedCommentClone: CommentPubsubMessagePublication;
    beforeAll(async () => {
        pkc = await mockRemotePKC();
    });

    afterAll(async () => {
        await pkc.destroy();
    });

    it("Can sign a comment with randomly generated key", async () => {
        const signer = await pkc.createSigner();

        const comment = createCommentToSign({
            communityAddress: signers[0].address,
            signer
        });
        const signature = await signComment({ comment, pkc: pkc, log: testLog });
        expect(signature.publicKey).to.equal(signer.publicKey);
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(comment, ["signer", "communityAddress"]) };
        const verificaiton = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verificaiton).to.deep.equal({ valid: true });
        signedCommentClone = clone(signedComment);
    });

    it("Can sign a comment with an imported key", async () => {
        const signer = await pkc.createSigner({ privateKey: signers[1].privateKey, type: "ed25519" });
        const comment = createCommentToSign({
            communityAddress: signers[0].address,
            signer
        });
        const signature = await signComment({ comment, pkc: pkc, log: testLog });
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(comment, ["signer", "communityAddress"]) };
        expect(signedComment.signature.publicKey).to.be.equal(signers[1].publicKey, "Generated public key should be same as provided");
        const verificaiton = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verificaiton).to.deep.equal({ valid: true });
    });

    it("signComment author signature is correct and deterministic", async () => {
        // Note: fixtureComment doesn't have protocolVersion, and communityAddress is now
        // omitted from signedPropertyNames. We verify determinism (signing twice produces same result)
        const commentToSign = { ...fixtureComment, signer: signers[1] } as unknown as CommentOptionsToSign;
        const authorSignature = await signComment({ comment: commentToSign, pkc: pkc, log: testLog });
        expect(authorSignature).to.exist;
        expect(authorSignature.publicKey).to.equal(signers[1].publicKey);
        expect(authorSignature.type).to.equal("ed25519");
        // communityAddress should NOT be in signedPropertyNames
        expect(authorSignature.signedPropertyNames).to.not.include("communityAddress");
        // Verify determinism: signing same input again produces same signature
        const authorSignature2 = await signComment({ comment: commentToSign, pkc: pkc, log: testLog });
        expect(authorSignature2.signature).to.equal(authorSignature.signature);
        expect(authorSignature2.signedPropertyNames.sort()).to.deep.equal(authorSignature.signedPropertyNames.sort());
    });

    it(`signComment throws with author.name not being a domain`, async () => {
        const cloneComment = clone(signedCommentClone) as CommentPubsubMessagePublication;
        delete (cloneComment as { signature?: unknown }).signature;
        cloneComment.author = { name: "gibbreish" };
        try {
            const commentToSign: CommentOptionsToSign = {
                ...cloneComment,
                protocolVersion: PROTOCOL_VERSION,
                signer: signers[7],
                communityAddress: signers[7].address
            };
            await signComment({ comment: commentToSign, pkc: pkc, log: testLog });
            expect.fail("Should have thrown");
        } catch (e) {
            expect((e as { code: string }).code).to.equal("ERR_AUTHOR_ADDRESS_IS_NOT_A_DOMAIN_OR_B58");
        }
    });
    it("can sign a comment without author", async () => {
        const signer = signers[7];
        const comment = createCommentToSign({
            communityAddress: signer.address,
            signer,
            title: "comment title",
            content: "comment content"
        });
        const signature = await signComment({ comment, pkc: pkc, log: testLog });
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(comment, ["signer", "communityAddress"]) };
        const res = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(res).to.deep.equal({ valid: true });
    });
    it("can sign a comment with author.name as domain", async () => {
        const signer = signers[4];

        const comment = createCommentToSign({
            communityAddress: signer.address,
            author: { name: "plebbit.eth" },
            signer,
            title: "comment title",
            content: "comment content"
        });
        const signature = await signComment({ comment, pkc: pkc, log: testLog });
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(comment, ["signer", "communityAddress"]) };
        const res = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: false,
            clientsManager: pkc._clientsManager
        });
        expect(res).to.deep.equal({ valid: true });
    });
    it("can sign a comment with author.displayName = undefined", async () => {
        const signer = signers[4];

        const comment = createCommentToSign({
            communityAddress: signer.address,
            signer,
            title: "comment title",
            content: "comment content"
        });
        // Override timestamp for deterministic test
        (comment as { timestamp: number }).timestamp = 12345678;
        const signature = await signComment({ comment, pkc: pkc, log: testLog });
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(comment, ["signer", "communityAddress"]) };
        const res = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(res).to.deep.equal({ valid: true });
    });
});

// Clients of RPC will trust the response of RPC and won't validate
describeSkipIfRpc("verify Comment", async () => {
    let pkc: PKCType;
    beforeAll(async () => {
        pkc = await mockRemotePKC();
    });

    afterAll(async () => {
        await pkc.destroy();
    });

    it(`Valid signature fixture is validated correctly`, async () => {
        // Sign the fixture comment with the current signing logic and verify
        const commentToSign = { ...fixtureComment, signer: signers[1] } as unknown as CommentOptionsToSign;
        const freshSignature = await signComment({ comment: commentToSign, pkc: pkc, log: testLog });
        const fixtureWithSignature = {
            ...omit(commentToSign, ["signer", "communityAddress"]),
            signature: freshSignature
        } as unknown as CommentPubsubMessagePublication;
        const verification = await verifyCommentPubsubMessage({
            comment: fixtureWithSignature,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it("verifyCommentPubsubMessage failure with wrong signature", async () => {
        const invalidSignature = clone(fixtureSignature);
        invalidSignature.signature += "1";

        // Note: fixtureComment doesn't have protocolVersion
        const wronglySignedPublication = { ...fixtureComment, signature: invalidSignature } as unknown as CommentPubsubMessagePublication;
        const verification = await verifyCommentPubsubMessage({
            comment: wronglySignedPublication,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
    });

    it(`Valid Comment fixture is validated correctly`, async () => {
        const comment = clone(validCommentFixture) as CommentIpfsType;

        const verification = await verifyCommentIpfs({
            comment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmTest"
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    // The format from before the community rename: a signed author.address, and one signed subplebbitAddress naming
    // the community. Both are reserved, so the record is refused however well it is signed (issue #669)
    it(`A CommentIpfs whose signed author carries address is invalid`, async () => {
        const { signature, ...comment } = clone(validCommentFixture) as CommentIpfsType;
        const oldFormat = { ...comment, author: { ...comment.author, address: signers[1].address } };
        const resigned = { ...oldFormat, signature: await _signJson(signature.signedPropertyNames, oldFormat, signers[1], testLog) };

        const verification = await verifyCommentIpfs({
            comment: resigned as CommentIpfsType,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmAuthorAddressTest"
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IPFS_AUTHOR_INCLUDES_RESERVED_FIELD });
    });

    it(`A CommentIpfs signed with subplebbitAddress is invalid`, async () => {
        const { signature, ...comment } = clone(validCommentFixture) as CommentIpfsType;
        const oldFormat = { ...comment, subplebbitAddress: comment.communityPublicKey };
        const signedPropertyNames = [...signature.signedPropertyNames, "subplebbitAddress"];
        const resigned = { ...oldFormat, signature: await _signJson(signedPropertyNames, oldFormat, signers[1], testLog) };

        const verification = await verifyCommentIpfs({
            comment: resigned as CommentIpfsType,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmSubplebbitAddressTest"
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IPFS_RECORD_INCLUDES_RESERVED_FIELD });
    });

    it(`A comment with avatar fixture is validated correctly`, async () => {
        const comment = clone(validCommentAvatarFixture) as CommentIpfsType;
        const verification = await verifyCommentIpfs({
            comment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: true,
            calculatedCommentCid: "QmTest"
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`verifyCommentPubsubMessage invalidates a comment with tampered author.name`, async () => {
        const comment = clone({ ...fixtureComment, signature: fixtureSignature }) as unknown as LegacyCommentPublication;
        comment.author.name = "gibbresish";
        const verification = await verifyCommentPubsubMessage({
            comment: comment as unknown as CommentPubsubMessagePublication,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        // Modifying author.name without re-signing invalidates the signature
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
    });
    it("verifyCommentPubsubMessage validates a comment without author", async () => {
        const signer = await pkc.createSigner();
        const commentToSign = createCommentToSign({
            communityAddress: signers[0].address,
            signer,
            title: "Authorless verification",
            content: "some content"
        });
        const comment: CommentPubsubMessagePublication = {
            ...omit(commentToSign, ["signer", "communityAddress"]),
            signature: await signComment({ comment: commentToSign, pkc: pkc, log: testLog })
        };
        const verification = await verifyCommentPubsubMessage({
            comment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`Can sign and verify a comment with flairs`, async () => {
        const signer = await pkc.createSigner();
        const commentToSign: CommentOptionsToSign = {
            communityAddress: signers[0].address,
            timestamp: timestamp(),
            protocolVersion: PROTOCOL_VERSION,
            title: "Post with flairs",
            content: "Testing flairs",
            flairs: [{ text: "Discussion" }, { text: "Verified", backgroundColor: "#00ff00" }],
            signer
        };
        const signature = await signComment({ comment: commentToSign, pkc: pkc, log: testLog });
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(commentToSign, ["signer", "communityAddress"]) };
        const verification = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verification).to.deep.equal({ valid: true });
        expect(signedComment.signature.signedPropertyNames).to.include("flairs");
    });

    it(`Can verify a comment whose author.flairs have been changed`, async () => {
        const signer = await pkc.createSigner();
        const commentToSign: CommentOptionsToSign = {
            communityAddress: signers[0].address,
            author: { flairs: [{ text: "Original" }] },
            timestamp: timestamp(),
            protocolVersion: PROTOCOL_VERSION,
            title: "Post with author flairs",
            content: "Testing author flairs",
            signer
        };
        const signature = await signComment({ comment: commentToSign, pkc: pkc, log: testLog });
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(commentToSign, ["signer", "communityAddress"]) };

        // Tamper with author.flairs
        signedComment.author.flairs = [{ text: "Tampered" }];
        const verification = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
    });

    it(`can verify a comment whose flairs have been changed by mod`, async () => {
        // Signing a comment with flairs, then modifying the flairs should invalidate the signature
        const signer = await pkc.createSigner();
        const commentToSign: CommentOptionsToSign = {
            communityAddress: signers[0].address,
            timestamp: timestamp(),
            protocolVersion: PROTOCOL_VERSION,
            title: "Post to be mod-flaired",
            content: "Testing mod flairs tampering",
            flairs: [{ text: "Original" }],
            signer
        };
        const signature = await signComment({ comment: commentToSign, pkc: pkc, log: testLog });
        const signedComment: CommentPubsubMessagePublication = { signature, ...omit(commentToSign, ["signer", "communityAddress"]) };

        // Tamper with flairs as if a mod changed them
        signedComment.flairs = [{ text: "Mod Changed" }];
        const verification = await verifyCommentPubsubMessage({
            comment: signedComment,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: pkc._clientsManager
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
    });

    it(`verifyCommentIpfs rejects a tampered signature even after the same CID was previously verified as valid`, async () => {
        const validComment = clone(validCommentFixture) as CommentIpfsType;
        const calculatedCommentCid = "QmCacheBugTest";

        // First call: valid signature, populates the cache
        const validVerification = await verifyCommentIpfs({
            comment: validComment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid
        });
        expect(validVerification).to.deep.equal({ valid: true });

        // Second call: same CID but tampered signature — must NOT return cached { valid: true }
        const tamperedComment = clone(validCommentFixture) as CommentIpfsType;
        tamperedComment.signature.signature += "invalid";
        const tamperedVerification = await verifyCommentIpfs({
            comment: tamperedComment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid
        });
        expect(tamperedVerification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
    });

    // communityName/communityPublicKey are author-signable, and verifyCommentIpfs rejects a record
    // carrying a signable field outside signature.signedPropertyNames (issue #249). So the records
    // below are signed fresh with the community fields included, rather than patched onto a fixture
    // after signing, which is exactly the forgery the guard exists to reject.
    const signCommentIpfsWithCommunityFields = async (communityFields: { communityName?: string; communityPublicKey?: string }) => {
        const signer = await pkc.createSigner();
        const commentToSign: CommentOptionsToSign = {
            ...createCommentToSign({ communityAddress: communityFields.communityName ?? signers[0].address, signer }),
            ...communityFields
        };
        return {
            ...omit(commentToSign, ["signer", "communityAddress"]),
            signature: await signComment({ comment: commentToSign, pkc, log: testLog }),
            depth: 0
        } as CommentIpfsType;
    };

    it(`verifyCommentIpfs passes when communityPublicKey differs from community but communityName matches (key rotation)`, async () => {
        // Simulate key rotation: comment was published under old key, community now has new key.
        // getCommunityNameFromWire returns communityName first, so the address check uses the domain, not the key.
        const comment = await signCommentIpfsWithCommunityFields({
            communityName: "example.eth",
            communityPublicKey: signers[6].address // "old" key, differs from community's current
        });

        const verification = await verifyCommentIpfs({
            comment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmKeyRotationTest",
            communityNameFromInstance: "example.eth" // matches communityName
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`verifyCommentIpfs returns invalid when communityName from record mismatches communityNameFromInstance`, async () => {
        const comment = await signCommentIpfsWithCommunityFields({ communityName: "real.eth" });

        const verification = await verifyCommentIpfs({
            comment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmNameMismatchTest",
            communityNameFromInstance: "forged.eth"
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IPFS_COMMUNITY_NAME_MISMATCH });
    });

    // Issue #636: example.eth and example.bso are different names
    it(`verifyCommentIpfs rejects a comment signed for example.eth as a comment of example.bso, and the other way round`, async () => {
        for (const [signedFor, instanceName] of [
            ["example.eth", "example.bso"],
            ["example.bso", "example.eth"]
        ]) {
            const comment = await signCommentIpfsWithCommunityFields({ communityName: signedFor });
            const verification = await verifyCommentIpfs({
                comment,
                clientsManager: pkc._clientsManager,
                resolveAuthorNames: false,
                calculatedCommentCid: `QmNotAnAlias${signedFor}`,
                communityNameFromInstance: instanceName
            });
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_IPFS_COMMUNITY_NAME_MISMATCH });
        }
    });

    it(`verifyCommentIpfs rejects a record whose communityName was attached after signing (issue #249)`, async () => {
        // The pre-fix behavior this replaces: patching communityName onto an already-signed record
        // used to verify, letting anyone re-label a comment as belonging to a different community.
        const comment = clone(validCommentFixture) as CommentIpfsType;
        (comment as Record<string, unknown>).communityName = "example.eth";

        const verification = await verifyCommentIpfs({
            comment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmUnsignedCommunityNameTest",
            communityNameFromInstance: "example.eth"
        });
        expect(verification).to.deep.equal({
            valid: false,
            reason: messages.ERR_COMMENT_IPFS_RECORD_INCLUDES_SIGNABLE_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES
        });
    });

    it(`verifyCommentIpfs passes when communityPublicKeyFromInstance differs from record`, async () => {
        const comment = clone(validCommentFixture) as CommentIpfsType;

        const verification = await verifyCommentIpfs({
            comment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmPublicKeyMismatchTest",
            communityPublicKeyFromInstance: signers[6].address
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`verifyCommentIpfs passes when communityNameFromInstance is set but record has no communityName`, async () => {
        const comment = clone(validCommentFixture) as CommentIpfsType;
        // validCommentFixture has a communityPublicKey and no communityName

        const verification = await verifyCommentIpfs({
            comment,
            clientsManager: pkc._clientsManager,
            resolveAuthorNames: false,
            calculatedCommentCid: "QmNoNameInRecordTest",
            communityNameFromInstance: "some-domain.eth"
        });
        expect(verification).to.deep.equal({ valid: true });
    });
});

// Clients of RPC will trust the response of RPC and won't validate
describeSkipIfRpc(`Comment with author.name as domain`, async () => {
    it(`verifyCommentPubsubMessage returns valid when author.name resolves to a different author (domain mismatch is not a signature failure)`, async () => {
        const tempPKC = await mockRemotePKC({
            mockResolve: false,
            pkcOptions: {
                nameResolvers: [
                    createMockNameResolver({
                        records: new Map([["testDomain.eth", signers[6].address]])
                    })
                ]
            }
        });
        const commentToSign = createCommentToSign({
            communityAddress: signers[0].address,
            author: { name: "testDomain.eth" },
            signer: signers[1],
            content: "domain identity claim"
        });
        const signedPublication = {
            ...omit(commentToSign, ["signer", "communityAddress"]),
            signature: await signComment({ comment: commentToSign, pkc: tempPKC, log: testLog })
        } satisfies CommentPubsubMessagePublication;

        const verification = await verifyCommentPubsubMessage({
            comment: signedPublication,
            resolveAuthorNames: tempPKC.resolveAuthorNames,
            clientsManager: tempPKC._clientsManager
        });
        expect(verification).to.deep.equal({ valid: true });
        expect(signedPublication.author?.name).to.equal("testDomain.eth");
        await tempPKC.destroy();
    });
    it(`verifyCommentIpfs returns valid when author domain resolves to different address (nameResolved handles display)`, async () => {
        const comment = clone(validCommentAuthorNameDomainFixture) as CommentIpfsType;
        const tempPKC = await mockRemotePKC({
            mockResolve: false,
            pkcOptions: {
                nameResolvers: [
                    createMockNameResolver({
                        records: new Map([["plebbit.bso", signers[7].address]])
                    })
                ]
            }
        });

        const verification = await verifyCommentIpfs({
            comment,
            resolveAuthorNames: tempPKC.resolveAuthorNames,
            clientsManager: tempPKC._clientsManager,
            calculatedCommentCid: "QmTest"
        });

        expect(verification).to.deep.equal({ valid: true });

        expect(comment.author?.name).to.equal("plebbit.bso"); // the signed name stays whatever it resolves to
        await tempPKC.destroy();
    });
});

// Clients of RPC will trust the response of RPC and won't validate
describeSkipIfRpc(`commentupdate`, async () => {
    let pkc: PKCType;
    let community: RemoteCommunity;
    beforeAll(async () => {
        pkc = await mockRemotePKC();
        community = await pkc.getCommunity({ address: signers[0].address });
    });

    afterAll(async () => {
        await pkc.destroy();
    });

    it(`Can validate live CommentUpdate`, async () => {
        const comment = await pkc.getComment({ cid: community.lastPostCid! });
        await comment.update();
        await resolveWhenConditionIsTrue({ toUpdate: comment, predicate: async () => typeof comment.updatedAt === "number" });
        await comment.stop();
        // If a comment emits "update" that means the commentUpdate have been verified correctly

        const commentUpdateRecord = comment.raw.commentUpdate as CommentUpdateType;
        const commentForVerify: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            signature: comment.signature,
            postCid: comment.postCid,
            depth: comment.depth,
            cid: comment.cid!
        };
        expect(
            await verifyCommentUpdate({
                update: commentUpdateRecord,
                resolveAuthorNames: true,
                clientsManager: comment._clientsManager,
                community: community,
                comment: commentForVerify,
                validatePages: true,
                validateUpdateSignature: true,
                log: testLog
            })
        ).to.deep.equal({ valid: true });
    });

    it(`Fixture CommentUpdate can be signed by community and validated correctly`, async () => {
        const update = clone(validCommentUpdateFixture) as CommentUpdateType;
        const commentForVerify: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            cid: update.cid,
            postCid: undefined as unknown as string, // Post has no postCid
            depth: validCommentFixture.depth,
            signature: validCommentFixture.signature
        };
        update.signature = await signCommentUpdate({ update, signer: signers[0], log: testLog }); // Same signer as the community that signed the CommentUpdate
        const verification = await verifyCommentUpdate({
            update,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: community._clientsManager,
            community: community,
            comment: commentForVerify,
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`CommentUpdate fixture can be verified`, async () => {
        const update = clone(validCommentUpdateFixture) as CommentUpdateType;
        const commentForVerify: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            cid: update.cid,
            postCid: undefined as unknown as string,
            depth: validCommentFixture.depth,
            signature: validCommentFixture.signature
        };
        const verification = await verifyCommentUpdate({
            update,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: community._clientsManager,
            community: community,
            comment: commentForVerify,
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: true });
    });

    it(`verifyCommentUpdate invalidate commentUpdate if it was signed by other than community key`, async () => {
        const update = clone(validCommentUpdateFixture) as CommentUpdateType;
        const commentForVerify: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            cid: update.cid,
            postCid: undefined as unknown as string,
            depth: validCommentFixture.depth,
            signature: validCommentFixture.signature
        };
        update.signature = await signCommentUpdate({ update, signer: signers[6], log: testLog }); // A different signer than community
        const verification = await verifyCommentUpdate({
            update,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: community._clientsManager,
            community: community,
            comment: commentForVerify,
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_UPDATE_IS_NOT_SIGNED_BY_COMMUNITY });
    });

    it(`A commentUpdate with an edit signed by other than original author will be rejected`, async () => {
        const update = clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType & {
            edit: { author?: { name?: string }; signature?: unknown; signer?: unknown };
        };
        const commentForVerify: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            cid: update.cid,
            postCid: undefined as unknown as string,
            depth: validCommentWithAuthorEditFixture.depth,
            signature: validCommentWithAuthorEditFixture.signature
        };
        expect(
            await verifyCommentUpdate({
                update: update as CommentUpdateType,
                resolveAuthorNames: pkc.resolveAuthorNames,
                clientsManager: community._clientsManager,
                community: community,
                comment: commentForVerify,
                validatePages: false,
                validateUpdateSignature: true,
                log: testLog
            })
        ).to.deep.equal({ valid: true });
        update.edit.author = { name: "attacker.eth" };
        update.edit.signature = await signCommentEdit({
            edit: {
                ...update.edit,
                signer: signers[7],
                communityAddress: update.edit.communityPublicKey
            } as Parameters<typeof signCommentEdit>[0]["edit"],
            pkc: pkc,
            log: testLog
        });
        const verification = await verifyCommentUpdate({
            update: update as CommentUpdateType,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: community._clientsManager,
            community: community,
            comment: commentForVerify,
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID });
    });

    it(`commentUpdate.edit is invalidated if any prop is changed and not signed by original author`, async () => {
        const update = clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType & { edit: { content: string } };
        const commentForVerify: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            cid: update.cid,
            postCid: undefined as unknown as string,
            depth: validCommentWithAuthorEditFixture.depth,
            signature: validCommentWithAuthorEditFixture.signature
        };
        expect(
            await verifyCommentUpdate({
                update: update as CommentUpdateType,
                resolveAuthorNames: pkc.resolveAuthorNames,
                clientsManager: community._clientsManager,
                community: community,
                comment: commentForVerify,
                validatePages: true,
                validateUpdateSignature: true,
                log: testLog
            })
        ).to.deep.equal({ valid: true });
        update.edit.content += "12345"; // Invalidate signature
        update.signature = await signCommentUpdate({ update: update as CommentUpdateType, signer: signers[6], log: testLog }); // A different signer than community and author

        const verification = await verifyCommentUpdate({
            update: update as CommentUpdateType,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: community._clientsManager,
            community: community,
            comment: commentForVerify,
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_UPDATE_EDIT_SIGNATURE_IS_INVALID });
    });

    it(`A commentUpdate carrying the author's genuine edit of a different comment is rejected`, async () => {
        // The community moves the author's untouched, validly signed edit of comment A into the CommentUpdate of
        // comment B, another comment by the same author, and signs that update with its own key
        const update = clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType;
        const otherCommentCid = validCommentUpdateFixture.cid;
        expect(update.edit!.commentCid).to.not.equal(otherCommentCid);
        update.cid = otherCommentCid;
        update.signature = await signCommentUpdate({ update, signer: signers[0], log: testLog });
        const otherCommentByAuthor: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            cid: otherCommentCid,
            postCid: undefined as unknown as string,
            depth: 0,
            signature: validCommentWithAuthorEditFixture.signature // same author key as the edit
        };
        const verification = await verifyCommentUpdate({
            update,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: community._clientsManager,
            community: community,
            comment: otherCommentByAuthor,
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_UPDATE_EDIT_IS_FOR_A_DIFFERENT_COMMENT });
    });

    // signedPropertyNames is not itself signed, so dropping a name from it only breaks the signature if that field was present
    const addUnsignedDeletedToEdit = (update: CommentUpdateType) => {
        const edit = update.edit as NonNullable<CommentUpdateType["edit"]> & { deleted?: boolean };
        expect(edit.deleted).to.be.undefined;
        edit.signature = {
            ...edit.signature,
            signedPropertyNames: edit.signature.signedPropertyNames.filter((name) => name !== "deleted")
        };
        edit.deleted = true;
    };

    const authorEditCommentForVerify: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
        cid: validCommentUpdateWithAuthorEditFixture.cid,
        postCid: undefined as unknown as string,
        depth: validCommentWithAuthorEditFixture.depth,
        signature: validCommentWithAuthorEditFixture.signature
    };

    it(`A commentUpdate.edit carrying a field that is not in edit.signature.signedPropertyNames is rejected`, async () => {
        // The community adds deleted: true to the author's genuine edit and drops "deleted" from its signedPropertyNames,
        // so the author's signature still verifies over the fields the author did sign
        const update = clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType;
        addUnsignedDeletedToEdit(update);
        update.signature = await signCommentUpdate({ update, signer: signers[0], log: testLog });
        const verification = await verifyCommentUpdate({
            update,
            resolveAuthorNames: pkc.resolveAuthorNames,
            clientsManager: community._clientsManager,
            community: community,
            comment: authorEditCommentForVerify,
            validatePages: true,
            validateUpdateSignature: true,
            log: testLog
        });
        expect(verification).to.deep.equal({
            valid: false,
            reason: messages.ERR_COMMENT_UPDATE_EDIT_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES
        });
    });

    // An edit in the format from before the community rename, genuinely signed by the comment's author, is refused like
    // the comment itself would be (issue #669): the same reserved fields a community refuses on an incoming edit
    for (const [label, preRenameFields] of [
        ["subplebbitAddress", { subplebbitAddress: signers[0].address }],
        ["author.address", { author: { address: "12D3KooWJJcSwMHrFvsFL7YCNDLD93kBczEfkHpPNdxcjZwR2X2Y" } }]
    ] as const)
        it(`A commentUpdate.edit signed by the author that carries ${label} is rejected`, async () => {
            const authorSigner = await pkc.createSigner();
            const update = clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType;
            const { signature: _signature, ...editWithoutSignature } = update.edit!;
            const edit = { ...editWithoutSignature, ...preRenameFields };
            update.edit = {
                ...edit,
                signature: await _signJson(Object.keys(edit), edit, authorSigner, testLog)
            } as CommentUpdateType["edit"];
            update.signature = await signCommentUpdate({ update, signer: signers[0], log: testLog });
            const verification = await verifyCommentUpdate({
                update,
                resolveAuthorNames: pkc.resolveAuthorNames,
                clientsManager: community._clientsManager,
                community: community,
                comment: {
                    ...authorEditCommentForVerify,
                    signature: { ...authorEditCommentForVerify.signature, publicKey: authorSigner.publicKey }
                },
                validatePages: true,
                validateUpdateSignature: true,
                log: testLog
            });
            expect(verification).to.deep.equal({ valid: false, reason: messages.ERR_COMMENT_UPDATE_EDIT_INCLUDES_RESERVED_FIELD });
        });

    // BSIP-7: the edit embedded in a comment update must carry communityPublicKey, but its value is not compared with the
    // comment's: after a key migration a named community's comments stay signed under the old key while later edits
    // carry the new one (issue #689)
    describe(`commentUpdate.edit.communityPublicKey (issue #689)`, () => {
        const updateWithEditResignedByAuthor = async (
            changeEdit: (edit: Record<string, unknown>) => void
        ): Promise<{
            update: CommentUpdateType;
            comment: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid">;
        }> => {
            const authorSigner = await pkc.createSigner();
            const update = clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType;
            const { signature: _signature, ...editWithoutSignature } = update.edit!;
            const edit: Record<string, unknown> = { ...editWithoutSignature };
            changeEdit(edit);
            // The author signs every field the edit carries, so only the new check can fail
            update.edit = {
                ...edit,
                signature: await _signJson(Object.keys(edit), edit, authorSigner, testLog)
            } as unknown as CommentUpdateType["edit"];
            update.signature = await signCommentUpdate({ update, signer: signers[0], log: testLog });
            return {
                update,
                comment: {
                    ...authorEditCommentForVerify,
                    signature: { ...authorEditCommentForVerify.signature, publicKey: authorSigner.publicKey }
                }
            };
        };

        const verify = ({
            update,
            comment
        }: {
            update: CommentUpdateType;
            comment: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid">;
        }) =>
            verifyCommentUpdate({
                update,
                resolveAuthorNames: pkc.resolveAuthorNames,
                clientsManager: community._clientsManager,
                community: community,
                comment,
                validatePages: true,
                validateUpdateSignature: true,
                log: testLog
            });

        it(`An edit signed by the author without communityPublicKey is rejected`, async () => {
            const signed = await updateWithEditResignedByAuthor((edit) => {
                delete edit.communityPublicKey;
            });
            expect(signed.update.edit).to.not.have.property("communityPublicKey");
            expect(await verify(signed)).to.deep.equal({
                valid: false,
                reason: messages.ERR_COMMENT_UPDATE_EDIT_MISSING_COMMUNITY_PUBLIC_KEY
            });
        });

        it(`The same edit signed with communityPublicKey is valid`, async () => {
            const signed = await updateWithEditResignedByAuthor(() => {});
            expect(signed.update.edit!.communityPublicKey).to.be.a("string");
            expect(await verify(signed)).to.deep.equal({ valid: true });
        });

        it(`An edit whose communityPublicKey differs from the comment's is valid (key migration)`, async () => {
            const signed = await updateWithEditResignedByAuthor((edit) => {
                edit.communityPublicKey = signers[6].address;
            });
            expect(signed.update.edit!.communityPublicKey).to.not.equal(validCommentWithAuthorEditFixture.communityPublicKey);
            expect(await verify(signed)).to.deep.equal({ valid: true });
        });

        it(`parseCommentUpdateSchemaWithPKCErrorIfItFails rejects an update whose edit lacks communityPublicKey`, async () => {
            const withKey = await updateWithEditResignedByAuthor(() => {});
            expect(() => parseCommentUpdateSchemaWithPKCErrorIfItFails(withKey.update)).to.not.throw();
            const withoutKey = await updateWithEditResignedByAuthor((edit) => {
                delete edit.communityPublicKey;
            });
            expect(() => parseCommentUpdateSchemaWithPKCErrorIfItFails(withoutKey.update))
                .to.throw()
                .with.property("code", "ERR_INVALID_COMMENT_UPDATE_SCHEMA");
        });
    });

    describe(`a cached verification does not skip the edit checks of a page's commentUpdate`, () => {
        // Pages verify their commentUpdates with validateUpdateSignature: false (the page cid already binds the content), so
        // the community can serve an honest update first and then a forged one that reuses the honest update's signature
        const otherCommentByAuthor: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid"> = {
            cid: validCommentUpdateFixture.cid,
            postCid: undefined as unknown as string,
            depth: 0,
            signature: validCommentWithAuthorEditFixture.signature // same author key as the fixture edit
        };

        const verifyWithoutUpdateSignature = (
            update: CommentUpdateType,
            comment: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid">
        ) =>
            verifyCommentUpdate({
                update,
                resolveAuthorNames: pkc.resolveAuthorNames,
                clientsManager: community._clientsManager,
                community: community,
                comment,
                validatePages: true,
                validateUpdateSignature: false,
                log: testLog
            });

        const expectForgedUpdateRejectedAfterHonestOne = async ({
            honest,
            forge,
            comment,
            reason
        }: {
            honest: CommentUpdateType;
            forge: (forged: CommentUpdateType) => void;
            comment: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "postCid" | "depth" | "cid">;
            reason: messages;
        }) => {
            honest.signature = await signCommentUpdate({ update: honest, signer: signers[0], log: testLog });
            expect(await verifyWithoutUpdateSignature(honest, comment)).to.deep.equal({ valid: true });
            const forged = clone(honest);
            forge(forged);
            expect(forged.signature.signature).to.equal(honest.signature.signature);
            expect(await verifyWithoutUpdateSignature(forged, comment)).to.deep.equal({ valid: false, reason });
        };

        it(`An edit whose content was changed after the author signed it`, async () => {
            await expectForgedUpdateRejectedAfterHonestOne({
                honest: clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType,
                forge: (forged) => {
                    forged.edit!.content += " (changed by the community)";
                },
                comment: authorEditCommentForVerify,
                reason: messages.ERR_COMMENT_UPDATE_EDIT_SIGNATURE_IS_INVALID
            });
        });

        it(`An edit that is not signed by the comment's author`, async () => {
            await expectForgedUpdateRejectedAfterHonestOne({
                honest: clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType,
                forge: (forged) => {
                    forged.edit!.signature = { ...forged.edit!.signature, publicKey: signers[7].publicKey };
                },
                comment: authorEditCommentForVerify,
                reason: messages.ERR_AUTHOR_EDIT_IS_NOT_SIGNED_BY_AUTHOR
            });
        });

        it(`The author's genuine edit of a different comment`, async () => {
            await expectForgedUpdateRejectedAfterHonestOne({
                honest: clone(validCommentUpdateFixture) as CommentUpdateType,
                forge: (forged) => {
                    forged.edit = clone(validCommentUpdateWithAuthorEditFixture.edit) as CommentUpdateType["edit"];
                    // the update signature is never checked on this path, so its signedPropertyNames can list the new field
                    forged.signature = { ...forged.signature, signedPropertyNames: [...forged.signature.signedPropertyNames, "edit"] };
                },
                comment: otherCommentByAuthor,
                reason: messages.ERR_COMMENT_UPDATE_EDIT_IS_FOR_A_DIFFERENT_COMMENT
            });
        });

        it(`An edit carrying a field that is not in edit.signature.signedPropertyNames`, async () => {
            await expectForgedUpdateRejectedAfterHonestOne({
                honest: clone(validCommentUpdateWithAuthorEditFixture) as CommentUpdateType,
                forge: addUnsignedDeletedToEdit,
                comment: authorEditCommentForVerify,
                reason: messages.ERR_COMMENT_UPDATE_EDIT_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES
            });
        });

        it(`An update whose cid is a different comment's cid`, async () => {
            await expectForgedUpdateRejectedAfterHonestOne({
                honest: clone(validCommentUpdateFixture) as CommentUpdateType,
                forge: (forged) => {
                    forged.cid = validCommentUpdateWithAuthorEditFixture.cid;
                },
                comment: otherCommentByAuthor,
                reason: messages.ERR_COMMENT_UPDATE_DIFFERENT_CID_THAN_COMMENT
            });
        });
    });
});
