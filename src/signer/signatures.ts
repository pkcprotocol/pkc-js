import {
    getPeerIdFromPublicKey,
    getPeerIdFromPublicKeyBuffer,
    getPKCAddressFromPrivateKey,
    getPKCAddressFromPublicKey,
    getPKCAddressFromPublicKeyBuffer
} from "./util.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import * as cborg from "cborg";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";
import { fromString as uint8ArrayFromString } from "uint8arrays/from-string";
import { ed25519 } from "@noble/curves/ed25519.js";

import { peerIdFromString } from "@libp2p/peer-id";
import { isStringDomain, removeNullUndefinedEmptyObjectsValuesRecursively, timestamp } from "../util.js";
import { getCommunityNameFromWire, getCommunityPublicKeyFromWire } from "../publications/publication-community.js";
import { PKCError } from "../pkc-error.js";
import { PKC } from "../pkc/pkc.js";

import type {
    ChallengeAnswerMessageSignature,
    ChallengeAnswerMessageType,
    ChallengeMessageSignature,
    ChallengeMessageType,
    ChallengeRequestMessageSignature,
    ChallengeRequestMessageType,
    ChallengeVerificationMessageSignature,
    ChallengeVerificationMessageType,
    DecryptedChallengeVerification,
    PublicationFromDecryptedChallengeRequest,
    PubsubMessage
} from "../pubsub-messages/types.js";
import { messages } from "../errors.js";
import assert from "assert";
import { BaseClientsManager } from "../clients/base-client-manager.js";
import type { CommunityIpfsType, CommunitySignature } from "../community/types.js";
import { sha256 } from "js-sha256";
import { intersection, isPlainObject, keys, omit, pick } from "remeda"; // tree-shaking supported!
import type { JsonSignature, PKCRecordToVerify, PubsubMsgToSign, PubsubSignature, SignerType } from "./types.js";
import type {
    CommentEditOptionsToSign,
    CommentEditPubsubMessagePublication,
    CommentEditSignature
} from "../publications/comment-edit/types.js";
import type { VoteOptionsToSign, VotePubsubMessagePublication, VoteSignature } from "../publications/vote/types.js";
import type {
    CommentIpfsType,
    CommentIpfsWithCidDefined,
    CommentIpfsWithCidPostCidDefined,
    CommentOptionsToSign,
    CommentPubsubMessagePublication,
    CommentPubsubMessagPublicationSignature,
    CommentUpdateForChallengeVerification,
    CommentUpdateForChallengeVerificationSignature,
    CommentUpdateSignature,
    CommentUpdateType
} from "../publications/comment/types.js";
import { CommentEditReservedFields, CommentEditSignedPropertyNames } from "../publications/comment-edit/schema.js";
import { VoteSignedPropertyNames } from "../publications/vote/schema.js";
import {
    CommentIpfsReservedFields,
    CommentSignedPropertyNames,
    CommentUpdateForChallengeVerificationSignedPropertyNames,
    CommentUpdateReservedFields,
    CommentUpdateSignedPropertyNames
} from "../publications/comment/schema.js";
import type { Crosspost } from "../publications/comment/schema.js";
import { crosspostChainDepthUpTo, MAX_CROSSPOST_DEPTH } from "../publications/comment/crosspost-depth.js";
import type { ModQueuePageIpfs, PageIpfs } from "../pages/types.js";
import { CommunityIpfsReservedFields, CommunitySignedPropertyNames } from "../community/schema.js";
import {
    ChallengeRequestMessageSignedPropertyNames,
    ChallengeMessageSignedPropertyNames,
    ChallengeAnswerMessageSignedPropertyNames,
    ChallengeVerificationMessageSignedPropertyNames
} from "../pubsub-messages/schema.js";
import type {
    CommentModerationOptionsToSign,
    CommentModerationPubsubMessagePublication,
    CommentModerationSignature
} from "../publications/comment-moderation/types.js";
import { CommentModerationSignedPropertyNames } from "../publications/comment-moderation/schema.js";
import type {
    CommunityEditPublicationOptionsToSign,
    CommunityEditPublicationSignature,
    CommunityEditPubsubMessagePublication
} from "../publications/community-edit/types.js";
import { CommunityEditPublicationSignedPropertyNames } from "../publications/community-edit/schema.js";
import type {
    CommunityQueryPublicationOptionsToSign,
    CommunityQueryPublicationSignature,
    CommunityQueryPubsubMessagePublication
} from "../publications/community-query/types.js";
import { CommunityQueryPublicationSignedPropertyNames } from "../publications/community-query/schema.js";
import { AuthorReservedFields } from "../schema/schema.js";
import {
    CommunityListEntryReservedFields,
    CommunityListReservedFields,
    CommunityListSignedPropertyNames,
    communityListHasNoDuplicateEntryPublicKeys
} from "../community-list/schema.js";
import type { CommunityListIpfsType } from "../community-list/types.js";
import { calculateIpfsCid as calculateIpfsHash } from "../ipfs-cid.js";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import { RemoteCommunity } from "../community/remote-community.js";
import { getAuthorNameFromWire } from "../publications/publication-author.js";
import { forbiddenKeysOf } from "../unknown-props.js";

export type ValidationResult = { valid: true } | { valid: false; reason: string };

const cborgEncodeOptions = {
    typeEncoders: {
        undefined: () => {
            throw Error("Object to be encoded through cborg should not have undefined"); // we're not disallowing undefined, this is merely to catch bugs
        }
    }
};

const isProbablyBuffer = (arg: any) => arg && typeof arg !== "string" && typeof arg !== "number";

export const signBufferEd25519 = async (bufferToSign: Uint8Array, privateKeyBase64: string) => {
    if (!isProbablyBuffer(bufferToSign)) throw Error(`signBufferEd25519 invalid bufferToSign '${bufferToSign}' not buffer`);
    if (!privateKeyBase64 || typeof privateKeyBase64 !== "string") throw Error(`signBufferEd25519 privateKeyBase64 not a string`);
    const privateKeyBuffer = uint8ArrayFromString(privateKeyBase64, "base64");
    if (privateKeyBuffer.length !== 32)
        throw Error(`verifyBufferEd25519 publicKeyBase64 ed25519 public key length not 32 bytes (${privateKeyBuffer.length} bytes)`);
    // do not use to sign strings, it doesn't encode properly in the browser
    const webCryptoSignature = await _signWithWebCryptoEd25519(bufferToSign, privateKeyBuffer, privateKeyBase64);
    if (webCryptoSignature) return webCryptoSignature;
    const signature = ed25519.sign(bufferToSign, privateKeyBuffer);
    return signature;
};

let webCryptoEd25519Supported: boolean | undefined;

// Signing keys imported into WebCrypto, by private key: a community signs every CommentUpdate with one key, and the
// import is the expensive part. Ed25519 signatures are deterministic, so WebCrypto and noble produce the same bytes;
// the native path (about 10x faster than noble in Node, issue #351) is taken when available and noble is the fallback
// for any environment or error. Bounded: the few signers a process holds.
type WebCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;
const webCryptoSigningKeys = new Map<string, Promise<WebCryptoKey | undefined>>();
const MAX_WEB_CRYPTO_SIGNING_KEYS = 64;

const _signWithWebCryptoEd25519 = async (
    bufferToSign: Uint8Array,
    privateKeyBuffer: Uint8Array,
    privateKeyBase64: string
): Promise<Uint8Array | undefined> => {
    if (!(await _isWebCryptoEd25519Supported())) return undefined;
    // the key as JWK: the only import format WebCrypto takes for a raw Ed25519 seed
    let keyPromise = webCryptoSigningKeys.get(privateKeyBase64);
    if (!keyPromise) {
        keyPromise = (async () => {
            try {
                const jwk = {
                    kty: "OKP",
                    crv: "Ed25519",
                    d: uint8ArrayToString(privateKeyBuffer, "base64url"),
                    x: uint8ArrayToString(ed25519.getPublicKey(privateKeyBuffer), "base64url")
                };
                return await globalThis.crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
            } catch {
                return undefined;
            }
        })();
        if (webCryptoSigningKeys.size >= MAX_WEB_CRYPTO_SIGNING_KEYS)
            webCryptoSigningKeys.delete(webCryptoSigningKeys.keys().next().value!);
        webCryptoSigningKeys.set(privateKeyBase64, keyPromise);
    }
    const cryptoKey = await keyPromise;
    if (!cryptoKey) return undefined;
    try {
        return new Uint8Array(await globalThis.crypto.subtle.sign("Ed25519", cryptoKey, bufferToSign));
    } catch {
        return undefined;
    }
};

