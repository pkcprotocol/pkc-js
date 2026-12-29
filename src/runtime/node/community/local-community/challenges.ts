import { clone, keys, omit, pick } from "remeda";
import type { Logger } from "@pkcprotocol/pkc-logger";
import * as cborg from "cborg";
import pTimeout from "p-timeout";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import { derivePublicationFromChallengeRequest, getErrorCodeFromMessage, timestamp } from "../../../../util.js";
import { deriveCommentIpfsFromCommentTableRow } from "../../util.js";
import env from "../../../../version.js";
import { PKCError } from "../../../../pkc-error.js";
import { messages } from "../../../../errors.js";
import {
    cleanUpBeforePublishing,
    signChallengeMessage,
    signChallengeVerification,
    signCommentUpdateForChallengeVerification,
    verifyChallengeAnswer,
    verifyChallengeRequest
} from "../../../../signer/signatures.js";
import { decryptEd25519AesGcmPublicKeyBuffer } from "../../../../signer/index.js";
import { encodeEncrypted, encryptEd25519AesGcm, encryptEd25519AesGcmPublicKeyBuffer } from "../../../../signer/encryption.js";
import { getPKCAddressFromPublicKey } from "../../../../signer/util.js";
import { buildRuntimeAuthor, getAuthorNameFromWire } from "../../../../publications/publication-author.js";
import {
    ChallengeAnswerMessageSchema,
    ChallengeMessageSchema,
    ChallengeRequestMessageSchema,
    ChallengeVerificationMessageSchema,
    DecryptedChallengeRequestPublicationSchema,
    DecryptedChallengeRequestSchema
} from "../../../../pubsub-messages/schema.js";
import { parseDecryptedChallengeAnswerWithPKCErrorIfItFails, parseJsonWithPKCErrorIfFails } from "../../../../schema/schema-util.js";
import { GetChallengeAnswers, getChallengeVerification, type ChallengeResultAggregate } from "../challenges/index.js";
import { challengeExchangeLog, challengeExchangeLogTags, tagChallengeExchangeLogWithCid } from "./exchange-log.js";
import type { ChallengeExchangeBeingDecided, ChallengeRequestBeingHandled } from "./exchange-end.js";
import type { Challenge } from "../../../../community/types.js";
import type {
    ChallengeAnswerMessageType,
    ChallengeMessageType,
    ChallengeRequestMessageType,
    ChallengeVerificationMessageType,
    DecryptedChallenge,
    DecryptedChallengeAnswer,
    DecryptedChallengeAnswerMessageType,
    DecryptedChallengeRequest,
    DecryptedChallengeRequestMessageType,
    DecryptedChallengeRequestMessageTypeWithCommunityAuthor,
    DecryptedChallengeVerification,
    DecryptedChallengeVerificationMessageType,
    DecryptedCommunityQueryChallengeVerification,
    PublicationFromDecryptedChallengeRequest,
    PublicationWithCommunityAuthorFromDecryptedChallengeRequest
} from "../../../../pubsub-messages/types.js";
import type { IpfsHttpClientPubsubMessage } from "../../../../types.js";
import type { LocalCommunity } from "../local-community.js";
import { DUPLICATE_PUBLICATION_ERRORS } from "./defaults.js";
import { challengeExchangePubsubTopic } from "./comment-updates.js";
import { storePublication } from "./publication-store.js";
import { checkPublicationValidity, respondWithErrorIfSignatureOfPublicationIsInvalid } from "./publication-validation.js";
import { authorIdentityMatcherForRequest, createAuthorIdentityMatcher } from "./author-identity.js";
import { answerCommunityQuery } from "./community-query.js";
import type { AuthorIdentityMatcher } from "./author-identity.js";

// What a publisher is told about a challenge the community cannot run. An unregistered one is named, so the owner can
// be pointed at it, but availableChallengeNames stays in the owner's error details: publishers do not get to list the
// packages this node has installed (issue #428).
const describeMisconfiguredChallenge = (e: Error): string =>
    e instanceof PKCError && e.code === "ERR_CHALLENGE_NOT_REGISTERED"
        ? `challenge "${e.details.challengeName}" is not registered on this node`
        : e.message;

// The topic an exchange's messages go out on: the one the community ran its exchange on when the request arrived. Its
// author sent the request there, and listens there. An edit can move the community to another pubsubTopic, or turn
// settings.disablePubsubChallengeExchange on, while the exchange is running. The failed verification that tells the
// author of that edit (issue #656) used to read the topic from the edited community: it went out on a topic the author
// is not on, or not at all. A message for no request that is being handled (the failure a stray challenge answer
// gets) goes out on the community's current topic.
function pubsubTopicOfChallengeExchange(
    community: LocalCommunity,
    challengeRequestId: ChallengeRequestMessageType["challengeRequestId"]
): string | undefined {
    const requestBeingHandled = community._challengeRequestsBeingHandled?.get(challengeRequestId.toString());
    return requestBeingHandled ? requestBeingHandled.pubsubTopic : challengeExchangePubsubTopic(community);
}

// The exchange's logger (_challengeExchangeLogs) is NOT cleaned up here: an interactive challenge reaches this as soon
// as the answers arrive, before the verification is published, and the LRU's ttl expires the entry anyway.
export function cleanUpChallengeAnswerPromise(community: LocalCommunity, challengeRequestIdString: string) {
    community._challengeAnswerPromises.delete(challengeRequestIdString);
    community._challengeAnswerResolveReject.delete(challengeRequestIdString);
    delete community._challengeExchangesFromLocalPublishers[challengeRequestIdString];
}

export async function decryptOrRespondWithFailure(
    community: LocalCommunity,
    request: ChallengeRequestMessageType | ChallengeAnswerMessageType
): Promise<string> {
    const log = community._log;
    try {
        return await decryptEd25519AesGcmPublicKeyBuffer(request.encrypted, community.signer.privateKey, request.signature.publicKey);
    } catch (e) {
        log.error(`_decryptOrRespondWithFailure: Failed to decrypt request (${request.challengeRequestId.toString()}) due to error`, e);
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_COMMUNITY_FAILED_TO_DECRYPT_PUBSUB_MSG },
            request.challengeRequestId
        );

        throw e;
    }
}

