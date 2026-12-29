import { difference, intersection, isDeepEqual, keys } from "remeda";
import type { Logger } from "@pkcprotocol/pkc-logger";
import {
    contentContainsMarkdownAudio,
    contentContainsMarkdownImages,
    contentContainsMarkdownVideos,
    getErrorCodeFromMessage,
    isLinkOfAnimatedImage,
    isLinkOfAudio,
    isLinkOfImage,
    isLinkOfMedia,
    isLinkOfVideo,
    isLinkValid,
    isStringDomain,
    findMalformedUnicodeString,
    timestamp
} from "../../../../util.js";
import { PKCError } from "../../../../pkc-error.js";
import { messages } from "../../../../errors.js";
import { AuthorReservedFields } from "../../../../schema/schema.js";
import {
    ValidationResult,
    verifyCommentEdit,
    verifyCommentModeration,
    verifyCommentPubsubMessage,
    verifyCommunityEdit,
    verifyCommunityQuery,
    verifyVote
} from "../../../../signer/signatures.js";
import { getPKCAddressFromPublicKey } from "../../../../signer/util.js";
import { verifyAuthorWalletEntry } from "../../../../signer/author-wallet-proof.js";
import { timestamp as pkcTimestamp } from "../../../../util.js";
import { getAuthorNameFromWire } from "../../../../publications/publication-author.js";
import { authorIdentityMatcherForRequest, authorNameResolveFailureReason } from "./author-identity.js";
import type { AuthorIdentityMatcher, IdentityMatchOutcome } from "./author-identity.js";
import { getCommunityNameFromWire, getCommunityPublicKeyFromWire } from "../../../../publications/publication-community.js";
import { CommentEditReservedFields } from "../../../../publications/comment-edit/schema.js";
import { CommentPubsubMessageReservedFields } from "../../../../publications/comment/schema.js";
import { crosspostChainDepthUpTo, effectiveMaxCrosspostDepth } from "../../../../publications/comment/crosspost-depth.js";
import { CommentModerationReservedFields } from "../../../../publications/comment-moderation/schema.js";
import { CommunityEditPublicationPubsubReservedFields } from "../../../../publications/community-edit/schema.js";
import {
    COMMUNITY_QUERY_ENCRYPTION_TYPE,
    CommunityQueryPublicationPubsubReservedFields
} from "../../../../publications/community-query/schema.js";
import { defaultModQueueQueryRoles } from "../../../../community/schema.js";
import { CommunityIpfsSchema } from "../../../../community/schema.js";
import { VotePubsubReservedFields } from "../../../../publications/vote/schema.js";
import type { CommentModerationPubsubMessagePublication } from "../../../../publications/comment-moderation/types.js";
import type { Flair } from "../../../../community/types.js";
import type {
    DecryptedChallengeRequestMessageType,
    PublicationFromDecryptedChallengeRequest,
    PublicationWithCommunityAuthorFromDecryptedChallengeRequest
} from "../../../../pubsub-messages/types.js";
import type { LocalCommunity } from "../local-community.js";
import { publishFailedChallengeVerification } from "./challenges.js";
import { communityIdentityPublicKey } from "./identity.js";
import { findNameNormalizationProblem } from "../../../../name-normalization.js";

export function isFlairInAllowedList(flair: Flair, allowedFlairs: Flair[]): boolean {
    return allowedFlairs.some((allowed) => isDeepEqual(allowed, flair));
}

// Does the publication's author hold one of `rolesToCheckAgainst`? Returns an outcome rather than a boolean:
// a non-match that happened because a domain role key could not be resolved carries a `nameFailure`, so the
// caller about to reject can tell the publisher the real cause instead of a generic "you are not a moderator"
// (issue #353). Role keys are key-derived addresses or domains, and either way the match is bound to the
// publication's signer, never to the claimed author.address (issue #267).
export async function matchPublicationAuthorAgainstRoles({
    community,
    rolesToCheckAgainst,
    authorIdentityMatcher
}: {
    community: LocalCommunity;
    rolesToCheckAgainst: readonly string[]; // the three built-in role names, or the roles settings.queries.modQueue names
    authorIdentityMatcher: AuthorIdentityMatcher;
}): Promise<IdentityMatchOutcome> {
    if (!community.roles) return { matched: false };
    const roleKeys = Object.keys(community.roles).filter((roleKey) => rolesToCheckAgainst.includes(community.roles![roleKey].role));
    if (roleKeys.length === 0) return { matched: false };
    return authorIdentityMatcher.matchesAnyIdentity(roleKeys);
}

export async function respondWithErrorIfSignatureOfPublicationIsInvalid(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType
): Promise<void> {
    let validity: ValidationResult;
    if (request.comment)
        validity = await verifyCommentPubsubMessage({
            comment: request.comment,
            resolveAuthorNames: community._pkc.resolveAuthorNames,
            clientsManager: community._clientsManager
        });
    else if (request.commentEdit)
        validity = await verifyCommentEdit({
            edit: request.commentEdit,
            resolveAuthorNames: community._pkc.resolveAuthorNames,
            clientsManager: community._clientsManager
        });
    else if (request.vote)
        validity = await verifyVote({
            vote: request.vote,
            resolveAuthorNames: community._pkc.resolveAuthorNames,
            clientsManager: community._clientsManager
        });
    else if (request.commentModeration)
        validity = await verifyCommentModeration({
            moderation: request.commentModeration,
            resolveAuthorNames: community._pkc.resolveAuthorNames,
            clientsManager: community._clientsManager
        });
    else if (request.communityEdit)
        validity = await verifyCommunityEdit({
            communityEdit: request.communityEdit,
            resolveAuthorNames: community._pkc.resolveAuthorNames,
            clientsManager: community._clientsManager
        });
    else if (request.communityQuery)
        validity = await verifyCommunityQuery({
            communityQuery: request.communityQuery,
            resolveAuthorNames: community._pkc.resolveAuthorNames,
            clientsManager: community._clientsManager
        });
    else throw Error("Can't detect the type of publication");

    if (!validity.valid) {
        await publishFailedChallengeVerification(community, { reason: validity.reason }, request.challengeRequestId);
        throw new PKCError(getErrorCodeFromMessage(validity.reason), { request, validity });
    }
}