const _isWebCryptoEd25519Supported = async (): Promise<boolean> => {
    if (webCryptoEd25519Supported === undefined) {
        try {
            const knownValidPublicKey = ed25519.getPublicKey(new Uint8Array(32).fill(1));
            await globalThis.crypto.subtle.importKey("raw", knownValidPublicKey, { name: "Ed25519" }, false, ["verify"]);
            webCryptoEd25519Supported = true;
        } catch {
            webCryptoEd25519Supported = false;
        }
    }
    return webCryptoEd25519Supported;
};

export const verifyBufferEd25519 = async (bufferToSign: Uint8Array, bufferSignature: Uint8Array, publicKeyBase64: string) => {
    if (!isProbablyBuffer(bufferToSign)) throw Error(`verifyBufferEd25519 invalid bufferSignature '${bufferToSign}' not buffer`);
    if (!isProbablyBuffer(bufferSignature)) throw Error(`verifyBufferEd25519 invalid bufferSignature '${bufferSignature}' not buffer`);
    if (!publicKeyBase64 || typeof publicKeyBase64 !== "string")
        throw Error(`verifyBufferEd25519 publicKeyBase64 '${publicKeyBase64}' not a string`);
    const publicKeyBuffer = uint8ArrayFromString(publicKeyBase64, "base64");
    if (publicKeyBuffer.length !== 32)
        throw Error(
            `verifyBufferEd25519 publicKeyBase64 '${publicKeyBase64}' ed25519 public key length not 32 bytes (${publicKeyBuffer.length} bytes)`
        );
    // Reject small-order public keys (the identity point 01 00..00 and the seven other low-order
    // points) — issue #596. Under ZIP-215, which noble applies by default, the forged signature
    // R=identity, S=0 verifies for ANY message when the public key is small-order, so a record
    // "signed" by one is accepted though no one holds its private key — a shared key-less identity
    // anyone can post, vote and edit as. This guard sits before the WebCrypto fast-accept path because WebCrypto may
    // accept such keys too. A key that does not decode to a curve point is left to the verifiers
    // below, which reject it, keeping prior reject-on-invalid behavior unchanged.
    // fromBytes(_, true) decodes with ZIP-215 rules, matching ed25519.verify below. Without it the
    // strict (canonical) decoder throws on a non-canonical encoding of a small-order point (e.g. the
    // identity point re-encoded as y = 1 + p), the catch would swallow that, and verify would then
    // accept the forgery under ZIP-215 — so the guard must decode exactly as verify does.
    try {
        if (ed25519.Point.fromBytes(publicKeyBuffer, true).isSmallOrder()) return false;
    } catch {}
    // WebCrypto (native, off-main-thread, ~13x faster than noble) is a fast-accept path only.
    // Noble's ZIP215 acceptance is a superset of WebCrypto's, so a WebCrypto reject (or any
    // WebCrypto error) must be re-checked by noble to keep verification behavior identical
    // across environments with and without WebCrypto Ed25519.
    if (await _isWebCryptoEd25519Supported()) {
        try {
            const cryptoKey = await globalThis.crypto.subtle.importKey("raw", publicKeyBuffer, { name: "Ed25519" }, false, ["verify"]);
            if (await globalThis.crypto.subtle.verify("Ed25519", cryptoKey, bufferSignature, bufferToSign)) return true;
        } catch {}
    }
    const isValid = ed25519.verify(bufferSignature, bufferToSign, publicKeyBuffer);
    return isValid;
};

async function _validateAuthorAddressBeforeSigning(author: CommentOptionsToSign["author"], signer: SignerType, pkc: PKC) {
    const authorName = getAuthorNameFromWire(author);
    if (!authorName) return;
    if (isStringDomain(authorName)) return;
    throw new PKCError("ERR_AUTHOR_ADDRESS_IS_NOT_A_DOMAIN_OR_B58", {
        authorAddress: authorName,
        signerAddress: signer.address,
        author
    });
}

export async function _signJson(
    signedPropertyNames: JsonSignature["signedPropertyNames"],
    cleanedPublication: Object, // should call cleanUpBeforePublish before calling _signJson
    signer: SignerType,
    log: Logger
): Promise<JsonSignature> {
    assert(signer.publicKey && typeof signer.type === "string" && signer.privateKey, "Signer props need to be defined befoe signing");

    // we assume here that publication already has been cleaned
    //@ts-expect-error
    const propsToSign = pick(cleanedPublication, signedPropertyNames);
    let publicationEncoded: ReturnType<(typeof cborg)["encode"]>;
    try {
        publicationEncoded = cborg.encode(propsToSign, cborgEncodeOptions);
    } catch (e) {
        (<any>e).objectToEncode = propsToSign;
        log.error("Failed to sign encode json with cborg", e);
        throw e;
    }
    const signatureData = uint8ArrayToString(await signBufferEd25519(publicationEncoded, signer.privateKey), "base64");
    return {
        signature: signatureData,
        publicKey: signer.publicKey,
        type: signer.type,
        signedPropertyNames: keys(propsToSign)
    };
}

export async function _signPubsubMsg({
    signedPropertyNames,
    msg, // should call cleanUpBeforePublish before calling _signPubsubMsg
    signer,
    log
}: {
    signedPropertyNames: PubsubSignature["signedPropertyNames"];
    msg: PubsubMsgToSign;
    signer: SignerType;
    log: Logger;
}): Promise<PubsubSignature> {
    assert(signer.publicKey && typeof signer.type === "string" && signer.privateKey, "Signer props need to be defined befoe signing");

    // we assume here that pubsub msg already has been cleaned
    //@ts-expect-error
    const propsToSign = pick(msg, signedPropertyNames);
    let publicationEncoded;
    try {
        publicationEncoded = cborg.encode(propsToSign, cborgEncodeOptions); // The comment instances get jsoned over the pubsub, so it makes sense that we would json them before signing, to make sure the data is the same before and after getting jsoned
    } catch (e) {
        log.error("Failed to encode pubsub message due to cborg error", e, propsToSign);
        throw e;
    }
    const signatureData = await signBufferEd25519(publicationEncoded, signer.privateKey);
    const publicKeyBuffer = uint8ArrayFromString(signer.publicKey, "base64");
    return {
        signature: signatureData,
        publicKey: publicKeyBuffer,
        type: signer.type,
        signedPropertyNames: keys(propsToSign)
    };
}

export function cleanUpBeforePublishing<T>(msg: T): T {
    // removing values that are undefined/null recursively
    //  removing values that are empty objects recursively, like community.roles.name: {} or community.posts: {}
    // We may add other steps in the future

    return removeNullUndefinedEmptyObjectsValuesRecursively(msg);
}

export async function signComment({
    comment,
    pkc,
    log
}: {
    comment: CommentOptionsToSign;
    pkc: PKC;
    log: Logger;
}): Promise<CommentPubsubMessagPublicationSignature> {
    await _validateAuthorAddressBeforeSigning(comment.author, comment.signer, pkc);
    return <CommentPubsubMessagPublicationSignature>(
        await _signJson(<JsonSignature["signedPropertyNames"]>CommentSignedPropertyNames, comment, comment.signer, log)
    );
}

export async function signCommentUpdate({
    update,
    signer,
    log
}: {
    update: Omit<CommentUpdateType, "signature">;
    signer: SignerType;
    log: Logger;
}): Promise<CommentUpdateSignature> {
    // Not sure, should we validate update.authorEdit here?
    // Challenge-supplied keys that CommentUpdateSchema does not know (db-handler seeds them into the update from
    // comments.challengeCommentUpdate) must be signed too, or verifyCommentUpdate rejects the community's own
    // record and its update cycle stalls (issue #572).
    return <CommentUpdateSignature>await _signJson(_withExtraKeysSigned(CommentUpdateSignedPropertyNames, update), update, signer, log);
}

// The base property names plus every other key present on the record (except `signature`), so verification, which
// reads the keys from signature.signedPropertyNames, covers them. Shared by both CommentUpdate signers so they
// cannot drift apart again.
function _withExtraKeysSigned(baseNames: readonly string[], record: Record<string, unknown>): JsonSignature["signedPropertyNames"] {
    const extraKeys = Object.keys(record).filter((k) => !baseNames.includes(k) && k !== "signature");
    return <JsonSignature["signedPropertyNames"]>[...baseNames, ...extraKeys];
}