export async function publishChallenges(
    community: LocalCommunity,
    challenges: Record<string, Omit<Challenge, "verify">>,
    request: DecryptedChallengeRequestMessageTypeWithCommunityAuthor
) {
    const log = challengeExchangeLog(community, request.challengeRequestId);
    const toEncryptChallenge = <DecryptedChallenge>{ challenges };
    const toSignChallenge: Omit<ChallengeMessageType, "signature"> = cleanUpBeforePublishing({
        type: "CHALLENGE",
        protocolVersion: env.PROTOCOL_VERSION,
        userAgent: community._pkc.userAgent,
        challengeRequestId: request.challengeRequestId,
        encrypted: await encryptEd25519AesGcmPublicKeyBuffer(
            deterministicStringify(toEncryptChallenge),
            community.signer.privateKey,
            request.signature.publicKey
        ),
        timestamp: timestamp()
    });

    const challengeMessage = <ChallengeMessageType>{
        ...toSignChallenge,
        signature: await signChallengeMessage({ challengeMessage: toSignChallenge, signer: community.signer, log: community._log })
    };
    community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("publishing-challenge");

    // we only publish over pubsub if the challenge exchange is not ongoing for local publishers,
    // and only if the exchange isn't disabled (issue #229) — local publishers still get the emission below
    const challengeTopic = pubsubTopicOfChallengeExchange(community, request.challengeRequestId);
    if (challengeTopic && !community._challengeExchangesFromLocalPublishers[request.challengeRequestId.toString()])
        await community._clientsManager.pubsubPublish(challengeTopic, challengeMessage);
    log(
        `_publishChallenges: Community ${community.address} with pubsub topic ${challengeTopic} published ${challengeMessage.type} over pubsub: `,
        pick(toSignChallenge, ["timestamp"]),
        Object.values(toEncryptChallenge.challenges).map((challenge) => challenge.type)
    );
    community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("waiting-challenge-answers");
    community.emit("challenge", {
        ...challengeMessage,
        challenges
    });
}

export async function publishFailedChallengeVerification(
    community: LocalCommunity,
    result: Pick<ChallengeVerificationMessageType, "challengeErrors" | "reason">,
    challengeRequestId: ChallengeRequestMessageType["challengeRequestId"]
) {
    // challengeSucess=false
    const log = challengeExchangeLog(community, challengeRequestId);

    const toSignVerification: Omit<ChallengeVerificationMessageType, "signature"> = cleanUpBeforePublishing({
        type: "CHALLENGEVERIFICATION",
        challengeRequestId: challengeRequestId,
        challengeSuccess: false,
        challengeErrors: result.challengeErrors,
        reason: result.reason,
        userAgent: community._pkc.userAgent,
        protocolVersion: env.PROTOCOL_VERSION,
        timestamp: timestamp()
    });

    const challengeVerification = <ChallengeVerificationMessageType>{
        ...toSignVerification,
        signature: await signChallengeVerification({
            challengeVerification: toSignVerification,
            signer: community.signer,
            log: community._log
        })
    };

    community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("publishing-challenge-verification");
    const challengeTopic = pubsubTopicOfChallengeExchange(community, challengeRequestId);
    log(
        `_publishFailedChallengeVerification: Will publish ${challengeVerification.type} over pubsub topic ${challengeTopic} on community ${community.address}:`,
        omit(toSignVerification, ["challengeRequestId"])
    );

    if (challengeTopic && !community._challengeExchangesFromLocalPublishers[challengeRequestId.toString()])
        await community._clientsManager.pubsubPublish(challengeTopic, challengeVerification);
    community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("waiting-challenge-requests");

    community.emit("challengeverification", challengeVerification);
    community._ongoingChallengeExchanges.delete(challengeRequestId.toString());
    delete community._challengeExchangesFromLocalPublishers[challengeRequestId.toString()];
    cleanUpChallengeAnswerPromise(community, challengeRequestId.toString());
}

export async function publishIdempotentDuplicateVerification(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType,
    challengeRequestId: ChallengeRequestMessageType["challengeRequestId"],
    duplicateReason: string
) {
    const log = challengeExchangeLog(community, challengeRequestId);

    let encrypted: ChallengeVerificationMessageType["encrypted"] | undefined;
    let toEncryptDecrypted: DecryptedChallengeVerification | undefined;

    // For comments, include the existing comment data in the encrypted response
    if (duplicateReason === messages.ERR_DUPLICATE_COMMENT && request.comment) {
        const existingComment = community._dbHandler.queryCommentBySignatureEncoded(request.comment.signature.signature);
        if (!existingComment) {
            return publishFailedChallengeVerification(community, { reason: duplicateReason }, challengeRequestId);
        }
        tagChallengeExchangeLogWithCid({ community, challengeRequestId, publication: request.comment, cid: existingComment.cid });
        log("_publishIdempotentDuplicateVerification: Returning idempotent success for duplicate comment", existingComment.cid);

        const authorSignerAddress = await getPKCAddressFromPublicKey(existingComment.signature.publicKey);
        const authorDomain = getAuthorNameFromWire(existingComment.author);
        const authorCommunity = community._dbHandler.queryCommunityAuthor(authorSignerAddress, authorDomain);
        if (!authorCommunity) {
            return publishFailedChallengeVerification(community, { reason: duplicateReason }, challengeRequestId);
        }
        const commentNumberPostNumber = community._dbHandler._assignNumbersForComment(existingComment.cid);

        const commentUpdateNoSig = <Omit<DecryptedChallengeVerification["commentUpdate"], "signature">>cleanUpBeforePublishing({
            author: { community: authorCommunity },
            cid: existingComment.cid,
            protocolVersion: env.PROTOCOL_VERSION,
            // A row stored pending approval is not live yet; the author must learn that here exactly
            // as they would from the verification of the exchange that stored it.
            pendingApproval: existingComment.pendingApproval ? true : undefined,
            ...commentNumberPostNumber
        });
        const commentUpdate = <DecryptedChallengeVerification["commentUpdate"]>{
            ...commentUpdateNoSig,
            signature: await signCommentUpdateForChallengeVerification({
                update: commentUpdateNoSig,
                signer: community.signer,
                log: community._log
            })
        };
        // Rebuild the exact record that hashes to existingComment.cid (drops the row's own postCid on
        // a post, restores extraProps). Parsing the row through CommentIpfsSchema keeps postCid on a
        // post, which the author rejects as an unsigned field and then never learns their cid.
        const commentIpfs = deriveCommentIpfsFromCommentTableRow(existingComment);
        toEncryptDecrypted = { comment: commentIpfs, commentUpdate };

        encrypted = await encryptEd25519AesGcmPublicKeyBuffer(
            deterministicStringify(toEncryptDecrypted),
            community.signer.privateKey,
            request.signature.publicKey
        );
    } else {
        // For edits/moderations: success has no encrypted data (same as normal success)
        log("_publishIdempotentDuplicateVerification: Returning idempotent success for duplicate", duplicateReason);
    }

    const toSignMsg: Omit<ChallengeVerificationMessageType, "signature"> = cleanUpBeforePublishing({
        type: "CHALLENGEVERIFICATION",
        challengeRequestId,
        encrypted,
        challengeSuccess: true,
        reason: undefined,
        userAgent: community._pkc.userAgent,
        protocolVersion: env.PROTOCOL_VERSION,
        timestamp: timestamp()
    });
    const challengeVerification = <ChallengeVerificationMessageType>{
        ...toSignMsg,
        signature: await signChallengeVerification({ challengeVerification: toSignMsg, signer: community.signer, log: community._log })
    };

    community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("publishing-challenge-verification");
    const challengeTopic = pubsubTopicOfChallengeExchange(community, challengeRequestId);
    if (challengeTopic && !community._challengeExchangesFromLocalPublishers[challengeRequestId.toString()])
        await community._clientsManager.pubsubPublish(challengeTopic, challengeVerification);
    community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("waiting-challenge-requests");

    const objectToEmit = <DecryptedChallengeVerificationMessageType>{ ...challengeVerification, ...toEncryptDecrypted };
    community.emit("challengeverification", objectToEmit);
    community._ongoingChallengeExchanges.delete(challengeRequestId.toString());
    delete community._challengeExchangesFromLocalPublishers[challengeRequestId.toString()];
    cleanUpChallengeAnswerPromise(community, challengeRequestId.toString());
}