// Validates wire-format fields (rejecting deprecated names, ensuring community keys/name match, timestamp range, ban status).
async function checkWireFormatAndCommunityAuthor(
    community: LocalCommunity,
    publication: PublicationFromDecryptedChallengeRequest,
    log: Logger,
    authorCommunity?: PublicationWithCommunityAuthorFromDecryptedChallengeRequest["author"]["community"]
): Promise<messages | undefined> {
    // Reject deprecated old wire format fields
    if ("subplebbitAddress" in publication) return messages.ERR_PUBLICATION_USES_DEPRECATED_SUBPLEBBIT_ADDRESS;
    // reject run time field
    if ("communityAddress" in publication) return messages.ERR_PUBLICATION_USES_DEPRECATED_COMMUNITY_ADDRESS;

    // A string with a lone surrogate verifies on receipt (cborg substitutes U+FFFD while signing and while
    // verifying) but SQLite stores it as something else, so the record the pages carry would no longer
    // hash to its cid or verify, and the community could never sign another record (issue #387).
    const malformedString = findMalformedUnicodeString(publication);
    if (malformedString !== undefined) {
        log("Rejecting publication: it contains a string that is not well-formed Unicode", JSON.stringify(malformedString));
        return messages.ERR_PUBLICATION_HAS_MALFORMED_UNICODE_STRING;
    }

    // communityPublicKey must be present and match the key this community is addressed by. A publisher
    // sets it from the address it resolved, which on a delegated community is the anchor and never the
    // minter we sign with — comparing against signer.address here would reject every remote
    // publication. See docs/protocol/delegated-ipns.md.
    const pubCommunityPublicKey = getCommunityPublicKeyFromWire(publication as Record<string, unknown>);
    if (!pubCommunityPublicKey || pubCommunityPublicKey !== communityIdentityPublicKey(community)) {
        // A publication labelled with this delegated community's own minter gets a specific rejection
        // (#257): the client reached the community but signed to the rotating serving key instead of
        // the anchor identity, which is a fixable client/TXT misconfiguration and not an unrelated key.
        if (community.anchor && pubCommunityPublicKey === community.signer.address)
            return messages.ERR_PUBLICATION_SIGNED_TO_MINTER_INSTEAD_OF_ANCHOR;
        return messages.ERR_PUBLICATION_INVALID_COMMUNITY_PUBLIC_KEY;
    }

    // communityName, if present, must match this community's address
    const pubCommunityName = getCommunityNameFromWire(publication as Record<string, unknown>);
    if (pubCommunityName && pubCommunityName !== community.address) return messages.ERR_PUBLICATION_INVALID_COMMUNITY_NAME;
    // A community with a name requires it (issue #401): the name is part of the community's identity, and a client that
    // reached the community by its key can read the name off the record it loaded before signing
    if (!pubCommunityName && isStringDomain(community.address)) return messages.ERR_PUBLICATION_MISSING_COMMUNITY_NAME;

    if (publication.timestamp < timestamp() - 5 * 60 || publication.timestamp > timestamp() + 5 * 60)
        return messages.ERR_PUBLICATION_TIMESTAMP_IS_NOT_IN_PROPER_RANGE;

    if (typeof authorCommunity?.banExpiresAt === "number" && authorCommunity.banExpiresAt > timestamp())
        return messages.ERR_AUTHOR_IS_BANNED;

    return undefined;
}

// Rejects a publication of any type whose author.wallets holds an invalid entry. An unknown entry (a signature
// type BSIP-22 does not define) is accepted and stays unproven. The community cannot strip a failing entry,
// because the author signed over `author`. Runs after the publication's own signature was verified: a proof
// counts only when the record that carries it is validly signed.
async function checkAuthorWalletProofs(publication: PublicationFromDecryptedChallengeRequest, log: Logger): Promise<string | undefined> {
    const wallets = publication.author?.wallets;
    if (!wallets) return undefined;
    const authorPublicKey = await getPKCAddressFromPublicKey(publication.signature.publicKey);
    for (const [chainTicker, entry] of Object.entries(wallets)) {
        const result = verifyAuthorWalletEntry({ entry, authorPublicKey, nowSeconds: pkcTimestamp() });
        if (result.outcome === "invalid") {
            log("checkAuthorWalletProofs: Rejecting publication: invalid author.wallets proof", chainTicker, result.reason);
            return `${messages.ERR_AUTHOR_WALLET_PROOF_IS_INVALID}. Chain ticker: ${chainTicker}. ${result.reason}`;
        }
    }
    return undefined;
}