export async function signCommentUpdateForChallengeVerification({
    update,
    signer,
    log
}: {
    update: Omit<DecryptedChallengeVerification["commentUpdate"], "signature"> & Record<string, unknown>;
    signer: SignerType;
    log: Logger;
}): Promise<CommentUpdateForChallengeVerificationSignature> {
    // Dynamic signedPropertyNames so challenge-supplied keys (e.g. `reason`, `countryCode`) land in
    // the signature alongside the base picked fields. Verification on the author side reads keys
    // from signature.signedPropertyNames, so extras are signed-and-verified.
    const signedPropertyNames = _withExtraKeysSigned(CommentUpdateForChallengeVerificationSignedPropertyNames, update);
    return <CommentUpdateForChallengeVerificationSignature>await _signJson(signedPropertyNames, update, signer, log);
}

export async function signVote({ vote, pkc, log }: { vote: VoteOptionsToSign; pkc: PKC; log: Logger }): Promise<VoteSignature> {
    await _validateAuthorAddressBeforeSigning(vote.author, vote.signer, pkc);
    return <VoteSignature>await _signJson(VoteSignedPropertyNames, vote, vote.signer, log);
}

export async function signCommunityEdit({
    communityEdit,
    pkc,
    log
}: {
    communityEdit: CommunityEditPublicationOptionsToSign;
    pkc: PKC;
    log: Logger;
}): Promise<CommunityEditPublicationSignature> {
    await _validateAuthorAddressBeforeSigning(communityEdit.author, communityEdit.signer, pkc);
    return <CommunityEditPublicationSignature>(
        await _signJson(CommunityEditPublicationSignedPropertyNames, communityEdit, communityEdit.signer, log)
    );
}

export async function signCommunityQuery({
    communityQuery,
    pkc,
    log
}: {
    communityQuery: CommunityQueryPublicationOptionsToSign;
    pkc: PKC;
    log: Logger;
}): Promise<CommunityQueryPublicationSignature> {
    await _validateAuthorAddressBeforeSigning(communityQuery.author, communityQuery.signer, pkc);
    return <CommunityQueryPublicationSignature>(
        await _signJson(CommunityQueryPublicationSignedPropertyNames, communityQuery, communityQuery.signer, log)
    );
}

export async function signCommentEdit({
    edit,
    pkc,
    log
}: {
    edit: CommentEditOptionsToSign;
    pkc: PKC;
    log: Logger;
}): Promise<CommentEditSignature> {
    await _validateAuthorAddressBeforeSigning(edit.author, edit.signer, pkc);
    return <CommentEditSignature>(
        await _signJson(<JsonSignature["signedPropertyNames"]>CommentEditSignedPropertyNames, edit, edit.signer, log)
    );
}

export async function signCommentModeration({
    commentMod,
    pkc,
    log
}: {
    commentMod: CommentModerationOptionsToSign;
    pkc: PKC;
    log: Logger;
}): Promise<CommentModerationSignature> {
    await _validateAuthorAddressBeforeSigning(commentMod.author, commentMod.signer, pkc);
    return <CommentModerationSignature>await _signJson(CommentModerationSignedPropertyNames, commentMod, commentMod.signer, log);
}

export async function signCommunity({
    community,
    signer,
    log
}: {
    community: Omit<CommunityIpfsType, "signature">;
    signer: SignerType;
    log: Logger;
}): Promise<CommunitySignature> {
    return <CommunitySignature>await _signJson(<JsonSignature["signedPropertyNames"]>CommunitySignedPropertyNames, community, signer, log);
}

export async function signCommunityList({
    communityList,
    signer,
    pkc,
    log
}: {
    communityList: Omit<CommunityListIpfsType, "signature">;
    signer: SignerType;
    pkc: PKC;
    log: Logger;
}): Promise<JsonSignature> {
    await _validateAuthorAddressBeforeSigning(communityList.author, signer, pkc);
    return await _signJson(<JsonSignature["signedPropertyNames"]>CommunityListSignedPropertyNames, communityList, signer, log);
}

export async function signChallengeRequest({
    request,
    signer,
    log
}: {
    request: Omit<ChallengeRequestMessageType, "signature">;
    signer: SignerType;
    log: Logger;
}): Promise<ChallengeRequestMessageSignature> {
    return <ChallengeRequestMessageSignature>await _signPubsubMsg({
        signedPropertyNames: <PubsubSignature["signedPropertyNames"]>ChallengeRequestMessageSignedPropertyNames,
        msg: request,
        signer,
        log
    });
}

export async function signChallengeMessage({
    challengeMessage,
    signer,
    log
}: {
    challengeMessage: Omit<ChallengeMessageType, "signature">;
    signer: SignerType;
    log: Logger;
}): Promise<ChallengeMessageSignature> {
    return <ChallengeMessageSignature>await _signPubsubMsg({
        signedPropertyNames: <PubsubSignature["signedPropertyNames"]>ChallengeMessageSignedPropertyNames,
        msg: challengeMessage,
        signer,
        log
    });
}

export async function signChallengeAnswer({
    challengeAnswer,
    signer,
    log
}: {
    challengeAnswer: Omit<ChallengeAnswerMessageType, "signature">;
    signer: SignerType;
    log: Logger;
}): Promise<ChallengeAnswerMessageSignature> {
    return <ChallengeAnswerMessageSignature>await _signPubsubMsg({
        signedPropertyNames: <PubsubSignature["signedPropertyNames"]>ChallengeAnswerMessageSignedPropertyNames,
        msg: challengeAnswer,
        signer,
        log
    });
}

export async function signChallengeVerification({
    challengeVerification,
    signer,
    log
}: {
    challengeVerification: Omit<ChallengeVerificationMessageType, "signature">;
    signer: SignerType;
    log: Logger;
}): Promise<ChallengeVerificationMessageSignature> {
    return <ChallengeVerificationMessageSignature>await _signPubsubMsg({
        signedPropertyNames: <PubsubSignature["signedPropertyNames"]>ChallengeVerificationMessageSignedPropertyNames,
        msg: challengeVerification,
        signer,
        log
    });
}

// Verify functions

const SIGNATURE_TYPE_ED25519 = "ed25519";

// DO NOT MODIFY THIS FUNCTION, OTHERWISE YOU RISK BREAKING BACKWARD COMPATIBILITY
const _verifyJsonSignature = async (publicationToBeVerified: PKCRecordToVerify): Promise<boolean> => {
    // The only scheme there is. Checked, not assumed: bytes verified as Ed25519 under any `type` would make the field
    // meaningless, and a second scheme could then never be told apart by it (BSIP-2, issue #614). This does not change
    // what is signed or how, so it does not touch backward compatibility of existing signatures.
    if (publicationToBeVerified.signature.type !== SIGNATURE_TYPE_ED25519) return false;
    const propsToSign = {};
    for (const propertyName of publicationToBeVerified.signature.signedPropertyNames) {
        //@ts-expect-error
        if (publicationToBeVerified[propertyName] !== undefined && publicationToBeVerified[propertyName] !== null) {
            //@ts-expect-error
            propsToSign[propertyName] = publicationToBeVerified[propertyName];
        }
    }

    try {
        return await verifyBufferEd25519(
            cborg.encode(propsToSign, cborgEncodeOptions),
            uint8ArrayFromString(publicationToBeVerified.signature.signature, "base64"),
            publicationToBeVerified.signature.publicKey
        );
    } catch (e) {
        return false;
    }
};
// DO NOT MODIFY THIS FUNCTION, OTHERWISE YOU RISK BREAKING BACKWARD COMPATIBILITY
const _verifyPubsubSignature = async (msg: PubsubMessage): Promise<boolean> => {
    if (msg.signature.type !== SIGNATURE_TYPE_ED25519) return false; // see _verifyJsonSignature
    const propsToSign = {};
    for (const propertyName of msg.signature.signedPropertyNames) {
        //@ts-expect-error
        if (msg[propertyName] !== undefined && msg[propertyName] !== null) propsToSign[propertyName] = msg[propertyName];
    }

    try {
        const publicKeyBase64 = uint8ArrayToString(msg.signature.publicKey, "base64");
        return await verifyBufferEd25519(cborg.encode(propsToSign, cborgEncodeOptions), msg.signature.signature, publicKeyBase64);
    } catch (e) {
        return false;
    }
};

const _verifyPublicationSignatureAndAuthor = async ({
    publicationJson
}: {
    publicationJson: PublicationFromDecryptedChallengeRequest;
}): Promise<ValidationResult> => {
    // Unknown props are copied onto the instance and the author object is merged into the runtime author of every
    // reader, for every publication type
    if (forbiddenKeysOf(publicationJson).length > 0) return { valid: false, reason: messages.ERR_PUBLICATION_INCLUDES_FORBIDDEN_KEY };
    if (forbiddenKeysOf((<{ author?: unknown }>publicationJson).author).length > 0)
        return { valid: false, reason: messages.ERR_PUBLICATION_AUTHOR_INCLUDES_FORBIDDEN_KEY };

    const signatureValidity = await _verifyJsonSignature(publicationJson);
    if (!signatureValidity) return { valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID };

    return { valid: true };
};