export async function storePublicationAndEncryptForChallengeVerification({
    community,
    request,
    pendingApproval,
    challengeAggregate,
    authorIdentityMatcher
}: {
    community: LocalCommunity;
    request: DecryptedChallengeRequestMessageType;
    pendingApproval?: boolean;
    challengeAggregate?: ChallengeResultAggregate;
    authorIdentityMatcher?: AuthorIdentityMatcher;
}): Promise<
    | ((DecryptedChallengeVerification | DecryptedCommunityQueryChallengeVerification) &
          Required<Pick<DecryptedChallengeVerificationMessageType, "encrypted">>)
    | undefined
> {
    if (request.communityQuery) {
        // Nothing is stored for a query: it is answered. The answer is encrypted to the key the asker made for this
        // query, so only they read it, and then, like every verification, to the pubsub key of this exchange. A party
        // that only runs the exchange (an RPC server publishing for a client) opens the outer layer and nothing more
        const result = await answerCommunityQuery({
            community,
            communityQuery: request.communityQuery,
            authorIdentityMatcher: authorIdentityMatcher ?? authorIdentityMatcherForRequest({ community, request })
        });
        const toEncrypt: DecryptedCommunityQueryChallengeVerification = {
            queryResult: encodeEncrypted(
                await encryptEd25519AesGcm(
                    deterministicStringify(result),
                    community.signer.privateKey,
                    request.communityQuery.encryption.publicKey // made for this one query, not the key that signed it
                )
            )
        };
        const encrypted = await encryptEd25519AesGcmPublicKeyBuffer(
            deterministicStringify(toEncrypt),
            community.signer.privateKey,
            request.signature.publicKey
        );
        return { ...toEncrypt, encrypted };
    }
    const commentAfterAddingToIpfs = await storePublication({
        community,
        request,
        pendingApproval,
        challengeAggregate,
        authorIdentityMatcher
    });
    if (!commentAfterAddingToIpfs) return undefined;
    // The request's publication, not the stored comment: a pseudonymous community stores the comment re-signed with an
    // alias key, and the exchange must stay reachable by the signature and author key the author sent.
    tagChallengeExchangeLogWithCid({
        community,
        challengeRequestId: request.challengeRequestId,
        publication: derivePublicationFromChallengeRequest(request),
        cid: commentAfterAddingToIpfs.cid
    });
    const authorSignerAddress = await getPKCAddressFromPublicKey(commentAfterAddingToIpfs.comment.signature.publicKey);
    const authorDomain = getAuthorNameFromWire(commentAfterAddingToIpfs.comment.author);

    const authorCommunity = community._dbHandler.queryCommunityAuthor(authorSignerAddress, authorDomain);
    if (!authorCommunity) throw Error("author.community can never be undefined after adding a comment");
    const commentNumberPostNumber = community._dbHandler._assignNumbersForComment(commentAfterAddingToIpfs.cid);

    // Spread challenge-supplied commentUpdate fields onto the first commentUpdate. The
    // signedPropertyNames computed at sign time is derived from the actual object keys, so any new
    // keys (e.g. `reason`, `countryCode`) land in the signature.
    const commentUpdateOfVerificationNoSignature = <Omit<DecryptedChallengeVerification["commentUpdate"], "signature">>(
        cleanUpBeforePublishing({
            ...(challengeAggregate?.aggregatedCommentUpdate ?? {}),
            author: { community: authorCommunity },
            cid: commentAfterAddingToIpfs.cid,
            protocolVersion: env.PROTOCOL_VERSION,
            pendingApproval,
            ...commentNumberPostNumber
        })
    );
    const commentUpdate = <DecryptedChallengeVerification["commentUpdate"]>{
        ...commentUpdateOfVerificationNoSignature,
        signature: await signCommentUpdateForChallengeVerification({
            update: commentUpdateOfVerificationNoSignature,
            signer: community.signer,
            log: community._log
        })
    };

    const toEncrypt = <DecryptedChallengeVerification>{ comment: commentAfterAddingToIpfs.comment, commentUpdate };

    const encrypted = await encryptEd25519AesGcmPublicKeyBuffer(
        deterministicStringify(toEncrypt),
        community.signer.privateKey,
        request.signature.publicKey
    );

    return { ...toEncrypt, encrypted };
}