// Author identity checks: reserved fields, name-must-be-domain, name-resolution-matches-signer.
async function checkAuthorIdentity(
    community: LocalCommunity,
    publication: PublicationFromDecryptedChallengeRequest,
    log: Logger
): Promise<messages | undefined> {
    // An author object with no fields is signed as `{}` but stored as "no author" (cleanWireAuthor), and
    // cborg encodes the two differently, so the stored record would no longer verify. pkc-js itself
    // never signs one; the wire rule is "omit author when it has no fields" (issue #387).
    if (publication.author && Object.keys(publication.author).length === 0) return messages.ERR_PUBLICATION_AUTHOR_IS_AN_EMPTY_OBJECT;

    if (publication.author && intersection(keys(publication.author), AuthorReservedFields).length > 0)
        return messages.ERR_PUBLICATION_AUTHOR_HAS_RESERVED_FIELD;

    // Reject publications with non-domain author.name — author.name must be a domain or absent
    const authorName = getAuthorNameFromWire(publication.author);
    if (authorName && !isStringDomain(authorName)) {
        log("Rejecting publication: author.name is not a domain", authorName);
        return messages.ERR_AUTHOR_NAME_MUST_BE_A_DOMAIN;
    }

    // Same rule as a community name (ERR_COMMUNITY_NAME_NOT_NORMALIZED): one author is never spelled two ways on the
    // wire. A resolver answers for the normalized spelling only, so a variant that got past this could never be
    // verified, but it must not reach the resolve either: bans and identity lists are matched on the exact name.
    // Checked before any resolve, so it costs nothing. Issues #447, #673.
    if (authorName && findNameNormalizationProblem({ name: authorName, nameResolvers: community._pkc.nameResolvers })) {
        log("Rejecting publication: author.name is not in normalized form", authorName);
        return messages.ERR_AUTHOR_NAME_NOT_NORMALIZED;
    }

    // Reject publications with author domains that can't be resolved or don't match the signer
    // Use community._clientsManager (not community._pkc) so nameResolver state changes emit on the community's clients
    if (authorName && isStringDomain(authorName) && community._pkc.resolveAuthorNames) {
        let resolvedAddress: string | null;
        try {
            ({ resolvedAuthorName: resolvedAddress } = await community._clientsManager.resolveAuthorNameIfNeeded({
                authorName,
                abortSignal: AbortSignal.timeout(community._pkc._timeouts["resolve-author-name"]),
                // Incoming pub validation: 30m staleness window is acceptable; domain transfers are rare.
                cache: { maxAge: 1800 }
            }));
        } catch (e) {
            // Four outcomes, four remedies for the publisher: fix your TXT value, use a name this community can
            // resolve, or retry once the node's resolvers recover. They used to collapse into one message. #353
            log("Rejecting publication with unresolvable author name", authorName, e instanceof PKCError ? e.code : undefined, e);
            return authorNameResolveFailureReason({ error: e });
        }
        if (resolvedAddress === null) {
            log("Rejecting publication: author name has no record", authorName);
            return authorNameResolveFailureReason({ error: null });
        }
        const signerAddress = await getPKCAddressFromPublicKey(publication.signature.publicKey);
        if (resolvedAddress !== signerAddress) {
            log("Rejecting publication: author domain resolves to different signer", authorName, resolvedAddress, signerAddress);
            return messages.ERR_AUTHOR_DOMAIN_RESOLVES_TO_DIFFERENT_SIGNER;
        }
    }
    return undefined;
}

// Parent/post lifecycle checks: comment/parent existence, mod flags (removed/deleted/locked/archived/pending/disapproved), and timestamp ordering.
async function checkParentAndPostState(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType,
    publication: PublicationFromDecryptedChallengeRequest,
    authorIdentityMatcher: AuthorIdentityMatcher
): Promise<messages | undefined> {
    if ("commentCid" in publication || "parentCid" in publication) {
        // vote or reply or commentEdit or commentModeration
        // not post though
        //@ts-expect-error
        const parentCid: string | undefined = publication.parentCid || publication.commentCid;

        if (typeof parentCid !== "string") return messages.ERR_COMMUNITY_PUBLICATION_PARENT_CID_NOT_DEFINED;

        const parent = community._dbHandler.queryComment(parentCid);
        if (!parent) return messages.ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY;

        const parentFlags = community._dbHandler.queryCommentFlagsSetByMod(parentCid);

        if (parentFlags.removed && !request.commentModeration)
            // not allowed to vote or reply under removed comments
            return messages.ERR_COMMUNITY_PUBLICATION_PARENT_HAS_BEEN_REMOVED;

        const isParentDeletedQueryRes = community._dbHandler.queryAuthorEditDeleted(parentCid);

        if (isParentDeletedQueryRes?.deleted && !request.commentModeration)
            return messages.ERR_COMMUNITY_PUBLICATION_PARENT_HAS_BEEN_DELETED; // not allowed to vote or reply under deleted comments

        const postFlags = community._dbHandler.queryCommentFlagsSetByMod(parent.postCid);

        if (postFlags.removed && !request.commentModeration) return messages.ERR_COMMUNITY_PUBLICATION_POST_HAS_BEEN_REMOVED;

        const isPostDeletedQueryRes = community._dbHandler.queryAuthorEditDeleted(parent.postCid);

        if (isPostDeletedQueryRes?.deleted && !request.commentModeration) return messages.ERR_COMMUNITY_PUBLICATION_POST_HAS_BEEN_DELETED;

        if (postFlags.locked && !request.commentModeration) {
            // A locked post is closed to regular users, not to mods. Like Reddit, owners/admins/moderators
            // can still reply to (and edit their comments under) a locked post. Voting stays disabled for
            // everyone, mods included.
            const lockBypass = request.vote
                ? { matched: false as const }
                : await matchPublicationAuthorAgainstRoles({
                      community,
                      rolesToCheckAgainst: ["owner", "admin", "moderator"],
                      authorIdentityMatcher
                  });
            if (!lockBypass.matched) {
                // A mod whose role key is a domain the node could not resolve would otherwise be told the post
                // is locked, which is true but not why they were refused.
                if (lockBypass.nameFailure) return lockBypass.nameFailure.reason;
                return messages.ERR_COMMUNITY_PUBLICATION_POST_IS_LOCKED;
            }
        }

        if (postFlags.archived && !request.commentModeration) return messages.ERR_COMMUNITY_PUBLICATION_POST_IS_ARCHIVED;

        if (parent.timestamp > publication.timestamp) return messages.ERR_COMMUNITY_COMMENT_TIMESTAMP_IS_EARLIER_THAN_PARENT;

        // if user publishes vote/reply/commentEdit under pending comment, it should fail
        if (parent.pendingApproval && !("commentModeration" in request) && !(request.commentEdit?.deleted === true))
            return messages.ERR_USER_PUBLISHED_UNDER_PENDING_COMMENT;

        const isCommentDisapproved = community._dbHandler._queryIsCommentApproved(parent);
        if (
            isCommentDisapproved &&
            !isCommentDisapproved.approved &&
            !("commentModeration" in request) &&
            !(request.commentEdit?.deleted === true)
        )
            return messages.ERR_USER_PUBLISHED_UNDER_DISAPPROVED_COMMENT;
    }
    return undefined;
}