export async function verifyVote({
    vote,
    resolveAuthorNames,
    clientsManager
}: {
    vote: VotePubsubMessagePublication;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(vote))
        return { valid: false, reason: messages.ERR_VOTE_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const res = await _verifyPublicationSignatureAndAuthor({ publicationJson: vote });
    if (!res.valid) return res;
    return { valid: true };
}

export async function verifyCommunityEdit({
    communityEdit,
    resolveAuthorNames,
    clientsManager
}: {
    communityEdit: CommunityEditPubsubMessagePublication;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(communityEdit))
        return { valid: false, reason: messages.ERR_COMMUNITY_EDIT_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const res = await _verifyPublicationSignatureAndAuthor({ publicationJson: communityEdit });
    if (!res.valid) return res;
    return { valid: true };
}

export async function verifyCommunityQuery({
    communityQuery,
    resolveAuthorNames,
    clientsManager
}: {
    communityQuery: CommunityQueryPubsubMessagePublication;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(communityQuery))
        return { valid: false, reason: messages.ERR_COMMUNITY_QUERY_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const res = await _verifyPublicationSignatureAndAuthor({ publicationJson: communityQuery });
    if (!res.valid) return res;
    return { valid: true };
}

export async function verifyCommentEdit({
    edit,
    resolveAuthorNames,
    clientsManager
}: {
    edit: CommentEditPubsubMessagePublication;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(edit))
        return { valid: false, reason: messages.ERR_COMMENT_EDIT_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const res = await _verifyPublicationSignatureAndAuthor({ publicationJson: edit });
    if (!res.valid) return res;
    return { valid: true };
}

export async function verifyCommentModeration({
    moderation,
    resolveAuthorNames,
    clientsManager
}: {
    moderation: CommentModerationPubsubMessagePublication;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(moderation))
        return { valid: false, reason: messages.ERR_COMMENT_MODERATION_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const res = await _verifyPublicationSignatureAndAuthor({ publicationJson: moderation });
    if (!res.valid) return res;
    return { valid: true };
}

// Tier 1 verification of an embedded crosspost: local only, no network. It proves who wrote the
// embedded content and that they *claim* it was posted to the community named in the embedded
// record. It proves nothing about the fields the hosting community added and the author never
// signed (depth, thumbnailUrl*, previousCid, pseudonymityMode), nor about that community having
// accepted the comment at all — establishing either requires loading the CommentUpdate for
// crosspost.cid from that community, which clients do on demand. See docs/protocol/crossposts.md.
//
// Recursive: a crosspost of a crosspost verifies at every level, and the chain is capped at
// MAX_CROSSPOST_DEPTH by the caller. The cap rejects an over-deep chain outright rather than
// verifying only its first levels: truncating would leave an unverified subtree in what gets stored
// and rendered, which is the hole issue #249 closed. See docs/protocol/crossposts.md.
async function _verifyCrosspost({
    crosspost,
    resolveAuthorNames,
    clientsManager,
    abortSignal
}: {
    crosspost: Crosspost;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    abortSignal?: AbortSignal;
}): Promise<ValidationResult> {
    // 1. the cid must be the hash of exactly these bytes. Because the CID covers the whole record,
    // this is what lets a CommentUpdate signed by the referenced community later attest to the
    // unsigned extras too.
    const calculatedCid = await calculateIpfsHash(deterministicStringify(crosspost.comment)!);
    if (calculatedCid !== crosspost.cid) return { valid: false, reason: messages.ERR_CROSSPOST_CID_DOES_NOT_MATCH_EMBEDDED_COMMENT };

    // 2. no reserved/runtime fields on the embedded record
    if (_isThereReservedFieldInRecord(crosspost.comment, CommentIpfsReservedFields))
        return { valid: false, reason: messages.ERR_CROSSPOST_COMMENT_INCLUDES_RESERVED_FIELD };
    if (crosspost.comment.author && intersection(Object.keys(crosspost.comment.author), AuthorReservedFields).length > 0)
        return { valid: false, reason: messages.ERR_CROSSPOST_COMMENT_AUTHOR_INCLUDES_RESERVED_FIELD };
    // Every level of a chain descends through here, so this covers each embedded record and author
    if (forbiddenKeysOf(crosspost.comment).length > 0)
        return { valid: false, reason: messages.ERR_CROSSPOST_COMMENT_INCLUDES_FORBIDDEN_KEY };
    if (forbiddenKeysOf(crosspost.comment.author).length > 0)
        return { valid: false, reason: messages.ERR_CROSSPOST_COMMENT_AUTHOR_INCLUDES_FORBIDDEN_KEY };

    // 3. every signable field the embedded record carries must be signed. Must run before the pick
    // in check 4, which would drop an unsigned field from what gets verified while it remains in
    // what gets stored and rendered — concretely, a `crosspost` attached after signing would carry
    // an arbitrary subtree past checks 1-2 and past the recursion entirely. Issue #249.
    if (_isThereUnsignedSignableFieldInRecord(crosspost.comment))
        return { valid: false, reason: messages.ERR_CROSSPOST_COMMENT_INCLUDES_SIGNABLE_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    // 4. the embedded record's own author signature. Deliberately NOT verifyCommentIpfs: that
    // compares the record's community against the instance's, and the embedded record belongs to a
    // different community by construction. Recursion into a nested crosspost happens here: check 3
    // guarantees a crosspost the record carries is signed, so the pick cannot hide it and every
    // chain level descends through here.
    const keysCasted = <(keyof CommentPubsubMessagePublication)[]>crosspost.comment.signature.signedPropertyNames;
    const validRes = await verifyCommentPubsubMessage({
        comment: pick(crosspost.comment, ["signature", ...keysCasted]) as CommentPubsubMessagePublication,
        resolveAuthorNames,
        clientsManager,
        abortSignal
    });
    if (!validRes.valid) return { valid: false, reason: messages.ERR_CROSSPOST_COMMENT_SIGNATURE_IS_INVALID };

    return { valid: true };
}

// signedPropertyNames lives inside `signature`, which is not part of the signed bytes, so the list
// is chosen by whoever signs the record, and verifyCommentIpfs/_verifyCrosspost pick the record
// down to it before delegating. Without this guard a signable field left out of the list is dropped
// from what gets verified while remaining in what gets stored and rendered. Restricted to
// CommentSignedPropertyNames rather than all fields: community-generated CommentIpfs fields (depth,
// thumbnailUrl*, previousCid, pseudonymityMode) are legitimately unsigned, and unknown extra props
// from future protocol versions have to keep surviving loads. Safe for old records, since _signJson
// signs every field present at signing time. Issue #249.
function _isThereUnsignedSignableFieldInRecord(record: CommentIpfsType | Crosspost["comment"]): boolean {
    const fields = record as Partial<Record<(typeof CommentSignedPropertyNames)[number], unknown>>;
    for (const name of CommentSignedPropertyNames)
        if (fields[name] !== undefined && !record.signature.signedPropertyNames.includes(name)) return true;
    return false;
}

export async function verifyCommentPubsubMessage({
    comment,
    resolveAuthorNames,
    clientsManager,
    abortSignal
}: {
    comment: CommentPubsubMessagePublication;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    abortSignal?: AbortSignal;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(comment))
        return { valid: false, reason: messages.ERR_COMMENT_PUBSUB_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };
    const validation = await _verifyPublicationSignatureAndAuthor({
        publicationJson: comment
    });
    if (!validation.valid) return validation;

    // Verified here rather than in verifyCommentIpfs so that the single call site covers both the
    // community's acceptance path (which validates a CommentPubsubMessage) and every client fetch
    // path (verifyCommentIpfs delegates here).
    if (comment.crosspost) {
        // Before _verifyCrosspost, which hashes the whole remaining subtree at every level. One
        // iterative walk here covers the entire chain, so an over-deep record is rejected without
        // paying for a single hash of it.
        if (crosspostChainDepthUpTo(comment) > MAX_CROSSPOST_DEPTH)
            return { valid: false, reason: messages.ERR_CROSSPOST_CHAIN_EXCEEDS_MAX_DEPTH };
        const crosspostValidation = await _verifyCrosspost({
            crosspost: comment.crosspost,
            resolveAuthorNames,
            clientsManager,
            abortSignal
        });
        if (!crosspostValidation.valid) return crosspostValidation;
    }

    return validation;
}

export async function verifyCommentIpfs(opts: {
    comment: CommentIpfsType;
    calculatedCommentCid: string;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    communityPublicKeyFromInstance?: string;
    communityNameFromInstance?: string;
    abortSignal?: AbortSignal;
}): ReturnType<typeof verifyCommentPubsubMessage> {
    const cacheKey = sha256(
        opts.comment.signature.signature +
            opts.comment.signature.publicKey +
            opts.calculatedCommentCid +
            (opts.communityPublicKeyFromInstance || "") +
            (opts.communityNameFromInstance || "")
    );
    if (opts.clientsManager._pkc._memCaches.commentVerificationCache.get(cacheKey)) return { valid: true };

    // Only check communityName mismatch — communityPublicKey mismatch is intentionally not an error (key rotation)
    const communityNameFromRecord = getCommunityNameFromWire(opts.comment as unknown as Record<string, unknown>);
    if (opts.communityNameFromInstance && communityNameFromRecord && communityNameFromRecord !== opts.communityNameFromInstance)
        return { valid: false, reason: messages.ERR_COMMENT_IPFS_COMMUNITY_NAME_MISMATCH };

    // Reject CommentIpfs records that contain reserved (runtime-only) fields
    if (_isThereReservedFieldInRecord(opts.comment, CommentIpfsReservedFields))
        return { valid: false, reason: messages.ERR_COMMENT_IPFS_RECORD_INCLUDES_RESERVED_FIELD };

    // Reject CommentIpfs records where author contains reserved fields (e.g. nameResolved)
    if (opts.comment.author && intersection(Object.keys(opts.comment.author), AuthorReservedFields).length > 0)
        return { valid: false, reason: messages.ERR_COMMENT_IPFS_AUTHOR_INCLUDES_RESERVED_FIELD };

    // The author object is merged into comment.author on every reader
    if (forbiddenKeysOf(opts.comment).length > 0) return { valid: false, reason: messages.ERR_COMMENT_IPFS_INCLUDES_FORBIDDEN_KEY };
    if (forbiddenKeysOf(opts.comment.author).length > 0)
        return { valid: false, reason: messages.ERR_COMMENT_IPFS_AUTHOR_INCLUDES_FORBIDDEN_KEY };

    // Must run on the raw record, before the pick below drops unsigned fields from what gets
    // verified. See _isThereUnsignedSignableFieldInRecord. Issue #249.
    if (_isThereUnsignedSignableFieldInRecord(opts.comment))
        return { valid: false, reason: messages.ERR_COMMENT_IPFS_RECORD_INCLUDES_SIGNABLE_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const keysCasted = <(keyof CommentPubsubMessagePublication)[]>opts.comment.signature.signedPropertyNames;

    const validRes = await verifyCommentPubsubMessage({
        // remeda v2 infers a partial from the spread (non-literal) key array; the runtime object
        // has exactly the signed fields + signature, so restore the concrete type.
        comment: pick(opts.comment, ["signature", ...keysCasted]) as CommentPubsubMessagePublication,
        resolveAuthorNames: opts.resolveAuthorNames,
        clientsManager: opts.clientsManager,
        abortSignal: opts.abortSignal
    });

    if (!validRes.valid) return validRes;

    opts.clientsManager._pkc._memCaches.commentVerificationCache.set(cacheKey, true);
    return validRes;
}

export async function verifyCommunityList({ communityList }: { communityList: CommunityListIpfsType }): Promise<ValidationResult> {
    if (intersection(Object.keys(communityList), CommunityListReservedFields).length > 0)
        return { valid: false, reason: messages.ERR_COMMUNITY_LIST_RECORD_INCLUDES_RESERVED_FIELD };

    if (communityList.author && intersection(Object.keys(communityList.author), AuthorReservedFields).length > 0)
        return { valid: false, reason: messages.ERR_COMMUNITY_LIST_AUTHOR_INCLUDES_RESERVED_FIELD };

    // The runtime list, its author and its entries are built by spreading these records, so a key named like a member of
    // an object (or starting with _) would become an own member of them: refused like it is on a comment
    if (forbiddenKeysOf(communityList).length > 0) return { valid: false, reason: messages.ERR_COMMUNITY_LIST_INCLUDES_FORBIDDEN_KEY };
    if (forbiddenKeysOf(communityList.author).length > 0)
        return { valid: false, reason: messages.ERR_COMMUNITY_LIST_AUTHOR_INCLUDES_FORBIDDEN_KEY };

    // author.address = name || publicKey, so a non-domain name would display another key's address as
    // the author. Comments are vetted by their community; a list has no such gate, so verification is it
    if (communityList.author?.name !== undefined && !isStringDomain(communityList.author.name))
        return { valid: false, reason: messages.ERR_AUTHOR_NAME_MUST_BE_A_DOMAIN };

    for (const entry of communityList.communities)
        if (intersection(Object.keys(entry), CommunityListEntryReservedFields).length > 0)
            return { valid: false, reason: messages.ERR_COMMUNITY_LIST_ENTRY_INCLUDES_RESERVED_FIELD };
        else if (forbiddenKeysOf(entry).length > 0)
            return { valid: false, reason: messages.ERR_COMMUNITY_LIST_ENTRY_INCLUDES_FORBIDDEN_KEY };

    if (!communityListHasNoDuplicateEntryPublicKeys(communityList))
        return { valid: false, reason: messages.ERR_COMMUNITY_LIST_HAS_DUPLICATE_COMMUNITY_PUBLIC_KEY };

    // Must run on the raw record, before verification walks signedPropertyNames only (issue #249). Every
    // field must be signed: unlike CommentIpfs, a list has no second producer allowed to add unsigned fields
    if (!_allFieldsOfRecordInSignedPropertyNames(communityList))
        return { valid: false, reason: messages.ERR_COMMUNITY_LIST_RECORD_INCLUDES_SIGNABLE_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const signatureValidity = await _verifyJsonSignature(communityList);
    if (!signatureValidity) return { valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID };

    return { valid: true };
}

function _allFieldsOfRecordInSignedPropertyNames(
    record:
        | PublicationFromDecryptedChallengeRequest
        | CommunityIpfsType
        | CommunityListIpfsType
        | PubsubMessage
        | CommentUpdateType
        | CommentUpdateForChallengeVerification
): boolean {
    const fieldsOfRecord = keys(omit(record, ["signature"]));
    for (const field of fieldsOfRecord) if (!record.signature.signedPropertyNames.includes(field)) return false;

    return true;
}
export async function verifyCommunity({
    community,
    communityIpnsHops,
    resolveAuthorNames,
    clientsManager,
    validatePages,
    cacheIfValid,
    abortSignal,
    log
}: {
    community: CommunityIpfsType;
    // The resolved IPNS delegation chain [anchor, ..., terminal], the same shape as
    // RemoteCommunity.ipnsHops, with a single element for a non-delegated community. The two ends play
    // different roles and a record cannot tell them apart on its own: the LAST hop is the key that
    // signs this record, while the FIRST is the identity readers address the community by and that its
    // content is labelled with. Passing only one name would make one of the two checks below compare
    // against the wrong key on a delegated community. See docs/protocol/delegated-ipns.md.
    communityIpnsHops: string[];
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    validatePages: boolean;
    cacheIfValid?: boolean;
    abortSignal?: AbortSignal;
    log: Logger;
}): Promise<ValidationResult> {
    // A caller bug rather than an invalid record, same as the unusable-page throw below.
    if (!Array.isArray(communityIpnsHops) || communityIpnsHops.length === 0)
        throw Error("verifyCommunity needs a non-empty communityIpnsHops to verify a community record against");
    // The record's signed anchor claim defines the identity (#257): it recovers the anchor even when
    // the record was reached by addressing the minter directly, where ipnsHops is [minter]. Records
    // without a claim (non-delegated) fall back to the chain's first hop.
    const communityIdentityIpnsName = community.anchor?.publicKey ?? communityIpnsHops[0];
    const terminalIpnsName = communityIpnsHops[communityIpnsHops.length - 1];
    if (!_allFieldsOfRecordInSignedPropertyNames(community))
        return { valid: false, reason: messages.ERR_COMMUNITY_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };
    if (_isThereReservedFieldInRecord(community, CommunityIpfsReservedFields))
        return { valid: false, reason: messages.ERR_COMMUNITY_RECORD_INCLUDES_RESERVED_FIELD };
    // A chain-loaded record must claim the chain's anchor (#257). The anchor-signed IPNS record
    // already binds the anchor to the minter cryptographically; a record reached through that binding
    // that claims a different anchor (or none at all) is either minted by a stale/misconfigured node
    // or attempting to serve one community's content under another community's identity.
    // A single-hop chain walked nothing that could contradict the claim, so this rule cannot judge it;
    // the claim is instead proven against the claimed anchor's own chain before verification, by
    // _proveAnchorClaimIfUnwalked in the community clients manager (#261) — which also upgrades the
    // hops passed here to the proven chain, so a claim that reaches this function unproven is one the
    // caller could not prove offline (a signature-only check, e.g. a test), not one that was trusted.
    if (communityIpnsHops.length > 1 && community.anchor?.publicKey !== communityIpnsHops[0])
        return { valid: false, reason: messages.ERR_COMMUNITY_RECORD_ANCHOR_CLAIM_DOES_NOT_MATCH_CHAIN_ANCHOR };
    const signatureValidity = await _verifyJsonSignature(community);
    if (!signatureValidity) return { valid: false, reason: messages.ERR_COMMUNITY_SIGNATURE_IS_INVALID };
    const cacheIfValidWithDefault = typeof cacheIfValid === "boolean" ? cacheIfValid : true;
    // Keyed by the whole chain: the same record verified under a different chain is a different claim.
    const cacheKey = sha256(community.signature.signature + validatePages + communityIpnsHops.join(","));
    if (cacheIfValidWithDefault && clientsManager._pkc._memCaches.communityVerificationCache.get(cacheKey)) return { valid: true };

    const communityAddress = community.name || communityIdentityIpnsName;
    const communityForPages: CommunityForVerifyingPages = {
        // The identity, not the record signer. A community labels its content with the key readers
        // address it by, which on a delegated community is the anchor and never the minter that signs
        // this record, so comparing page comments against the signer would reject every one of them.
        // The two are the same key on a non-delegated community.
        publicKey: communityIdentityIpnsName,
        name: community.name,
        signature: community.signature,
        anchor: community.anchor
    };

    if (community.posts?.pages && validatePages)
        for (const preloadedPageSortName of keys(community.posts.pages)) {
            const pageCid: string | undefined = community.posts.pageCids?.[preloadedPageSortName];
            const preloadedPage = community.posts.pages[preloadedPageSortName];
            if (!isPlainObject(preloadedPage)) throw Error("failed to find page ipfs of community to verify");
            const pageValidity = await verifyPage({
                pageCid,
                page: preloadedPage,
                pageSortName: preloadedPageSortName,
                resolveAuthorNames,
                clientsManager,
                community: communityForPages,
                parentComment: { cid: undefined, depth: -1, postCid: undefined },
                validatePages,
                validateUpdateSignature: false, // no need because we already verified community signature
                abortSignal,
                log: log
            });

            if (!pageValidity.valid) {
                log.error(
                    `verifyCommunity: Community (${communityAddress}) page (${preloadedPageSortName} - ${community.posts.pageCids?.[preloadedPageSortName]}) has an invalid signature due to reason (${pageValidity.reason})`
                );
                return { valid: false, reason: messages.ERR_COMMUNITY_POSTS_INVALID };
            }
        }

    // The LAST hop, which is the key the chain ends at and therefore the only one allowed to sign this
    // record. On a non-delegated community it is also the identity above.
    const communityPeerId = peerIdFromString(terminalIpnsName);
    const signaturePeerId = getPeerIdFromPublicKey(community.signature.publicKey);
    if (!communityPeerId.equals(signaturePeerId))
        return { valid: false, reason: messages.ERR_COMMUNITY_IPNS_NAME_DOES_NOT_MATCH_SIGNATURE_PUBLIC_KEY };

    // The record signer is anchored to the IPNS name by the check above; encryption.publicKey is
    // anchored to nothing on its own, it is merely a signed field. Publishers encrypt challenge
    // requests to it and the community signs its CHALLENGE/CHALLENGEVERIFICATION with the key that
    // decrypts them, so leaving the two unrelated would let a record delegate the challenge exchange
    // to a key the reader never validated against the address it typed. initSignerProps has always
    // derived both from community.signer, so this only makes an existing invariant explicit.
    if (!getPeerIdFromPublicKey(community.encryption.publicKey).equals(signaturePeerId))
        return { valid: false, reason: messages.ERR_COMMUNITY_ENCRYPTION_PUBLIC_KEY_DOES_NOT_MATCH_SIGNATURE_PUBLIC_KEY };
    clientsManager._pkc._memCaches.communityVerificationCache.set(cacheKey, true);
    return { valid: true };
}

export async function _validateSignatureOfPKCRecord(publication: PKCRecordToVerify): Promise<ValidationResult> {
    if (typeof publication.signature.publicKey !== "string") return { valid: false, reason: messages.ERR_SIGNATURE_HAS_NO_PUBLIC_KEY };
    const signatureValidity = await _verifyJsonSignature(publication);
    if (!signatureValidity) return { valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID };
    return { valid: true };
}

async function _validateSignatureOfPubsubMsg(publication: PubsubMessage): Promise<ValidationResult> {
    const signatureValidity = await _verifyPubsubSignature(publication);
    if (!signatureValidity) return { valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID };
    return { valid: true };
}

function _isThereReservedFieldInRecord(
    record: CommentUpdateType | CommunityIpfsType | CommentUpdateForChallengeVerification | CommentIpfsType,
    reservedFields: readonly string[]
) {
    return intersection(Object.keys(record), reservedFields).length > 0;
}

// The checks a client runs on the fields of commentUpdate.edit, apart from its signature and which comment it belongs
// to. A community runs them too on the edit it reads back from its DB before storing it (assertStoredAuthorEditIsVerbatim),
// so it never stores an edit that would make its own CommentUpdate invalid.
export function commentUpdateEditFieldsInvalidReason(
    edit: NonNullable<CommentUpdateType["edit"]> | CommentEditPubsubMessagePublication
): messages | undefined {
    // signedPropertyNames is not itself signed, so a community could drop "deleted" from it and add deleted: true
    if (!_allFieldsOfRecordInSignedPropertyNames(edit)) return messages.ERR_COMMENT_UPDATE_EDIT_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES;
    // The same reserved fields a community refuses on an incoming edit, so an edit in the format from before the
    // community rename (subplebbitAddress, author.address) is refused here too, however well it is signed (#669)
    if (
        intersection(Object.keys(edit), CommentEditReservedFields).length > 0 ||
        (edit.author && intersection(Object.keys(edit.author), AuthorReservedFields).length > 0)
    )
        return messages.ERR_COMMENT_UPDATE_EDIT_INCLUDES_RESERVED_FIELD;
    // BSIP-7: only its presence is checked (it is signed, by the check above). Its value is not compared with the
    // comment's: after a key migration a named community's comments stay signed under the old key, while edits
    // published afterwards carry the new one (#689)
    if (typeof edit.communityPublicKey !== "string" || edit.communityPublicKey.length === 0)
        return messages.ERR_COMMENT_UPDATE_EDIT_MISSING_COMMUNITY_PUBLIC_KEY;
    return undefined;
}

export async function verifyCommentUpdate({
    update,
    resolveAuthorNames,
    clientsManager,
    community,
    comment,
    validatePages,
    validateUpdateSignature,
    abortSignal,
    log
}: {
    update: CommentUpdateType | CommentUpdateForChallengeVerification | ModQueuePageIpfs["comments"][0]["commentUpdate"];
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    community: CommunityForVerifyingPages;
    comment: Pick<CommentIpfsWithCidPostCidDefined, "signature" | "cid" | "depth" | "postCid">;
    validatePages: boolean;
    validateUpdateSignature: boolean;
    abortSignal?: AbortSignal;
    log: Logger;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(update))
        return { valid: false, reason: messages.ERR_COMMENT_UPDATE_RECORD_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };
    if (_isThereReservedFieldInRecord(update, CommentUpdateReservedFields))
        return { valid: false, reason: messages.ERR_COMMENT_UPDATE_RECORD_INCLUDES_RESERVED_FIELD };
    if (forbiddenKeysOf(update).length > 0) return { valid: false, reason: messages.ERR_COMMENT_UPDATE_INCLUDES_FORBIDDEN_KEY };
    if (forbiddenKeysOf(update.author).length > 0)
        return { valid: false, reason: messages.ERR_COMMENT_UPDATE_AUTHOR_INCLUDES_FORBIDDEN_KEY };

    // Checked on its own: a page verifies its updates with validateUpdateSignature: false, and the type would
    // otherwise only be looked at together with the signature bytes
    if (update.signature.type !== SIGNATURE_TYPE_ED25519) return { valid: false, reason: messages.ERR_SIGNATURE_IS_INVALID };

    if (validateUpdateSignature) {
        const jsonValidation = await _validateSignatureOfPKCRecord(update);

        if (!jsonValidation.valid) return jsonValidation;
    }

    // The checks below run before the cache lookup: pages verify with validateUpdateSignature: false, so a cached
    // update.signature.signature says nothing about the cid or the edit the community attached this time
    if (update.cid !== comment.cid) return { valid: false, reason: messages.ERR_COMMENT_UPDATE_DIFFERENT_CID_THAN_COMMENT };
    const edit = "edit" in update ? update.edit : undefined;
    if (edit) {
        if (edit.signature.publicKey !== comment.signature.publicKey)
            return { valid: false, reason: messages.ERR_AUTHOR_EDIT_IS_NOT_SIGNED_BY_AUTHOR };
        // Otherwise a community could attach the author's genuine edit (or deletion) of one comment to another of their comments
        if (edit.commentCid !== update.cid) return { valid: false, reason: messages.ERR_COMMENT_UPDATE_EDIT_IS_FOR_A_DIFFERENT_COMMENT };
        const editFieldsInvalidReason = commentUpdateEditFieldsInvalidReason(edit);
        if (editFieldsInvalidReason) return { valid: false, reason: editFieldsInvalidReason };
    }

    const cacheKey = sha256(
        update.signature.signature +
            community.publicKey +
            community.name +
            JSON.stringify(comment) +
            JSON.stringify(edit ?? null) + // binds the cached edit signature verification to this exact edit
            validatePages +
            validateUpdateSignature
    );

    if (clientsManager._pkc._memCaches.commentUpdateVerificationCache.get(cacheKey)) return { valid: true };
    if (edit) {
        const editSignatureValidation = await _validateSignatureOfPKCRecord(edit);
        if (!editSignatureValidation.valid) return { valid: false, reason: messages.ERR_COMMENT_UPDATE_EDIT_SIGNATURE_IS_INVALID };
    }

    if ("replies" in update && update.replies && validatePages) {
        // Validate update.replies
        const replyPageKeys = keys(update.replies.pages);
        for (const replySortName of replyPageKeys) {
            const pageCid: string | undefined = update.replies.pageCids?.[replySortName];
            const page = update.replies.pages[replySortName];
            if (!page) throw Error("Failed to find page to verify within comment update");
            // A preloaded flat sort (settings.pages, #73) embeds the post's flattened descendant subtree, so its comments
            // are not all direct replies; verify those against the post only, the rule RepliesPages applies to fetched
            // flat pages. Flat sorts exist for posts only, so a reply's pages are always verified as its direct replies.
            const isDirectRepliesPage = page.comments.every((pageComment) => pageComment.comment.depth === comment.depth + 1);
            const parentComment = isDirectRepliesPage || comment.depth !== 0 ? comment : { postCid: comment.cid };
            const isFlatRepliesPage =
                comment.depth === 0 &&
                page.comments.some(
                    ({ comment: entry, commentUpdate }) =>
                        entry.depth !== 1 || (commentUpdate.signature.signedPropertyNames.includes("replies") && !commentUpdate.replies)
                );
            const validity = await verifyPage({
                pageCid,
                page,
                pageSortName: replySortName,
                resolveAuthorNames,
                clientsManager,
                community,
                parentComment,
                validatePages,
                // An entry of a flat page is signed with the `replies` a nested sort gave it, and the page leaves them out
                // (a page is one level), so its own signature cannot verify. The signature of `update`, which covers the
                // page byte for byte, is what vouches for it, the way a fetched page's cid does (issue #477).
                validateUpdateSignature: validateUpdateSignature && !isFlatRepliesPage,
                abortSignal,
                log: log
            });
            if (!validity.valid) return validity;
        }
    }

    if (community.signature && update.signature.publicKey !== community.signature.publicKey)
        return { valid: false, reason: messages.ERR_COMMENT_UPDATE_IS_NOT_SIGNED_BY_COMMUNITY };

    clientsManager._pkc._memCaches.commentUpdateVerificationCache.set(cacheKey, true);

    return { valid: true };
}

// -5 mins
function _minimumTimestamp() {
    return timestamp() - 5 * 60;
}

// +5mins
function _maximumTimestamp() {
    return timestamp() + 5 * 60;
}

async function _validateChallengeRequestId(msg: ChallengeRequestMessageType | ChallengeAnswerMessageType): Promise<ValidationResult> {
    const signaturePublicKeyPeerId = getPeerIdFromPublicKeyBuffer(msg.signature.publicKey);
    if (!signaturePublicKeyPeerId.equals(msg.challengeRequestId))
        return { valid: false, reason: messages.ERR_CHALLENGE_REQUEST_ID_NOT_DERIVED_FROM_SIGNATURE };
    else return { valid: true };
}

export async function verifyChallengeRequest({
    request,
    validateTimestampRange
}: {
    request: ChallengeRequestMessageType;
    validateTimestampRange: boolean;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(request))
        return { valid: false, reason: messages.ERR_CHALLENGE_REQUEST_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const idValid = await _validateChallengeRequestId(request);
    if (!idValid.valid) return idValid;

    if ((validateTimestampRange && _minimumTimestamp() > request.timestamp) || _maximumTimestamp() < request.timestamp)
        return { valid: false, reason: messages.ERR_PUBSUB_MSG_TIMESTAMP_IS_OUTDATED };

    return _validateSignatureOfPubsubMsg(request);
}

// communityChallengeSignerAddress is the address of the key running the community's challenge
// exchange, ie the entity the challenge must have come from. Callers derive it from
// community.encryption.publicKey, which verifyCommunity pins to signature.publicKey. It is an
// address (the same form as signature.publicKey resolves to), not a base64 public key.
//
// This used to take the pubsubTopic string and only worked because the topic is backfilled to that
// address; the check has always meant "signed by the community", never "equal to the topic".
// Decoupled in issue #229, where a read-only community has no topic at all — and it also fixes
// communities that set a custom pubsubTopic. Not named after pubsub: the same check runs on the
// in-process publish shortcut, which never touches a pubsub topic.
export async function verifyChallengeMessage({
    challenge,
    communityChallengeSignerAddress,
    validateTimestampRange
}: {
    challenge: ChallengeMessageType;
    communityChallengeSignerAddress: string;
    validateTimestampRange: boolean;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(challenge))
        return { valid: false, reason: messages.ERR_CHALLENGE_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const msgSignerAddress = await getPKCAddressFromPublicKeyBuffer(challenge.signature.publicKey);
    if (msgSignerAddress !== communityChallengeSignerAddress)
        return { valid: false, reason: messages.ERR_CHALLENGE_MSG_SIGNER_IS_NOT_COMMUNITY };
    if ((validateTimestampRange && _minimumTimestamp() > challenge.timestamp) || _maximumTimestamp() < challenge.timestamp)
        return { valid: false, reason: messages.ERR_PUBSUB_MSG_TIMESTAMP_IS_OUTDATED };

    return _validateSignatureOfPubsubMsg(challenge);
}

export async function verifyChallengeAnswer({
    answer,
    validateTimestampRange
}: {
    answer: ChallengeAnswerMessageType;
    validateTimestampRange: boolean;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(answer))
        return { valid: false, reason: messages.ERR_CHALLENGE_ANSWER_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const idValid = await _validateChallengeRequestId(answer);
    if (!idValid.valid) return idValid;

    if ((validateTimestampRange && _minimumTimestamp() > answer.timestamp) || _maximumTimestamp() < answer.timestamp)
        return { valid: false, reason: messages.ERR_PUBSUB_MSG_TIMESTAMP_IS_OUTDATED };

    return _validateSignatureOfPubsubMsg(answer);
}

// See verifyChallengeMessage: the challenge signer's address, not the pubsub topic (issue #229).
export async function verifyChallengeVerification({
    verification,
    communityChallengeSignerAddress,
    validateTimestampRange
}: {
    verification: ChallengeVerificationMessageType;
    communityChallengeSignerAddress: string;
    validateTimestampRange: boolean;
}): Promise<ValidationResult> {
    if (!_allFieldsOfRecordInSignedPropertyNames(verification))
        return { valid: false, reason: messages.ERR_CHALLENGE_VERIFICATION_INCLUDES_FIELD_NOT_IN_SIGNED_PROPERTY_NAMES };

    const msgSignerAddress = await getPKCAddressFromPublicKeyBuffer(verification.signature.publicKey);
    if (msgSignerAddress !== communityChallengeSignerAddress)
        return { valid: false, reason: messages.ERR_CHALLENGE_VERIFICATION_MSG_SIGNER_IS_NOT_COMMUNITY };
    if ((validateTimestampRange && _minimumTimestamp() > verification.timestamp) || _maximumTimestamp() < verification.timestamp)
        return { valid: false, reason: messages.ERR_PUBSUB_MSG_TIMESTAMP_IS_OUTDATED };

    return _validateSignatureOfPubsubMsg(verification);
}

type ParentCommentForVerifyingPages =
    | Pick<CommentIpfsWithCidPostCidDefined, "cid" | "depth" | "postCid"> // when we're verifying a nested page
    | Pick<CommentIpfsWithCidDefined, "postCid"> // when we're verifying a flat page
    | { cid: undefined; depth: -1; postCid: undefined }; // when we're verifying a community posts page

type CommunityForVerifyingPages = {
    publicKey?: string;
    name?: string;
    signature?: CommunityIpfsType["signature"];
    // The community record's signed anchor claim (#257). When present, page comments'
    // communityPublicKey is checked against it in addition to the name: the anchor is stable across
    // minter rotations, so the key-rotation tolerance that makes the name win for non-delegated
    // communities has no legitimate delegated counterpart.
    anchor?: CommunityIpfsType["anchor"];
};

export async function verifyPageComment({
    pageComment,
    community,
    parentComment,
    resolveAuthorNames,
    clientsManager,
    validatePages,
    validateUpdateSignature,
    abortSignal,
    log
}: {
    pageComment: (PageIpfs | ModQueuePageIpfs)["comments"][0];
    community: CommunityForVerifyingPages;
    parentComment: ParentCommentForVerifyingPages | undefined;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    validatePages: boolean;
    validateUpdateSignature: boolean;
    abortSignal?: AbortSignal;
    log: Logger;
}): Promise<ValidationResult> {
    // we need to account for multiple cases:
    // when we're verifying a page from a community.posts, that means there's no parent comment cid or any of its props
    // another sceneario is with a flat page, where we don't have the parent comment cid or prop, but we do have its postCid
    // another sceneario is when we're veriifying a nested page and we have the parent comment cid and all its props
    // another sceneario is when we're verifying a mod queue page that has comments with different depths with different parentCids and not necessarily a shared postCid

    if (pageComment.comment.depth === 0 && pageComment.comment.postCid)
        return { valid: false, reason: messages.ERR_PAGE_COMMENT_POST_HAS_POST_CID_DEFINED_WITH_DEPTH_0 };
    if (parentComment) {
        if ("cid" in parentComment && parentComment.cid !== pageComment.comment.parentCid)
            return { valid: false, reason: messages.ERR_PARENT_CID_OF_COMMENT_IN_PAGE_IS_NOT_CORRECT };

        if (pageComment.comment.depth > 0 && "cid" in parentComment && !parentComment?.cid)
            return { valid: false, reason: messages.ERR_PAGE_COMMENT_IS_A_REPLY_BUT_HAS_NO_PARENT_COMMENT_INSTANCE };

        if ("depth" in parentComment && typeof parentComment.depth === "number" && parentComment.depth + 1 !== pageComment.comment.depth)
            return { valid: false, reason: messages.ERR_PAGE_COMMENT_DEPTH_VALUE_IS_NOT_RELATIVE_TO_ITS_PARENT };

        if (pageComment.comment.postCid !== parentComment.postCid)
            return { valid: false, reason: messages.ERR_PAGE_COMMENT_POST_CID_IS_NOT_SAME_AS_POST_CID_OF_COMMENT_INSTANCE };
    }

    // Check that the comment belongs to the same community as the page
    const commentRecord = pageComment.comment;
    // A delegated community's anchor claim is checked unconditionally (#257): unlike a rotated key,
    // the anchor is the stable identity across minter rotations, so every comment in a delegated
    // community's pages must be labelled with it, name or no name.
    if (community.anchor?.publicKey) {
        const communityPublicKeyFromRecord = getCommunityPublicKeyFromWire(commentRecord);
        if (communityPublicKeyFromRecord && communityPublicKeyFromRecord !== community.anchor.publicKey)
            return { valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY };
    }
    if (community.name) {
        // Domain-based community: only check name mismatch (key rotation is allowed)
        const communityNameFromRecord = getCommunityNameFromWire(commentRecord);
        if (communityNameFromRecord && communityNameFromRecord !== community.name)
            return { valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY };
    } else if (community.publicKey) {
        // Key-only community: check publicKey mismatch
        const communityPublicKeyFromRecord = getCommunityPublicKeyFromWire(commentRecord);
        if (communityPublicKeyFromRecord && communityPublicKeyFromRecord !== community.publicKey)
            return { valid: false, reason: messages.ERR_COMMENT_IN_PAGE_BELONG_TO_DIFFERENT_COMMUNITY };
    }

    const calculatedCommentCid = await calculateIpfsHash(deterministicStringify(pageComment.comment));

    const commentSignatureValidity = await verifyCommentIpfs({
        comment: pageComment.comment,
        resolveAuthorNames,
        clientsManager,
        calculatedCommentCid,
        communityNameFromInstance: community.name,
        communityPublicKeyFromInstance: community.publicKey,
        abortSignal
    });
    if (!commentSignatureValidity.valid) return commentSignatureValidity;
    const postCid =
        (parentComment && parentComment.postCid) || (pageComment.comment.depth === 0 ? calculatedCommentCid : pageComment.comment.postCid);
    if (!postCid) return { valid: false, reason: messages.ERR_PAGE_COMMENT_NO_WAY_TO_DERIVE_POST_CID };

    const commentUpdateSignatureValidity = await verifyCommentUpdate({
        update: pageComment.commentUpdate,
        resolveAuthorNames,
        clientsManager,
        community,
        comment: {
            signature: pageComment.comment.signature,
            cid: calculatedCommentCid,
            depth: pageComment.comment.depth,
            postCid
        },
        validatePages,
        validateUpdateSignature,
        abortSignal,
        log: log
    });
    if (!commentUpdateSignatureValidity.valid) return commentUpdateSignatureValidity;

    return commentSignatureValidity;
}

export async function verifyPage({
    pageCid,
    pageSortName,
    page,
    resolveAuthorNames,
    clientsManager,
    community,
    parentComment,
    validatePages,

    validateUpdateSignature,
    abortSignal,
    log
}: {
    pageCid: string | undefined;
    pageSortName: string | undefined;
    page: PageIpfs;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    community: CommunityForVerifyingPages;
    parentComment: ParentCommentForVerifyingPages;
    validatePages: boolean;
    validateUpdateSignature: boolean;
    abortSignal?: AbortSignal;
    log: Logger;
}): Promise<ValidationResult> {
    const cacheKey =
        pageCid &&
        sha256(pageCid + community.publicKey + community.name + JSON.stringify(parentComment) + validatePages + validateUpdateSignature);
    if (cacheKey) if (clientsManager._pkc._memCaches.pageVerificationCache.get(cacheKey)) return { valid: true };

    for (const pageComment of page.comments) {
        const verifyRes = await verifyPageComment({
            pageComment,
            community,
            resolveAuthorNames,
            clientsManager,
            parentComment,
            validatePages,
            validateUpdateSignature,
            abortSignal,
            log: log
        });
        if (!verifyRes.valid) return verifyRes;
    }

    if (cacheKey) clientsManager._pkc._memCaches.pageVerificationCache.set(cacheKey, true);

    return { valid: true };
}

export async function verifyModQueuePage({
    pageCid,
    page,
    resolveAuthorNames,
    clientsManager,
    community,
    validatePages,

    validateUpdateSignature,
    abortSignal,
    log
}: {
    pageCid: string | undefined;
    page: ModQueuePageIpfs;
    resolveAuthorNames: boolean;
    clientsManager: BaseClientsManager;
    community: CommunityForVerifyingPages;
    validatePages: boolean;
    validateUpdateSignature: boolean;
    abortSignal?: AbortSignal;
    log: Logger;
}): Promise<ValidationResult> {
    const cacheKey = pageCid && sha256(pageCid + community.publicKey + community.name + validatePages + validateUpdateSignature);
    if (cacheKey) if (clientsManager._pkc._memCaches.pageVerificationCache.get(cacheKey)) return { valid: true };

    for (const pageComment of page.comments) {
        const verifyRes = await verifyPageComment({
            pageComment,
            community,
            resolveAuthorNames,
            clientsManager,
            parentComment: undefined,
            validatePages,
            validateUpdateSignature,
            abortSignal,
            log: log
        });
        if (!verifyRes.valid) return verifyRes;
    }

    if (cacheKey) clientsManager._pkc._memCaches.pageVerificationCache.set(cacheKey, true);

    return { valid: true };
}