export async function publishChallengeVerification({
    community,
    challengeResult,
    request,
    pendingApproval,
    challengeAggregate,
    authorIdentityMatcher
}: {
    community: LocalCommunity;
    challengeResult: Pick<ChallengeVerificationMessageType, "challengeErrors" | "challengeSuccess" | "reason">;
    request: DecryptedChallengeRequestMessageType;
    pendingApproval?: boolean;
    challengeAggregate?: ChallengeResultAggregate;
    authorIdentityMatcher?: AuthorIdentityMatcher;
}) {
    const log = challengeExchangeLog(community, request.challengeRequestId);
    if (!challengeResult.challengeSuccess)
        return publishFailedChallengeVerification(community, challengeResult, request.challengeRequestId);
    else {
        // Challenge has passed, we store the publication (except if there's an issue with the publication)
        // call below could fail if the comment is duplicated
        let failureReason: string | undefined;
        let toEncrypt: Awaited<ReturnType<typeof storePublicationAndEncryptForChallengeVerification>>;

        try {
            toEncrypt = await storePublicationAndEncryptForChallengeVerification({
                community,
                request,
                pendingApproval,
                challengeAggregate,
                authorIdentityMatcher
            });
        } catch (e) {
            const error = e as PKCError;
            if (DUPLICATE_PUBLICATION_ERRORS.has(error.message)) {
                // The publication was stored by an overlapping exchange for the same signed
                // publication after this one passed validation (issue #228). The author's
                // publication is accepted, so answer with the stored copy rather than a failure.
                // This is not a replay of an already stored row, so it does not count against
                // _duplicatePublicationAttempts.
                log(
                    "_publishChallengeVerification: Publication was stored by an overlapping exchange, answering idempotently",
                    request.challengeRequestId.toString()
                );
                return publishIdempotentDuplicateVerification(community, request, request.challengeRequestId, error.message);
            }
            failureReason = error.message;
            log.error("_publishChallengeVerification: Failed to store store Publication And Encrypt For ChallengeVerification", e);
        }

        const toSignMsg: Omit<ChallengeVerificationMessageType, "signature"> = cleanUpBeforePublishing({
            type: "CHALLENGEVERIFICATION",
            challengeRequestId: request.challengeRequestId,
            encrypted: toEncrypt?.encrypted, // could be undefined
            challengeErrors: challengeResult.challengeErrors,
            userAgent: community._pkc.userAgent,
            protocolVersion: env.PROTOCOL_VERSION,
            timestamp: timestamp(),
            ...(failureReason ? { reason: failureReason, challengeSuccess: false } : { challengeSuccess: true, reason: undefined })
        });
        const challengeVerification = <ChallengeVerificationMessageType>{
            ...toSignMsg,
            signature: await signChallengeVerification({ challengeVerification: toSignMsg, signer: community.signer, log: community._log })
        };

        community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("publishing-challenge-verification");

        const challengeTopic = pubsubTopicOfChallengeExchange(community, request.challengeRequestId);
        if (challengeTopic && !community._challengeExchangesFromLocalPublishers[request.challengeRequestId.toString()])
            await community._clientsManager.pubsubPublish(challengeTopic, challengeVerification);

        community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("waiting-challenge-requests");

        const objectToEmit = <DecryptedChallengeVerificationMessageType>{ ...challengeVerification, ...toEncrypt };
        community.emit("challengeverification", objectToEmit);
        community._ongoingChallengeExchanges.delete(request.challengeRequestId.toString());
        delete community._challengeExchangesFromLocalPublishers[request.challengeRequestId.toString()];
        cleanUpChallengeAnswerPromise(community, request.challengeRequestId.toString());
        log.trace(
            `_publishChallengeVerification: Published ${challengeVerification.type} over pubsub topic ${challengeTopic}:`,
            omit(objectToEmit, ["signature", "encrypted", "challengeRequestId"])
        );
    }
}

export async function parseChallengeRequestPublicationOrRespondWithFailure(
    community: LocalCommunity,
    request: ChallengeRequestMessageType,
    decryptedRawString: string
): Promise<DecryptedChallengeRequest> {
    let decryptedJson: DecryptedChallengeRequest;
    try {
        decryptedJson = parseJsonWithPKCErrorIfFails(decryptedRawString);
    } catch (e) {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_REQUEST_ENCRYPTED_IS_INVALID_JSON_AFTER_DECRYPTION },
            request.challengeRequestId
        );
        throw e;
    }

    const parseRes = DecryptedChallengeRequestSchema.loose().safeParse(decryptedJson);
    if (!parseRes.success) {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_REQUEST_ENCRYPTED_HAS_INVALID_SCHEMA_AFTER_DECRYPTING },
            request.challengeRequestId
        );

        throw new PKCError("ERR_REQUEST_ENCRYPTED_HAS_INVALID_SCHEMA_AFTER_DECRYPTING", {
            decryptedJson,
            schemaError: parseRes.error
        });
    }

    return decryptedJson;
}

export function buildRuntimeChallengeRequestPublication({
    publication,
    authorCommunity
}: {
    publication: PublicationFromDecryptedChallengeRequest;
    authorCommunity?: PublicationWithCommunityAuthorFromDecryptedChallengeRequest["author"]["community"];
}): PublicationWithCommunityAuthorFromDecryptedChallengeRequest {
    return {
        ...publication,
        author: buildRuntimeAuthor({
            author: publication.author,
            signaturePublicKey: publication.signature.publicKey,
            community: authorCommunity
        })
    };
}

export function buildRuntimeChallengeRequest({
    request,
    authorCommunity
}: {
    request: DecryptedChallengeRequestMessageType;
    authorCommunity?: PublicationWithCommunityAuthorFromDecryptedChallengeRequest["author"]["community"];
}): DecryptedChallengeRequestMessageTypeWithCommunityAuthor {
    // This function needs to be updated everytime we add a new publication type
    const runtimeRequest = clone(request) as DecryptedChallengeRequestMessageTypeWithCommunityAuthor;

    if (request.comment)
        runtimeRequest.comment = buildRuntimeChallengeRequestPublication({
            publication: request.comment,
            authorCommunity
        }) as DecryptedChallengeRequestMessageTypeWithCommunityAuthor["comment"];
    if (request.vote)
        runtimeRequest.vote = buildRuntimeChallengeRequestPublication({
            publication: request.vote,
            authorCommunity
        }) as DecryptedChallengeRequestMessageTypeWithCommunityAuthor["vote"];
    if (request.commentEdit)
        runtimeRequest.commentEdit = buildRuntimeChallengeRequestPublication({
            publication: request.commentEdit,
            authorCommunity
        }) as DecryptedChallengeRequestMessageTypeWithCommunityAuthor["commentEdit"];
    if (request.commentModeration)
        runtimeRequest.commentModeration = buildRuntimeChallengeRequestPublication({
            publication: request.commentModeration,
            authorCommunity
        }) as DecryptedChallengeRequestMessageTypeWithCommunityAuthor["commentModeration"];
    if (request.communityEdit)
        runtimeRequest.communityEdit = buildRuntimeChallengeRequestPublication({
            publication: request.communityEdit,
            authorCommunity
        }) as DecryptedChallengeRequestMessageTypeWithCommunityAuthor["communityEdit"];
    if (request.communityQuery)
        runtimeRequest.communityQuery = buildRuntimeChallengeRequestPublication({
            publication: request.communityQuery,
            authorCommunity
        }) as DecryptedChallengeRequestMessageTypeWithCommunityAuthor["communityQuery"];

    return runtimeRequest;
}

// Result of the parse phase of handleChallengeRequest: the decrypted request and the publication
// it carries, checked for shape and signature but not yet against the database.
type ParsedChallengeRequestBeforeValidation = {
    decryptedRequestMsg: DecryptedChallengeRequestMessageType;
    publication: PublicationFromDecryptedChallengeRequest;
};