// comment.gallery (issue #436): off unless the owner sets features.maxPostGalleryItems / maxReplyGalleryItems,
// and every item must be an https url of media whose type matches its htmlTagName. Runs on publish only, never
// when reading CommentIpfs, so a later change to the media extension list can't break published comments.
const GALLERY_HTML_TAG_NAME_BY_MIME_CATEGORY = { image: "img", video: "video", audio: "audio" } as const;

function checkCommentGallery(
    community: LocalCommunity,
    commentPublication: NonNullable<DecryptedChallengeRequestMessageType["comment"]>
): messages | undefined {
    const gallery = commentPublication.gallery;
    if (!gallery) return undefined;
    const isReply = Boolean(commentPublication.parentCid);
    const maxItems = isReply ? community.features?.maxReplyGalleryItems : community.features?.maxPostGalleryItems;
    if (!maxItems) return isReply ? messages.ERR_REPLY_GALLERY_NOT_ALLOWED : messages.ERR_POST_GALLERY_NOT_ALLOWED;
    if (gallery.length > maxItems)
        return isReply ? messages.ERR_REPLY_GALLERY_EXCEEDS_MAX_ITEMS : messages.ERR_POST_GALLERY_EXCEEDS_MAX_ITEMS;
    for (const item of gallery) {
        if (!isLinkValid(item.url) || !isLinkOfMedia(item.url)) return messages.ERR_GALLERY_ITEM_NOT_MEDIA;
        const mimeCategory = isLinkOfImage(item.url) ? "image" : isLinkOfVideo(item.url) ? "video" : "audio";
        if (item.htmlTagName !== GALLERY_HTML_TAG_NAME_BY_MIME_CATEGORY[mimeCategory])
            return messages.ERR_GALLERY_ITEM_HTML_TAG_NAME_MISMATCH;
    }
    return undefined;
}