// Result type for the validate phase of handleChallengeRequest.
type ParsedChallengeRequest = {
    decryptedRequestMsg: DecryptedChallengeRequestMessageType;
    decryptedRequestWithCommunityAuthor: DecryptedChallengeRequestMessageTypeWithCommunityAuthor;
    publication: PublicationFromDecryptedChallengeRequest;
    communityAuthor: ReturnType<LocalCommunity["_dbHandler"]["queryCommunityAuthor"]>;
    // One matcher for the whole exchange: validation, the excludes, the challenges and the storage step all
    // ask about the same publication's author, and the wire name is a maxAge 0 network resolve. Scoped to the
    // request so a resolve can never grant authority after a role or a TXT record changed. Issues #353, #354.
    authorIdentityMatcher: AuthorIdentityMatcher;
};

// Decrypt, parse, derive the publication, and verify its signature. Database validation is a
// separate step (validatePublicationOrRespondWithFailure) so the caller can run it under the
// per-signature exchange lock. Returns `undefined` if a failure verification was published and
// processing should stop.
async function parseChallengeRequest(
    community: LocalCommunity,
    request: ChallengeRequestMessageType,
    log: Logger
): Promise<ParsedChallengeRequestBeforeValidation | undefined> {
    const decryptedRawString = await decryptOrRespondWithFailure(community, request);

    const decryptedRequest = await parseChallengeRequestPublicationOrRespondWithFailure(community, request, decryptedRawString);

    const publicationFieldNames = keys(DecryptedChallengeRequestPublicationSchema.shape);
    let publication: PublicationFromDecryptedChallengeRequest;
    try {
        publication = derivePublicationFromChallengeRequest(decryptedRequest);
    } catch {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_CHALLENGE_REQUEST_ENCRYPTED_HAS_NO_PUBLICATION_AFTER_DECRYPTING },
            request.challengeRequestId
        );
        return undefined;
    }
    let publicationCount = 0;
    publicationFieldNames.forEach((pubField) => {
        if (pubField in decryptedRequest) publicationCount++;
    });
    if (publicationCount > 1) {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_CHALLENGE_REQUEST_ENCRYPTED_HAS_MULTIPLE_PUBLICATIONS_AFTER_DECRYPTING },
            request.challengeRequestId
        );
        return undefined;
    }

    // Reject deprecated wire format fields early, before signature verification
    // (these fields are never in signedPropertyNames and would otherwise fail with a generic error)
    if ("subplebbitAddress" in publication) {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_PUBLICATION_USES_DEPRECATED_SUBPLEBBIT_ADDRESS },
            request.challengeRequestId
        );
        return undefined;
    }
    if ("communityAddress" in publication) {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_PUBLICATION_USES_DEPRECATED_COMMUNITY_ADDRESS },
            request.challengeRequestId
        );
        return undefined;
    }

    const authorSignerAddress = await getPKCAddressFromPublicKey(publication.signature.publicKey);
    const authorDomain = getAuthorNameFromWire(publication.author);

    // Check publication props validity
    const communityAuthor = community._dbHandler.queryCommunityAuthor(authorSignerAddress, authorDomain);
    const decryptedRequestMsg = <DecryptedChallengeRequestMessageType>{ ...request, ...decryptedRequest };
    const decryptedRequestWithCommunityAuthor = buildRuntimeChallengeRequest({
        request: decryptedRequestMsg,
        authorCommunity: communityAuthor
    });

    try {
        await respondWithErrorIfSignatureOfPublicationIsInvalid(community, decryptedRequestMsg); // This function will throw an error if signature is invalid
    } catch (e) {
        log.error(
            "_publishChallengeVerification: Signature of challengerequest.publication is invalid, emitting an error event and aborting the challenge exchange",
            e
        );
        community.emit("challengerequest", decryptedRequestWithCommunityAuthor);
        return undefined;
    }

    log.trace("_publishChallengeVerification: Received a valid challenge request", decryptedRequestWithCommunityAuthor);

    community.emit("challengerequest", decryptedRequestWithCommunityAuthor);

    return { decryptedRequestMsg, publication };
}

// Validates the publication against the current database state and publishes a failure (or an
// idempotent success for a duplicate) when it is rejected. Returns the structures the challenge
// exchange needs, or `undefined` when a verification was published and processing should stop.
//
// Runs under the per-signature exchange lock (issue #228). A duplicate found by a request that
// waited on an in-flight exchange for the same signed publication is the publication the author
// already got accepted through that exchange, not a replay of a stored row, so the caller passes
// `countDuplicateAttempt: false` and the author keeps their single post-storage idempotent retry.
async function validatePublicationOrRespondWithFailure({
    community,
    decryptedRequestMsg,
    publication,
    countDuplicateAttempt
}: {
    community: LocalCommunity;
    decryptedRequestMsg: DecryptedChallengeRequestMessageType;
    publication: PublicationFromDecryptedChallengeRequest;
    countDuplicateAttempt: boolean;
}): Promise<ParsedChallengeRequest | undefined> {
    const authorSignerAddress = await getPKCAddressFromPublicKey(publication.signature.publicKey);
    const authorDomain = getAuthorNameFromWire(publication.author);
    const communityAuthor = community._dbHandler.queryCommunityAuthor(authorSignerAddress, authorDomain);
    const decryptedRequestWithCommunityAuthor = buildRuntimeChallengeRequest({
        request: decryptedRequestMsg,
        authorCommunity: communityAuthor
    });

    const authorIdentityMatcher = createAuthorIdentityMatcher({ community, publication });

    const publicationInvalidityReason = await checkPublicationValidity({
        community,
        request: decryptedRequestMsg,
        publication,
        authorCommunity: communityAuthor,
        authorIdentityMatcher
    });
    if (publicationInvalidityReason) {
        if (DUPLICATE_PUBLICATION_ERRORS.has(publicationInvalidityReason)) {
            const sig = publication.signature.signature;
            let attempts = 0;
            if (countDuplicateAttempt) {
                attempts = (community._duplicatePublicationAttempts.get(sig) || 0) + 1;
                community._duplicatePublicationAttempts.set(sig, attempts);
            }
            if (attempts <= 1) {
                await publishIdempotentDuplicateVerification(
                    community,
                    decryptedRequestMsg,
                    decryptedRequestMsg.challengeRequestId,
                    publicationInvalidityReason
                );
                return undefined;
            }
        }
        await publishFailedChallengeVerification(
            community,
            { reason: publicationInvalidityReason },
            decryptedRequestMsg.challengeRequestId
        );
        return undefined;
    }

    return { decryptedRequestMsg, decryptedRequestWithCommunityAuthor, publication, communityAuthor, authorIdentityMatcher };
}