// Comment-only validation: feature toggles (links, markdown, spoilers, nesting), flair allowlist, postCid integrity, quotedCid checks, duplicate signature.
async function checkCommentPublication(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType
): Promise<messages | undefined> {
    if (!request.comment) return undefined;
    const commentPublication = request.comment;
    if (intersection(keys(commentPublication), CommentPubsubMessageReservedFields).length > 0)
        return messages.ERR_COMMENT_HAS_RESERVED_FIELD;
    if (
        community.features?.requirePostLink &&
        !commentPublication.parentCid &&
        (!commentPublication.link || (!community.features?.requirePostLinkIsMedia && !isLinkValid(commentPublication.link)))
    )
        return messages.ERR_COMMENT_HAS_INVALID_LINK_FIELD;
    if (
        community.features?.requirePostLinkIsMedia &&
        commentPublication.link &&
        (!isLinkValid(commentPublication.link) || !isLinkOfMedia(commentPublication.link))
    )
        return messages.ERR_POST_LINK_IS_NOT_OF_MEDIA;
    if (
        community.features?.requireReplyLink &&
        commentPublication.parentCid &&
        (!commentPublication.link || (!community.features?.requireReplyLinkIsMedia && !isLinkValid(commentPublication.link)))
    )
        return messages.ERR_REPLY_HAS_INVALID_LINK_FIELD;
    if (
        community.features?.requireReplyLinkIsMedia &&
        commentPublication.parentCid &&
        commentPublication.link &&
        (!isLinkValid(commentPublication.link) || !isLinkOfMedia(commentPublication.link))
    )
        return messages.ERR_REPLY_LINK_IS_NOT_OF_MEDIA;

    const galleryError = checkCommentGallery(community, commentPublication);
    if (galleryError) return galleryError;

    if (community.features?.noMarkdownImages && commentPublication.content && contentContainsMarkdownImages(commentPublication.content))
        return messages.ERR_COMMENT_CONTENT_CONTAINS_MARKDOWN_IMAGE;

    if (community.features?.noMarkdownVideos && commentPublication.content && contentContainsMarkdownVideos(commentPublication.content))
        return messages.ERR_COMMENT_CONTENT_CONTAINS_MARKDOWN_VIDEO;

    if (community.features?.noMarkdownAudio && commentPublication.content && contentContainsMarkdownAudio(commentPublication.content))
        return messages.ERR_COMMENT_CONTENT_CONTAINS_MARKDOWN_AUDIO;

    // The media features below check the link and every gallery item. requirePostLink*, requireReplyLink* and
    // noReplyLinks above and below look at link only: a gallery doesn't satisfy them (issue #436).
    const mediaUrls = [
        ...(commentPublication.link ? [commentPublication.link] : []),
        ...(commentPublication.gallery?.map((item) => item.url) ?? [])
    ];
    const hasImage = mediaUrls.some(isLinkOfImage);
    const hasVideo = mediaUrls.some((url) => isLinkOfVideo(url) || isLinkOfAnimatedImage(url));
    const hasAudio = mediaUrls.some(isLinkOfAudio);

    // noImages - block ALL comments with image links
    if (community.features?.noImages && hasImage) return messages.ERR_COMMENT_HAS_LINK_THAT_IS_IMAGE;

    // noVideos - block ALL comments with video links (including animated images like GIF/APNG)
    if (community.features?.noVideos && hasVideo) return messages.ERR_COMMENT_HAS_LINK_THAT_IS_VIDEO;

    // noSpoilers - block ALL comments with spoiler=true
    if (community.features?.noSpoilers && commentPublication.spoiler === true) return messages.ERR_COMMENT_HAS_SPOILER_ENABLED;

    // noImageReplies - block only replies with image links
    if (community.features?.noImageReplies && commentPublication.parentCid && hasImage) return messages.ERR_REPLY_HAS_LINK_THAT_IS_IMAGE;

    // noVideoReplies - block only replies with video links (including animated images like GIF/APNG)
    if (community.features?.noVideoReplies && commentPublication.parentCid && hasVideo) return messages.ERR_REPLY_HAS_LINK_THAT_IS_VIDEO;

    // noReplyLinks - block all replies that have a link field set
    if (community.features?.noReplyLinks && commentPublication.parentCid && commentPublication.link) return messages.ERR_REPLY_HAS_LINK;

    // noAudio - block ALL comments with audio links
    if (community.features?.noAudio && hasAudio) return messages.ERR_COMMENT_HAS_LINK_THAT_IS_AUDIO;

    // noAudioReplies - block only replies with audio links
    if (community.features?.noAudioReplies && commentPublication.parentCid && hasAudio) return messages.ERR_REPLY_HAS_LINK_THAT_IS_AUDIO;

    // noSpoilerReplies - block only replies with spoiler=true
    if (community.features?.noSpoilerReplies && commentPublication.parentCid && commentPublication.spoiler === true)
        return messages.ERR_REPLY_HAS_SPOILER_ENABLED;

    // noNestedReplies - block replies with depth > 1 (replies to replies)
    if (community.features?.noNestedReplies && commentPublication.parentCid) {
        const parent = community._dbHandler.queryComment(commentPublication.parentCid);
        if (parent && parent.depth > 0) {
            return messages.ERR_NESTED_REPLIES_NOT_ALLOWED;
        }
    }

    // Post flairs validation (comment.flairs)
    if (commentPublication.flairs && commentPublication.flairs.length > 0) {
        if (!community.features?.postFlairs) {
            return messages.ERR_POST_FLAIRS_NOT_ALLOWED;
        }
        const allowedPostFlairs = community.flairs?.["post"] || [];
        for (const flair of commentPublication.flairs) {
            if (!isFlairInAllowedList(flair, allowedPostFlairs)) {
                return messages.ERR_POST_FLAIR_NOT_IN_ALLOWED_FLAIRS;
            }
        }
    }

    // requirePostFlairs - only for posts (depth=0)
    if (community.features?.requirePostFlairs && !commentPublication.parentCid) {
        if (!commentPublication.flairs || commentPublication.flairs.length === 0) {
            return messages.ERR_POST_FLAIRS_REQUIRED;
        }
    }

    // Author flairs validation (comment.author.flairs)
    if (commentPublication.author?.flairs && commentPublication.author.flairs.length > 0 && !community.features?.pseudonymityMode) {
        if (!community.features?.authorFlairs) {
            return messages.ERR_AUTHOR_FLAIRS_NOT_ALLOWED;
        }
        const allowedAuthorFlairs = community.flairs?.["author"] || [];
        for (const flair of commentPublication.author.flairs) {
            if (!isFlairInAllowedList(flair, allowedAuthorFlairs)) {
                return messages.ERR_AUTHOR_FLAIR_NOT_IN_ALLOWED_FLAIRS;
            }
        }
    }

    // requireAuthorFlairs - for all comments (posts and replies)
    if (community.features?.requireAuthorFlairs && !community.features?.pseudonymityMode) {
        if (!commentPublication.author?.flairs || commentPublication.author.flairs.length === 0) {
            return messages.ERR_AUTHOR_FLAIRS_REQUIRED;
        }
    }

    if (commentPublication.parentCid && !commentPublication.postCid) return messages.ERR_REPLY_HAS_NOT_DEFINED_POST_CID;

    if (commentPublication.parentCid) {
        // query parents, and make sure commentPublication.postCid is the final parent
        const parentsOfComment = community._dbHandler.queryParentsCids({ parentCid: commentPublication.parentCid });
        if (parentsOfComment[parentsOfComment.length - 1].cid !== commentPublication.postCid)
            return messages.ERR_REPLY_POST_CID_IS_NOT_PARENT_OF_REPLY;
    }

    // Crossposts. The community enforces tier 1 only, and tier 1 has already run as part of the
    // publication's signature verification (verifyCommentPubsubMessage). Nothing is fetched from the
    // referenced community here, so accepting a publication never depends on a third party's uptime.
    // Applies to posts and replies alike, unlike quotedCids below which is replies-only.
    if (commentPublication.crosspost) {
        if (community.features?.noCrossposts) return messages.ERR_NOT_ALLOWED_TO_PUBLISH_CROSSPOSTS;
        // features.maxCrosspostDepth tightens below the protocol cap, which the signature
        // verification above has already enforced. Clamped rather than trusted, so a community can
        // never accept a chain deeper than clients will load.
        const maxDepth = effectiveMaxCrosspostDepth(community.features?.maxCrosspostDepth);
        if (crosspostChainDepthUpTo(commentPublication, maxDepth + 1) > maxDepth)
            return messages.ERR_CROSSPOST_CHAIN_EXCEEDS_COMMUNITY_MAX_DEPTH;
    }

    // Validate quotedCids
    if (commentPublication.quotedCids && commentPublication.quotedCids.length > 0) {
        // Only replies can have quotedCids
        if (!commentPublication.parentCid) {
            return messages.ERR_POST_CANNOT_HAVE_QUOTED_CIDS;
        }

        const threadPostCid = commentPublication.postCid!; // postCid is always defined for replies

        for (const quotedCid of commentPublication.quotedCids) {
            // 1. Check existence
            const quotedComment = community._dbHandler.queryComment(quotedCid);
            if (!quotedComment) {
                return messages.ERR_QUOTED_CID_DOES_NOT_EXIST;
            }

            // 2. Check quoted comment is under the same post
            const quotedPostCid = quotedComment.depth === 0 ? quotedComment.cid : quotedComment.postCid;
            if (quotedPostCid !== threadPostCid) {
                return messages.ERR_QUOTED_CID_NOT_UNDER_POST;
            }

            // 3. Check not pending approval
            if (quotedComment.pendingApproval) {
                return messages.ERR_QUOTED_CID_IS_PENDING_APPROVAL;
            }
        }
    }

    const isCommentDuplicate = community._dbHandler.hasCommentWithSignatureEncoded(commentPublication.signature.signature);
    if (isCommentDuplicate) return messages.ERR_DUPLICATE_COMMENT;
    return undefined;
}