// Runs the challenge exchange (challenges -> answers) for the request, returning the verification result.
async function runChallengeExchangeIfNeeded(
    community: LocalCommunity,
    parsed: ParsedChallengeRequest,
    log: Logger
): Promise<(Awaited<ReturnType<typeof getChallengeVerification>> & { reason?: string }) | undefined> {
    const { decryptedRequestWithCommunityAuthor, authorIdentityMatcher } = parsed;

    const answerPromiseKey = decryptedRequestWithCommunityAuthor.challengeRequestId.toString();
    // A stop of the community has ended the exchanges that were being decided, and none begins on it from then on.
    // This request was still being validated, or was waiting for another request of the same signed publication
    // (issue #228), when the stop ended them, or it arrived after that. It is failed as they were. Left to run, its
    // challenges ran on a community that was going down, and its author heard nothing (issue #656).
    const refusedWith = community._newChallengeExchangesRefusedWith;
    if (refusedWith) {
        log("_publishChallengeVerification: The community is being stopped, failing the challenge request", answerPromiseKey, refusedWith);
        return { challengeSuccess: false, reason: messages[refusedWith] };
    }
    // From here until the exchange has its verdict, an edit or a stop of the community ends it (issue #656, see
    // exchange-end.ts): they abort this signal, and getChallengeVerification() rejects with its reason at once.
    const abortController = new AbortController();
    const exchangeBeingDecided: ChallengeExchangeBeingDecided = { abortController };
    community._challengeExchangesBeingDecided.set(answerPromiseKey, exchangeBeingDecided);
    const getChallengeAnswers: GetChallengeAnswers = async (challenges) => {
        // ...get challenge answers from user. e.g.:
        // step 1. community publishes challenge pubsub message with `challenges` provided in argument of `getChallengeAnswers`
        // step 2. community waits for challenge answer pubsub message with `challengeAnswers` and then returns `challengeAnswers`
        await publishChallenges(community, challenges, decryptedRequestWithCommunityAuthor);
        // The exchange was ended while the challenges were being published: nothing waits for an answer to them
        if (abortController.signal.aborted) throw abortController.signal.reason;
        // The ongoing-exchange entry was created when the request arrived and expires one ttl
        // later, but a request that waited on an in-flight exchange for the same signed
        // publication (issue #228) can have spent that whole ttl waiting. Refresh it now so the
        // author has the full ttl to answer this challenge; handleChallengeAnswer rejects an answer
        // whose entry is gone as having no prior request.
        community._ongoingChallengeExchanges.set(answerPromiseKey, true);
        const challengeAnswerPromise = new Promise<DecryptedChallengeAnswer["challengeAnswers"]>((resolve, reject) =>
            community._challengeAnswerResolveReject.set(answerPromiseKey, { resolve, reject })
        );
        community._challengeAnswerPromises.set(answerPromiseKey, challengeAnswerPromise);
        // Bounded by the exchange ttl: an author who walks away from an interactive challenge must
        // not park this handler (and, through _inFlightPublicationExchanges, every later request
        // for the same signed publication) forever.
        const challengeAnswers = await pTimeout(challengeAnswerPromise, {
            milliseconds: community._challengeExchangeTtlMs,
            signal: abortController.signal, // an exchange that is ended stops waiting, and its timer is cleared
            fallback: () => {
                throw new PKCError("ERR_COMMUNITY_TIMED_OUT_WAITING_FOR_CHALLENGE_ANSWER", {
                    challengeRequestId: answerPromiseKey,
                    challengeExchangeTtlMs: community._challengeExchangeTtlMs
                });
            }
        });
        if (!challengeAnswers) throw Error("Failed to retrieve challenge answers from promise. This is a critical error");
        cleanUpChallengeAnswerPromise(community, answerPromiseKey);
        return challengeAnswers;
    };
    // NOTE: we try to get challenge verification immediately after receiving challenge request
    // because some challenges are automatic and skip the challenge message
    let challengeVerification: Awaited<ReturnType<typeof getChallengeVerification>> & { reason?: string };
    try {
        challengeVerification = await getChallengeVerification({
            challengeRequestMessage: decryptedRequestWithCommunityAuthor,
            community,
            getChallengeAnswers,
            authorIdentityMatcher,
            abortSignal: abortController.signal
        });
    } catch (e) {
        if (abortController.signal.aborted) {
            // The community was edited or stopped. Not a challenge bug and not the author's doing, so no error event:
            // fail the exchange with why it was ended, so its author knows at once and its state is released.
            const endReason = abortController.signal.reason as PKCError;
            log("_publishChallengeVerification: The challenge exchange was ended, failing it", answerPromiseKey, endReason.code);
            // Not cleanUpChallengeAnswerPromise(): it also forgets that the author is a local publisher, and the
            // failed verification below was then sent to them over pubsub, and was lost when that publish failed
            community._challengeAnswerPromises.delete(answerPromiseKey);
            community._challengeAnswerResolveReject.delete(answerPromiseKey);
            challengeVerification = { challengeSuccess: false, reason: messages[endReason.code] };
            return challengeVerification;
        }
        if (e instanceof PKCError && e.code === "ERR_COMMUNITY_TIMED_OUT_WAITING_FOR_CHALLENGE_ANSWER") {
            // The author never answered. Not a challenge bug, so no error event: fail the exchange so
            // its state is released and a request waiting on it can run its own.
            log("_publishChallengeVerification: Timed out waiting for the challenge answer, failing the exchange", answerPromiseKey);
            cleanUpChallengeAnswerPromise(community, answerPromiseKey);
            challengeVerification = { challengeSuccess: false, reason: messages.ERR_COMMUNITY_TIMED_OUT_WAITING_FOR_CHALLENGE_ANSWER };
            return challengeVerification;
        }
        // getChallengeVerification will throw if one of the getChallenge function throws, which indicates a bug with the challenge script
        // notify the community owner that that one of his challenge is misconfigured via an error event
        log.error(
            "_publishChallengeVerification: getChallenge failed, the community owner needs to check the challenge code. The error is: ",
            e
        );
        community.emit("error", <PKCError>e);

        // notify the author that his publication wasn't published because the community is misconfigured
        challengeVerification = {
            challengeSuccess: false,
            reason: `One of the community challenges is misconfigured: ${describeMisconfiguredChallenge(<Error>e)}`
        };
    } finally {
        // The exchange has its verdict, or was ended. What follows (storing the publication, publishing the
        // verification) is not ended by an edit or a stop. Only this exchange's own entry: an edit or a stop that ended
        // it has cleared the map, and a later start may have registered another exchange under the same id.
        if (community._challengeExchangesBeingDecided.get(answerPromiseKey) === exchangeBeingDecided)
            community._challengeExchangesBeingDecided.delete(answerPromiseKey);
    }

    // In the turn the exchange stops being one that is being decided, so a stop always finds a request either there
    // (and ends its exchange) or past it. A stop waits for a request past it until its publication is stored and
    // verified, except an accepted CommunityEdit, marked here (see ChallengeRequestBeingHandled.acceptedCommunityEdit)
    const requestBeingHandled = community._challengeRequestsBeingHandled?.get(answerPromiseKey);
    if (requestBeingHandled && challengeVerification.challengeSuccess && decryptedRequestWithCommunityAuthor.communityEdit)
        requestBeingHandled.acceptedCommunityEdit = true;
    return challengeVerification;
}