async function checkVotePublication(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType
): Promise<messages | undefined> {
    if (!request.vote) return undefined;
    const votePublication = request.vote;
    if (intersection(VotePubsubReservedFields, keys(votePublication)).length > 0) return messages.ERR_VOTE_HAS_RESERVED_FIELD;
    if (community.features?.noUpvotes && votePublication.vote === 1) return messages.ERR_NOT_ALLOWED_TO_PUBLISH_UPVOTES;
    if (community.features?.noDownvotes && votePublication.vote === -1) return messages.ERR_NOT_ALLOWED_TO_PUBLISH_DOWNVOTES;

    const commentToVoteOn = community._dbHandler.queryComment(request.vote.commentCid)!;

    if (community.features?.noPostDownvotes && commentToVoteOn!.depth === 0 && votePublication.vote === -1)
        return messages.ERR_NOT_ALLOWED_TO_PUBLISH_POST_DOWNVOTES;
    if (community.features?.noPostUpvotes && commentToVoteOn!.depth === 0 && votePublication.vote === 1)
        return messages.ERR_NOT_ALLOWED_TO_PUBLISH_POST_UPVOTES;

    if (community.features?.noReplyDownvotes && commentToVoteOn!.depth > 0 && votePublication.vote === -1)
        return messages.ERR_NOT_ALLOWED_TO_PUBLISH_REPLY_DOWNVOTES;
    if (community.features?.noReplyUpvotes && commentToVoteOn!.depth > 0 && votePublication.vote === 1)
        return messages.ERR_NOT_ALLOWED_TO_PUBLISH_REPLY_UPVOTES;

    const voteAuthorSignerAddress = await getPKCAddressFromPublicKey(votePublication.signature.publicKey);
    const previousVote = community._dbHandler.queryVote(commentToVoteOn!.cid, voteAuthorSignerAddress);
    if (!previousVote && votePublication.vote === 0) return messages.ERR_THERE_IS_NO_PREVIOUS_VOTE_TO_CANCEL;
    return undefined;
}

async function checkCommentModerationPublication(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType,
    authorIdentityMatcher: AuthorIdentityMatcher
): Promise<messages | undefined> {
    if (!request.commentModeration) return undefined;
    const commentModerationPublication = request.commentModeration;
    if (intersection(CommentModerationReservedFields, keys(commentModerationPublication)).length > 0)
        return messages.ERR_COMMENT_MODERATION_HAS_RESERVED_FIELD;

    const modMatch = await matchPublicationAuthorAgainstRoles({
        community,
        rolesToCheckAgainst: ["owner", "moderator", "admin"],
        authorIdentityMatcher
    });
    const isAuthorMod = modMatch.matched;

    if (!isAuthorMod) {
        if (modMatch.nameFailure) return modMatch.nameFailure.reason;
        return messages.ERR_COMMENT_MODERATION_ATTEMPTED_WITHOUT_BEING_MODERATOR;
    }

    const commentToBeEdited = community._dbHandler.queryComment(commentModerationPublication.commentCid); // We assume commentToBeEdited to be defined because we already tested for its existence above
    if (!commentToBeEdited) return messages.ERR_COMMENT_MODERATION_NO_COMMENT_TO_EDIT;

    if (isAuthorMod && commentModerationPublication.commentModeration.locked && commentToBeEdited.depth !== 0)
        return messages.ERR_COMMUNITY_COMMENT_MOD_CAN_NOT_LOCK_REPLY;
    // Only newly archiving a post is blocked. A post archived before noArchive was set can still be unarchived,
    // and clients that resend its current archived: true alongside other mod changes aren't rejected
    if (
        community.features?.noArchive &&
        commentModerationPublication.commentModeration.archived === true &&
        !community._dbHandler.queryCommentFlagsSetByMod(commentToBeEdited.cid).archived
    )
        return messages.ERR_NOT_ALLOWED_TO_ARCHIVE_POSTS;
    if (isAuthorMod && commentModerationPublication.commentModeration.archived && commentToBeEdited.depth !== 0)
        return messages.ERR_COMMUNITY_COMMENT_MOD_CAN_NOT_ARCHIVE_REPLY;
    const commentModInDb = community._dbHandler.hasCommentModerationWithSignatureEncoded(commentModerationPublication.signature.signature);
    if (commentModInDb) return messages.ERR_DUPLICATE_COMMENT_MODERATION;
    if ("approved" in commentModerationPublication.commentModeration && !commentToBeEdited.pendingApproval)
        return messages.ERR_MOD_ATTEMPTING_TO_APPROVE_OR_DISAPPROVE_COMMENT_THAT_IS_NOT_PENDING;
    return undefined;
}

async function checkCommunityEditPublication(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType,
    authorIdentityMatcher: AuthorIdentityMatcher
): Promise<messages | undefined> {
    if (!request.communityEdit) return undefined;
    const communityEdit = request.communityEdit;
    if (intersection(CommunityEditPublicationPubsubReservedFields, keys(communityEdit)).length > 0)
        return messages.ERR_COMMUNITY_EDIT_HAS_RESERVED_FIELD;

    // name is the current wire field for the community domain; address is only the backward-compat alias that
    // editing.ts rewrites into name before applying the edit, so both must stay owner-only (#373)
    if (communityEdit.communityEdit.roles || communityEdit.communityEdit.address || communityEdit.communityEdit.name) {
        const ownerMatch = await matchPublicationAuthorAgainstRoles({ community, rolesToCheckAgainst: ["owner"], authorIdentityMatcher });
        if (!ownerMatch.matched) {
            if (ownerMatch.nameFailure) return ownerMatch.nameFailure.reason;
            return messages.ERR_COMMUNITY_EDIT_ATTEMPTED_TO_MODIFY_OWNER_EXCLUSIVE_PROPS;
        }
    }

    const ownerOrAdminMatch = await matchPublicationAuthorAgainstRoles({
        community,
        rolesToCheckAgainst: ["owner", "admin"],
        authorIdentityMatcher
    });
    if (!ownerOrAdminMatch.matched) {
        if (ownerOrAdminMatch.nameFailure) return ownerOrAdminMatch.nameFailure.reason;
        return messages.ERR_COMMUNITY_EDIT_ATTEMPTED_TO_MODIFY_COMMUNITY_WITHOUT_BEING_OWNER_OR_ADMIN;
    }

    const allowedCommunityEditKeys = [...keys(CommunityIpfsSchema.shape), "address"] as string[];
    if (difference(keys(communityEdit.communityEdit), allowedCommunityEditKeys).length > 0) {
        // should only be allowed to modify public props from CommunityIpfs
        // shouldn't be able to modify settings for example
        return messages.ERR_COMMUNITY_EDIT_ATTEMPTED_TO_NON_PUBLIC_PROPS;
    }
    return undefined;
}

// Whether the mod queue is private. settings.modQueue.visibility says so, and creation, every edit and the v54
// migration store it. Settings that still lack it read as private, so a path that drops it never publishes the queue.
// The exception is a community without a challenge exchange: it cannot answer a query, so its mod queue is public
export function modQueueVisibility(settings: LocalCommunity["settings"]): "private" | "public" {
    return settings?.modQueue?.visibility ?? (settings?.disablePubsubChallengeExchange ? "public" : "private");
}

// The roles that may read the private mod queue: settings.queries.modQueue.roles, every role when it names none.
// undefined when the mod queue is public, in which case the community does not answer the query at all
export function modQueueQueryRoles(community: LocalCommunity): string[] | undefined {
    if (modQueueVisibility(community.settings) === "public") return undefined;
    return community.settings?.queries?.modQueue?.roles ?? [...defaultModQueueQueryRoles];
}

// A query this community does not answer, or one its signer has no role for, is refused with a reason that names it
// (issue #717). It runs here, before any challenge, so a stranger costs the community one signature check
async function checkCommunityQueryPublication(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType,
    authorIdentityMatcher: AuthorIdentityMatcher
): Promise<string | undefined> {
    if (!request.communityQuery) return undefined;
    const communityQuery = request.communityQuery;
    if (intersection(CommunityQueryPublicationPubsubReservedFields, keys(communityQuery)).length > 0)
        return messages.ERR_COMMUNITY_QUERY_HAS_RESERVED_FIELD;

    // The answer can only be encrypted the one way this community has
    if (communityQuery.encryption.type !== COMMUNITY_QUERY_ENCRYPTION_TYPE)
        return `${messages.ERR_COMMUNITY_QUERY_ENCRYPTION_TYPE_IS_NOT_SUPPORTED}: ${communityQuery.encryption.type}`;

    const queryName = communityQuery.query.name;
    const rolesAllowedToAsk = queryName === "modQueue" ? modQueueQueryRoles(community) : undefined;
    if (!rolesAllowedToAsk) return `${messages.ERR_COMMUNITY_QUERY_NAME_IS_NOT_SUPPORTED}: ${queryName}`;
    const roleMatch = await matchPublicationAuthorAgainstRoles({
        community,
        rolesToCheckAgainst: rolesAllowedToAsk,
        authorIdentityMatcher
    });
    if (!roleMatch.matched) {
        if (roleMatch.nameFailure) return roleMatch.nameFailure.reason;
        return `${messages.ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE}: ${queryName}`;
    }
    return undefined;
}