// Publishes the final challenge verification (success or failure) including storing the publication on success.
async function runVerificationAndStorePublication(
    community: LocalCommunity,
    parsed: ParsedChallengeRequest,
    challengeVerification: Awaited<ReturnType<typeof getChallengeVerification>> & { reason?: string }
): Promise<void> {
    const aggregate: ChallengeResultAggregate = {
        aggregatedComment: challengeVerification.aggregatedComment,
        aggregatedCommentUpdate: challengeVerification.aggregatedCommentUpdate,
        aggregatedReason: challengeVerification.aggregatedReason
    };
    // Surface the challenge-supplied aggregatedReason as the published verification.reason on failure.
    const challengeResultForPublish: Pick<ChallengeVerificationMessageType, "challengeErrors" | "challengeSuccess" | "reason"> = {
        challengeSuccess: challengeVerification.challengeSuccess,
        challengeErrors: challengeVerification.challengeErrors,
        reason: challengeVerification.reason ?? challengeVerification.aggregatedReason
    };
    await publishChallengeVerification({
        community,
        challengeResult: challengeResultForPublish,
        request: parsed.decryptedRequestMsg,
        pendingApproval: challengeVerification.pendingApproval,
        challengeAggregate: aggregate,
        // Storing happens after the author answered, which can be minutes after validation resolved their
        // name. Use the matcher rebuilt at the round-trip when there was one; when the exchange needed no
        // challenge at all, no wall-clock time passed and the original still holds. Issues #353, #354.
        authorIdentityMatcher: challengeVerification.postAnswerAuthorIdentityMatcher ?? parsed.authorIdentityMatcher
    });
}

export async function handleChallengeRequest(community: LocalCommunity, request: ChallengeRequestMessageType, isLocalPublisher: boolean) {
    const challengeRequestIdString = request.challengeRequestId.toString();
    if (community._ongoingChallengeExchanges.has(challengeRequestIdString)) {
        community._log("handleChallengeRequest: Received a duplicate challenge request", challengeRequestIdString);
        return; // This is a duplicate challenge request
    }
    // Listed for as long as this handler runs (see ChallengeRequestBeingHandled). In the turn the request arrived in,
    // so the topic is the one it arrived on, whatever an edit makes of the community while it is being handled.
    let markHandled!: () => void;
    const requestBeingHandled: ChallengeRequestBeingHandled = {
        pubsubTopic: challengeExchangePubsubTopic(community),
        acceptedCommunityEdit: false,
        handled: new Promise<void>((resolve) => (markHandled = resolve))
    };
    const requestsBeingHandled = (community._challengeRequestsBeingHandled ??= new Map());
    requestsBeingHandled.set(challengeRequestIdString, requestBeingHandled);
    try {
        await handleChallengeRequestThatIsNotADuplicate(community, request, isLocalPublisher);
    } finally {
        // Only this handler's entry: a request sent again under the same id, once its exchange is over, has its own
        if (requestsBeingHandled.get(challengeRequestIdString) === requestBeingHandled)
            requestsBeingHandled.delete(challengeRequestIdString);
        markHandled();
    }
}

async function handleChallengeRequestThatIsNotADuplicate(
    community: LocalCommunity,
    request: ChallengeRequestMessageType,
    isLocalPublisher: boolean
) {
    let log = community._log;

    if (isLocalPublisher) {
        // we need to mark the challenge exchange as ongoing for local publishers and skip publishing it over pubsub
        log("handleChallengeRequest: Marking challenge exchange as ongoing for local publisher");
        community._challengeExchangesFromLocalPublishers[request.challengeRequestId.toString()] = true;
    }
    community._ongoingChallengeExchanges.set(request.challengeRequestId.toString(), true);
    let decrypted: ParsedChallengeRequestBeforeValidation | undefined;
    try {
        const requestSignatureValidation = await verifyChallengeRequest({ request, validateTimestampRange: true });
        if (!requestSignatureValidation.valid)
            throw new PKCError(getErrorCodeFromMessage(requestSignatureValidation.reason), {
                challengeRequest: omit(request, ["encrypted"])
            });

        decrypted = await parseChallengeRequest(community, request, log);
    } catch (e) {
        // A request that throws before its exchange starts must not keep the entries above until their ttl: some of
        // these throws publish no verification to release them, a bad signature costs the sender nothing, and
        // _ongoingChallengeExchanges is bounded, so the leftovers would evict exchanges that are awaiting an answer.
        community._ongoingChallengeExchanges.delete(request.challengeRequestId.toString());
        delete community._challengeExchangesFromLocalPublishers[request.challengeRequestId.toString()];
        throw e;
    }
    if (!decrypted) return;

    // One challenge exchange at a time per signed publication (issue #228). A client that gets no
    // response within its provider-switch threshold re-sends the same signed publication under a new
    // challengeRequestId while a slow automatic challenge is still deciding the first request.
    // Without this, both would pass the duplicate check (nothing is stored yet), and the second would
    // run the (expensive) challenge again and then fail at storage with ERR_DUPLICATE_COMMENT for a
    // publication that was just accepted. Instead the second waits for the first exchange to settle
    // and only then validates: stored now means an idempotent success, not stored (the first
    // exchange failed) means it runs its own exchange as a fresh attempt. The lock is taken before
    // validation so the duplicate check can never observe a row the overlapping exchange stored
    // while this request was still being validated; that would count the request as a replay of a
    // stored row and spend the author's single post-storage idempotent retry.
    const publicationSignature = decrypted.publication.signature.signature;
    // From here on this exchange logs with the publication's signature, author key and target commentCid (issues #493,
    // #539); the answer and verification handlers find the same child by challengeRequestId. See exchange-log.ts.
    log = community._log.child({
        namespace: "challenge-exchange",
        tags: challengeExchangeLogTags({ publication: decrypted.publication })
    });
    community._challengeExchangeLogs.set(request.challengeRequestId.toString(), log);
    let waitedForInFlightExchange = false;
    while (community._inFlightPublicationExchanges.has(publicationSignature)) {
        waitedForInFlightExchange = true;
        log(
            "handleChallengeRequest: Received a challenge request for a signed publication whose challenge exchange is in flight, waiting for it to settle",
            request.challengeRequestId.toString()
        );
        // The in-flight exchange bounds its own answer wait by the same ttl; this is the backstop
        // for a challenge script that never returns, so no signature can be parked forever.
        const settled = await pTimeout(community._inFlightPublicationExchanges.get(publicationSignature)!, {
            milliseconds: community._challengeExchangeTtlMs,
            fallback: () => false as const
        }).then((result) => result !== false);
        if (!settled) {
            log(
                "handleChallengeRequest: The in-flight challenge exchange did not settle within the challenge exchange ttl, proceeding with this request",
                request.challengeRequestId.toString()
            );
            break;
        }
    }
    // Registered synchronously after the wait so two waiters woken by the same settle cannot both
    // proceed: the second one sees this entry on its next loop check.
    let settleInFlightExchange!: () => void;
    const inFlightExchange = new Promise<void>((resolve) => (settleInFlightExchange = resolve));
    community._inFlightPublicationExchanges.set(publicationSignature, inFlightExchange);
    try {
        const parsed = await validatePublicationOrRespondWithFailure({
            community,
            decryptedRequestMsg: decrypted.decryptedRequestMsg,
            publication: decrypted.publication,
            countDuplicateAttempt: !waitedForInFlightExchange
        });
        if (!parsed) return;

        const challengeVerification = await runChallengeExchangeIfNeeded(community, parsed, log);
        if (!challengeVerification) return;

        await runVerificationAndStorePublication(community, parsed, challengeVerification);
    } finally {
        // Only remove our own entry: stop() clears the map, and a later start may have registered
        // a new exchange for the same signature before this one unwinds.
        if (community._inFlightPublicationExchanges.get(publicationSignature) === inFlightExchange)
            community._inFlightPublicationExchanges.delete(publicationSignature);
        settleInFlightExchange();
    }
}