async function checkCommentEditPublication(
    community: LocalCommunity,
    request: DecryptedChallengeRequestMessageType
): Promise<messages | undefined> {
    if (!request.commentEdit) return undefined;
    const commentEditPublication = request.commentEdit;
    if (intersection(CommentEditReservedFields, keys(commentEditPublication)).length > 0)
        return messages.ERR_COMMENT_EDIT_HAS_RESERVED_FIELD;

    const commentToBeEdited = community._dbHandler.queryComment(commentEditPublication.commentCid); // We assume commentToBeEdited to be defined because we already tested for its existence above
    if (!commentToBeEdited) return messages.ERR_COMMENT_EDIT_NO_COMMENT_TO_EDIT;

    const commentEditInDb = community._dbHandler.hasCommentEditWithSignatureEncoded(commentEditPublication.signature.signature);
    if (commentEditInDb) return messages.ERR_DUPLICATE_COMMENT_EDIT;

    const aliasSignerOfComment = community._dbHandler.queryPseudonymityAliasByCommentCid(commentToBeEdited.cid);
    if (aliasSignerOfComment) {
        const editSignedByOriginalAuthor = commentEditPublication.signature.publicKey === aliasSignerOfComment.originalAuthorPublicKey;
        if (!editSignedByOriginalAuthor) return messages.ERR_COMMENT_EDIT_CAN_NOT_EDIT_COMMENT_IF_NOT_ORIGINAL_AUTHOR;
    } else {
        const editSignedByOriginalAuthor = commentEditPublication.signature.publicKey === commentToBeEdited.signature.publicKey;

        if (!editSignedByOriginalAuthor) return messages.ERR_COMMENT_EDIT_CAN_NOT_EDIT_COMMENT_IF_NOT_ORIGINAL_AUTHOR;
    }

    // Validate markdown content restrictions for comment edits
    if (
        community.features?.noMarkdownImages &&
        commentEditPublication.content &&
        contentContainsMarkdownImages(commentEditPublication.content)
    )
        return messages.ERR_COMMENT_CONTENT_CONTAINS_MARKDOWN_IMAGE;

    if (
        community.features?.noMarkdownVideos &&
        commentEditPublication.content &&
        contentContainsMarkdownVideos(commentEditPublication.content)
    )
        return messages.ERR_COMMENT_CONTENT_CONTAINS_MARKDOWN_VIDEO;

    if (
        community.features?.noMarkdownAudio &&
        commentEditPublication.content &&
        contentContainsMarkdownAudio(commentEditPublication.content)
    )
        return messages.ERR_COMMENT_CONTENT_CONTAINS_MARKDOWN_AUDIO;

    // noSpoilers - block ALL comment edits that set spoiler=true
    if (community.features?.noSpoilers && commentEditPublication.spoiler === true) return messages.ERR_COMMENT_HAS_SPOILER_ENABLED;

    // noSpoilerReplies - block only reply edits that set spoiler=true
    if (community.features?.noSpoilerReplies && commentToBeEdited.depth > 0 && commentEditPublication.spoiler === true)
        return messages.ERR_REPLY_HAS_SPOILER_ENABLED;

    // Post flairs validation for comment edits
    if (commentEditPublication.flairs && commentEditPublication.flairs.length > 0) {
        if (!community.features?.postFlairs) {
            return messages.ERR_POST_FLAIRS_NOT_ALLOWED;
        }
        const allowedPostFlairs = community.flairs?.["post"] || [];
        for (const flair of commentEditPublication.flairs) {
            if (!isFlairInAllowedList(flair, allowedPostFlairs)) {
                return messages.ERR_POST_FLAIR_NOT_IN_ALLOWED_FLAIRS;
            }
        }
    }
    return undefined;
}

export async function checkPublicationValidity({
    community,
    request,
    publication,
    authorCommunity,
    authorIdentityMatcher: sharedAuthorIdentityMatcher
}: {
    community: LocalCommunity;
    request: DecryptedChallengeRequestMessageType;
    publication: PublicationFromDecryptedChallengeRequest;
    authorCommunity?: PublicationWithCommunityAuthorFromDecryptedChallengeRequest["author"]["community"];
    // Built once per challenge request and shared with the excludes and the challenges, so this publication's
    // author name is resolved at most once (it is a maxAge 0 network resolve) and any failure to resolve it is
    // recorded in one place. Scoped to the request, and within it to the phase before the challenge answer
    // round-trip: everything on the far side of that wait gets a matcher rebuilt in getChallengeVerification,
    // because an author may take up to the exchange ttl to answer and a TXT record repointed in that window
    // must not still read as theirs. `community.roles` is re-read on every call, so a revoked role is never
    // stale here; only the name-to-key binding is memoised. Optional so a caller that has no request scope
    // still works; omitting it only costs a second resolve. See issues #353 and #354.
    authorIdentityMatcher?: AuthorIdentityMatcher;
}): Promise<string | undefined> {
    const authorIdentityMatcher = sharedAuthorIdentityMatcher ?? authorIdentityMatcherForRequest({ community, request });
    const log = community._log;

    const wireResult = await checkWireFormatAndCommunityAuthor(community, publication, log, authorCommunity);
    if (wireResult) return wireResult;

    const authorResult = await checkAuthorIdentity(community, publication, log);
    if (authorResult) return authorResult;

    const walletProofResult = await checkAuthorWalletProofs(publication, log);
    if (walletProofResult) return walletProofResult;

    const parentResult = await checkParentAndPostState(community, request, publication, authorIdentityMatcher);
    if (parentResult) return parentResult;

    // Reject publications if their size is over 40kb
    const publicationKilobyteSize = Buffer.byteLength(JSON.stringify(publication)) / 1000;
    if (publicationKilobyteSize > 40) return messages.ERR_REQUEST_PUBLICATION_OVER_ALLOWED_SIZE;

    const commentResult = await checkCommentPublication(community, request);
    if (commentResult) return commentResult;

    const voteResult = await checkVotePublication(community, request);
    if (voteResult) return voteResult;

    const modResult = await checkCommentModerationPublication(community, request, authorIdentityMatcher);
    if (modResult) return modResult;

    const communityEditResult = await checkCommunityEditPublication(community, request, authorIdentityMatcher);
    if (communityEditResult) return communityEditResult;

    const communityQueryResult = await checkCommunityQueryPublication(community, request, authorIdentityMatcher);
    if (communityQueryResult) return communityQueryResult;

    const commentEditResult = await checkCommentEditPublication(community, request);
    if (commentEditResult) return commentEditResult;

    return undefined;
}