export async function parseChallengeAnswerOrRespondWithFailure(
    community: LocalCommunity,
    challengeAnswer: ChallengeAnswerMessageType,
    decryptedRawString: string
) {
    let parsedJson: any;

    try {
        parsedJson = parseJsonWithPKCErrorIfFails(decryptedRawString);
    } catch (e) {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_CHALLENGE_ANSWER_IS_INVALID_JSON },
            challengeAnswer.challengeRequestId
        );
        throw e;
    }

    try {
        return parseDecryptedChallengeAnswerWithPKCErrorIfItFails(parsedJson);
    } catch (e) {
        await publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_CHALLENGE_ANSWER_IS_INVALID_SCHEMA },
            challengeAnswer.challengeRequestId
        );
        throw e;
    }
}

export async function handleChallengeAnswer(community: LocalCommunity, challengeAnswer: ChallengeAnswerMessageType) {
    if (!community._ongoingChallengeExchanges.has(challengeAnswer.challengeRequestId.toString()))
        // Respond with error to answers without challenge request
        return publishFailedChallengeVerification(
            community,
            { reason: messages.ERR_CHALLENGE_ANSWER_WITH_NO_CHALLENGE_REQUEST },
            challengeAnswer.challengeRequestId
        );
    const answerSignatureValidation = await verifyChallengeAnswer({ answer: challengeAnswer, validateTimestampRange: true });

    // Only drop the message. The challengeRequestId is public on the topic, so an answer that fails verification
    // may come from anyone, and the exchange it names belongs to whoever holds the request's key: clearing it here
    // would reject that publisher's real answer as having no request. The answer timeout still bounds the exchange.
    if (!answerSignatureValidation.valid)
        throw new PKCError(getErrorCodeFromMessage(answerSignatureValidation.reason), { challengeAnswer });

    const decryptedRawString = await decryptOrRespondWithFailure(community, challengeAnswer);

    const decryptedAnswers = await parseChallengeAnswerOrRespondWithFailure(community, challengeAnswer, decryptedRawString);

    const decryptedChallengeAnswerPubsubMessage = <DecryptedChallengeAnswerMessageType>{ ...challengeAnswer, ...decryptedAnswers };

    community.emit("challengeanswer", decryptedChallengeAnswerPubsubMessage);

    const challengeAnswerPromise = community._challengeAnswerResolveReject.get(challengeAnswer.challengeRequestId.toString());

    if (!challengeAnswerPromise)
        throw Error("The challenge answer promise is undefined, there is an issue with challenge. This is a critical error");

    challengeAnswerPromise.resolve(decryptedChallengeAnswerPubsubMessage.challengeAnswers);
}

export async function handleChallengeExchange(community: LocalCommunity, pubsubMsg: IpfsHttpClientPubsubMessage) {
    const log = community._log;

    const timeReceived = timestamp();

    const pubsubKilobyteSize = Buffer.byteLength(pubsubMsg.data) / 1000;
    if (pubsubKilobyteSize > 80) {
        log.error(
            `handleChallengeExchange: Received a pubsub message at (${timeReceived}) with size of ${pubsubKilobyteSize}. Silently dropping it`
        );
        return;
    }

    let decodedMsg: any;

    try {
        decodedMsg = cborg.decode(pubsubMsg.data);
    } catch (e) {
        log.error(`handleChallengeExchange: Failed to decode pubsub message received at (${timeReceived})`, (<Error>e).toString());
        return;
    }

    const pubsubSchemas = [
        ChallengeRequestMessageSchema.loose(),
        ChallengeMessageSchema.loose(),
        ChallengeAnswerMessageSchema.loose(),
        ChallengeVerificationMessageSchema.loose()
    ];

    let parsedPubsubMsg:
        | ChallengeRequestMessageType
        | ChallengeMessageType
        | ChallengeAnswerMessageType
        | ChallengeVerificationMessageType
        | undefined;
    for (const pubsubSchema of pubsubSchemas) {
        const parseRes = pubsubSchema.safeParse(decodedMsg);
        if (parseRes.success) {
            parsedPubsubMsg = parseRes.data;
            break;
        }
    }

    if (!parsedPubsubMsg) {
        log.error(`handleChallengeExchange: Failed to parse the schema of pubsub message received at (${timeReceived})`, decodedMsg);
        return;
    }

    if (parsedPubsubMsg.type === "CHALLENGE" || parsedPubsubMsg.type === "CHALLENGEVERIFICATION") {
        log.trace(
            `handleChallengeExchange: Received a pubsub message that is not meant to by processed by the community - ${parsedPubsubMsg.type}. Will ignore it`
        );
        return;
    } else if (parsedPubsubMsg.type === "CHALLENGEREQUEST") {
        try {
            await handleChallengeRequest(community, parsedPubsubMsg, false);
        } catch (e) {
            log.error(`handleChallengeExchange: Failed to process challenge request message received at (${timeReceived})`, e);
        }
    } else if (parsedPubsubMsg.type === "CHALLENGEANSWER") {
        try {
            await handleChallengeAnswer(community, parsedPubsubMsg);
        } catch (e) {
            log.error(`handleChallengeExchange: Failed to process challenge answer message received at (${timeReceived})`, e);
        }
    }
}
