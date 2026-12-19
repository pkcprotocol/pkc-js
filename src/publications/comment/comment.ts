import retry, { RetryOperation } from "retry";
import type { Logger } from "@pkcprotocol/pkc-logger";
import {
    createAbortError,
    deepMergeRuntimeFields,
    hideClassPrivateProps,
    ipnsNameToIpnsOverPubsubTopic,
    isAbortError,
    isIpns,
    raceAgainstAbort,
    retryKuboIpfsAdd,
    shortifyCid
} from "../../util.js";
import Publication from "../publication.js";
import { getCommunityAddressFromRecord, getCommunityPublicKeyFromWire, getCommunityNameFromWire } from "../publication-community.js";
import type { DecryptedChallengeVerification } from "../../pubsub-messages/types.js";
import type { AuthorWithOptionalCommentUpdateJson, PublicationTypeName } from "../../types.js";

import type { RepliesPagesTypeIpfs } from "../../pages/types.js";
import { PKC } from "../../pkc/pkc.js";
import { signComment, verifyCommentIpfs, verifyCommentPubsubMessage, verifyCommentUpdate } from "../../signer/signatures.js";
import assert from "assert";
import { FailedToFetchCommentIpfsFromGatewaysError, PKCError } from "../../pkc-error.js";
import { difference, isDeepEqual, keys, omit, pick } from "remeda";
import { calculateIpfsCid as calculateIpfsHash } from "../../ipfs-cid.js";

import type {
    CommentIpfsType,
    CommentIpfsWithCidPostCidDefined,
    CommentPubsubMessagePublication,
    CommentRawField,
    CommentRpcErrorToTransmit,
    CommentState,
    CommentUpdateForChallengeVerification,
    CommentUpdateType,
    CommentUpdatingState,
    CommentWithinRepliesPostsPageJson,
    CommentOptionsToSign,
    CreateCommentOptions,
    CrosspostRuntime,
    RpcCommentResultType,
    RpcCommentUpdateResultType
} from "./types.js";
import { applyNameResolvedCacheToCrosspost, cloneCrosspostForRuntime, collectCrosspostAuthorsToResolve } from "./crosspost-runtime.js";
import { RepliesPages } from "../../pages/pages.js";
import { findCommentInPageInstanceRecursively, parseRawPages } from "../../pages/util.js";
import { CommentIpfsSchema, CommentUpdateForChallengeVerificationSchema, CommentUpdateSchema } from "./schema.js";
import { parseRpcCommentEventWithPKCErrorIfItFails, parseRpcCommentUpdateEventWithPKCErrorIfItFails } from "../../schema/schema-util.js";
import { assignUnknownProps, mergeAuthorProps } from "../../unknown-props.js";
import type { SignerType } from "../../signer/types.js";
import type { CreatePublicationOptions } from "../../types.js";
import { CommentClientsManager } from "./comment-client-manager.js";
import type { CommunityIpfsType } from "../../community/types.js";
import { CID } from "multiformats/cid"; // re-sourced from kubo-rpc-client (identical class) to keep kubo off the eager import path
import type { PublicationEventArgs, PublicationEvents } from "../types.js";
import { getAuthorNameFromRuntime } from "../publication-author.js";
import { sha256 } from "js-sha256";
import {
    detachRpcStartup,
    joinRpcStartup,
    startRpcUpdate,
    findStartedCommunity,
    findUpdatingComment,
    findUpdatingCommunity,
    listStartedCommunities,
    listUpdatingComments,
    listUpdatingCommunities,
    refreshTrackedCommentAliases,
    trackUpdatingComment,
    untrackUpdatingComment
} from "../../pkc/tracked-instance-registry-util.js";

// Only the initial attachment, never record/page fetches. Each sibling still attaches its
// own listeners to the tracked parent and releases them independently.
const parentStarts = new WeakMap<PKC, Map<string, Promise<void>>>();

export class Comment
    extends Publication
    implements
        Partial<CommentUpdateForChallengeVerification>,
        CommentPubsubMessagePublication,
        Partial<CommentIpfsWithCidPostCidDefined>,
        Partial<Omit<CommentUpdateType, "replies">>
{
    // Only Comment props
    shortCid?: CommentWithinRepliesPostsPageJson["shortCid"];

    override clients!: CommentClientsManager["clients"];
    override author!: AuthorWithOptionalCommentUpdateJson;
    // public (CommentType)
    title?: CommentPubsubMessagePublication["title"];
    link?: CommentPubsubMessagePublication["link"];
    linkWidth?: CommentPubsubMessagePublication["linkWidth"];
    linkHeight?: CommentPubsubMessagePublication["linkHeight"];
    thumbnailUrl?: CommentIpfsType["thumbnailUrl"];
    thumbnailUrlWidth?: CommentIpfsType["thumbnailUrlWidth"];
    thumbnailUrlHeight?: CommentIpfsType["thumbnailUrlHeight"];
    cid?: CommentIpfsWithCidPostCidDefined["cid"];
    parentCid?: CommentIpfsType["parentCid"];
    quotedCids?: CommentPubsubMessagePublication["quotedCids"];
    // A copy of the wire record, not the wire record itself: author.nameResolved is written into it,
    // and crosspost.cid hashes the embedded record whole. raw.comment.crosspost stays untouched.
    crosspost?: CrosspostRuntime;
    content?: CommentPubsubMessagePublication["content"];
    // Props that get defined after challengeverification
    previousCid?: CommentIpfsType["previousCid"];
    depth?: CommentIpfsType["depth"];
    postCid?: CommentIpfsType["postCid"];
    pseudonymityMode?: CommentIpfsType["pseudonymityMode"];
    linkHtmlTagName?: CommentPubsubMessagePublication["linkHtmlTagName"];
    gallery?: CommentPubsubMessagePublication["gallery"];

    // CommentEdit and CommentUpdate props
    upvoteCount?: CommentUpdateType["upvoteCount"];
    downvoteCount?: CommentUpdateType["downvoteCount"];
    replyCount?: CommentUpdateType["replyCount"];
    childCount?: CommentUpdateType["childCount"];
    updatedAt?: CommentUpdateType["updatedAt"];
    replies!: RepliesPages;
    edit?: CommentUpdateType["edit"];
    flairs?: CommentPubsubMessagePublication["flairs"];
    deleted?: CommentWithinRepliesPostsPageJson["deleted"];
    spoiler?: CommentIpfsType["spoiler"];
    nsfw?: CommentIpfsType["nsfw"];
    pinned?: CommentUpdateType["pinned"];
    locked?: CommentUpdateType["locked"];
    archived?: CommentUpdateType["archived"];
    removed?: CommentUpdateType["removed"];
    reason?: CommentUpdateType["reason"];
    authorBanExpiresAt?: CommentUpdateType["authorBanExpiresAt"];
    lastChildCid?: CommentUpdateType["lastChildCid"];
    lastReplyTimestamp?: CommentUpdateType["lastReplyTimestamp"];
    pendingApproval?: CommentUpdateForChallengeVerification["pendingApproval"];
    approved?: CommentUpdateType["approved"];
    number?: CommentUpdateType["number"];
    postNumber?: CommentUpdateType["postNumber"];

    override signature!: CommentPubsubMessagePublication["signature"];
    // updating states
    override state!: CommentState;
    private _updatingState!: CommentUpdatingState;

    // private
    override raw: CommentRawField = {};
    _commentUpdateIpfsPath?: string = undefined; // its IPFS path derived from community.postUpdates.
    _invalidCommentUpdateMfsPaths: Set<string> = new Set<string>();
    // The postUpdates file this comment last fetched and judged: its path, and its cid when one could be resolved. A
    // file is content-addressed, so the same path or the same cid is the same CommentUpdate, and a bucket folder that
    // changed only for other posts' activity costs this comment no fetch (issue #312).
    _lastJudgedPostUpdate?: { path: string; cid: string | undefined } = undefined;
    private _commentIpfsloadingOperation?: RetryOperation = undefined;
    override _clientsManager!: CommentClientsManager;
    private _updateRpcSubscriptionId?: number = undefined;
    private _stopAbortController?: AbortController = undefined;
    override challengeRequest?: CreateCommentOptions["challengeRequest"];

    private _communityForUpdating?: CommentClientsManager["_communityForUpdating"];

    private _postForUpdating?: CommentClientsManager["_postForUpdating"];

    _numOfListenersForUpdatingInstance = 0;
    // Bumped by update() and stop(). The start-up of an update awaits pkc.createComment() for the shared instance, or the
    // RPC commentUpdateSubscribe, and compares it afterwards: once a stop() ran, that start-up is stale and must not
    // track, mirror, start or subscribe anything. `state` alone cannot tell, because a new update() sets it to "updating" again
    private _updateAttempt = 0;

    _updatingCommentInstance?: { comment: Comment } & Pick<PublicationEvents, "error" | "updatingstatechange" | "update" | "statechange"> =
        undefined; // the comment instance we're mirroing
    constructor(pkc: PKC) {
        super(pkc);
        this._setUpdatingStateWithEmissionIfNewState("stopped");
        // these functions might get separated from their `this` when used
        this.publish = this.publish.bind(this);
        this.update = this.update.bind(this);
        this.stop = this.stop.bind(this);

        this.replies = new RepliesPages({
            pages: {},
            pageCids: {},
            pkc: this._pkc,
            community: { publicKey: this.communityPublicKey, name: this.communityName },
            parentComment: this,
            log: this._log.child({ namespace: "replies" })
        });

        hideClassPrivateProps(this);
    }

    protected override _logNamespace(): string {
        return "pkc-js:comment";
    }

    protected override _logTags(): Record<string, string | undefined> {
        return { ...super._logTags(), cid: this.cid };
    }

    override _initClients() {
        this._clientsManager = new CommentClientsManager(this);
        this.clients = this._clientsManager.clients;
    }

    _createStopAbortController() {
        if (!this._stopAbortController || this._stopAbortController.signal.aborted) this._stopAbortController = new AbortController();
        return this._stopAbortController;
    }

    _getStopAbortSignal(): AbortSignal | undefined {
        return this._stopAbortController?.signal;
    }

    _isStopAbortRequested() {
        return Boolean(this._stopAbortController?.signal.aborted);
    }

    _abortStopOperations(reason: string) {
        if (!this._stopAbortController || this._stopAbortController.signal.aborted) return;
        this._stopAbortController.abort(createAbortError(reason));
    }

    _clearStopAbortController() {
        this._stopAbortController = undefined;
    }

    override _initUnsignedLocalProps<
        T extends {
            signer: SignerType;
            communityAddress: string;
            timestamp: number;
            protocolVersion: string;
            author?: Record<string, unknown>;
        }
    >(opts: { unsignedOptions: T; challengeRequest?: CreatePublicationOptions["challengeRequest"] }) {
        super._initUnsignedLocalProps(opts);
        const o = opts.unsignedOptions as unknown as CommentOptionsToSign;
        this.title = o.title;
        this.content = o.content;
        this.parentCid = o.parentCid;
        this.link = o.link;
        this.linkWidth = o.linkWidth;
        this.linkHeight = o.linkHeight;
        this.linkHtmlTagName = o.linkHtmlTagName;
        this.spoiler = o.spoiler;
        this.nsfw = o.nsfw;
        this.flairs = o.flairs;
        this.quotedCids = o.quotedCids;
        this.gallery = o.gallery;
        this.crosspost = o.crosspost ? cloneCrosspostForRuntime(o.crosspost, this._log) : undefined;
    }

    _initLocalProps(props: {
        comment: CommentPubsubMessagePublication;
        signer?: SignerType;
        challengeRequest?: CreateCommentOptions["challengeRequest"];
    }) {
        this._initPubsubMessageProps(props.comment);
        this.challengeRequest = props.challengeRequest;
        this.signer = props.signer;
        this._refreshLogTags();
    }

    protected override async _signPublicationOptionsToPublish(
        cleanedPublication: unknown
    ): Promise<CommentPubsubMessagePublication["signature"]> {
        return signComment({ comment: cleanedPublication as CommentOptionsToSign, pkc: this._pkc, log: this._log });
    }

    _initPubsubMessageProps(props: CommentPubsubMessagePublication) {
        this.raw.pubsubMessageToPublish = props;
        this._initProps(props);
    }

    _initIpfsProps(props: CommentIpfsType) {
        const log = this._log;
        // we're loading remote CommentIpfs
        this.raw.comment = props;
        this._initProps(props);

        const unknownProps = difference(keys(props), keys(CommentIpfsSchema.shape));
        if (unknownProps.length > 0) {
            log(
                `_initIpfsProps: Found unknown props on loaded CommentIpfs (cid: ${this.cid})`,
                pick(props, unknownProps),
                "Will set them on the Comment instance"
            );
            const { skipped } = assignUnknownProps({ target: this, record: props, knownKeys: keys(CommentIpfsSchema.shape) });
            if (skipped.length > 0)
                log.error(
                    `_initIpfsProps: Refused unknown props of CommentIpfs (cid: ${this.cid}) that collide with the instance`,
                    skipped
                );
        }
        this._setAuthorNameResolvedFromCache();
    }

    private _setAuthorNameResolvedFromCache() {
        // The embedded author of a crosspost is a different identity signed by a different key, so it
        // gets its own lookup. Applied at every chain level, since reading a cached verdict is free;
        // what is bounded is which levels get a resolution *triggered* for them, in
        // _resolveAuthorNamesInBackground. See docs/protocol/crossposts.md.
        if (this.crosspost) applyNameResolvedCacheToCrosspost({ crosspost: this.crosspost, cache: this._pkc._memCaches.nameResolvedCache });

        const domain = getAuthorNameFromRuntime(this.author);
        if (!domain) return; // no domain → nameResolved stays undefined
        const cached = this._pkc._memCaches.nameResolvedCache.get(sha256(domain + this.signature.publicKey));
        if (typeof cached === "boolean") this.author.nameResolved = cached;
    }

    private _copyNameResolvedFromComment(sourceComment?: Pick<Comment, "author">) {
        if (typeof sourceComment?.author?.nameResolved === "boolean") this.author.nameResolved = sourceComment.author.nameResolved;
    }

    _resolveAuthorNamesInBackground() {
        if (!this._pkc.resolveAuthorNames) return;

        // Collect comment's own author whatever this instance currently holds. Not gated on the field: this
        // instance keeps its verdict for as long as it lives, and both verdicts lapse out of nameResolvedCache
        // (a `false` quickly, a `true` after the hour its persistent record is trusted for), so a gate on the
        // field would keep a lapsed verdict out of the cache's reach forever. The cache is what decides:
        // resolveAuthorNamesInBackground skips every entry it still holds, so asking costs nothing while a
        // verdict stands. Issue #353.
        const domain = getAuthorNameFromRuntime(this.author);
        const ownAuthor = domain ? [{ authorName: domain, signaturePublicKey: this.signature.publicKey }] : [];

        // Collect page comment authors from replies that still need resolution
        const replyAuthors: Array<{ authorName: string; signaturePublicKey: string }> = [];
        if (this.replies?.pages) {
            for (const page of Object.values(this.replies.pages)) {
                if (!page) continue;
                for (const comment of page.comments) {
                    const commentDomain = getAuthorNameFromRuntime(comment.author);
                    if (commentDomain) replyAuthors.push({ authorName: commentDomain, signaturePublicKey: comment.signature.publicKey });
                }
            }
        }

        // The authors of the comments this one reposts, every level of the chain. Each is a different
        // identity signed by a different key, and an unresolved name there is exactly as
        // impersonatable as an unresolved name here, which is the whole reason this is collected.
        // Bounded by MAX_CROSSPOST_DEPTH and batched with the rest: see collectCrosspostAuthorsToResolve.
        const crosspostAuthors = this.crosspost ? collectCrosspostAuthorsToResolve({ crosspost: this.crosspost }) : [];

        if (ownAuthor.length === 0 && replyAuthors.length === 0 && crosspostAuthors.length === 0) return;

        const onResolved = () => {
            const crosspostChanged = this.crosspost
                ? applyNameResolvedCacheToCrosspost({ crosspost: this.crosspost, cache: this._pkc._memCaches.nameResolvedCache })
                : false;
            // Read now, not when this call asked: the verdict may already be on the author through a path that
            // emitted update for it (a mirror copying it from the updating instance that heard it first, a
            // CommentUpdate, this comment's other batch), and that update is the one for this verdict.
            const previousNameResolved = this.author.nameResolved;
            this._setAuthorNameResolvedFromCache();
            if (this.replies?.pages) {
                for (const page of Object.values(this.replies.pages)) {
                    if (page) this.replies._applyNameResolvedCacheToPage(page);
                }
            }
            // Only emit update if something this comment renders changed: its own author, or the
            // embedded author a client would show as "originally by".
            if (this.author.nameResolved !== previousNameResolved || crosspostChanged) {
                this.emit("update", this);
            }
        };
        const abortSignal = this._getStopAbortSignal();

        // Resolve comment's own author through this._clientsManager (triggers state changes on the comment)
        if (ownAuthor.length > 0) {
            this._clientsManager.resolveAuthorNamesInBackground({ authors: ownAuthor, onResolved, abortSignal });
        }
        // Resolve reply page and embedded crosspost authors through pkc-level manager (no state
        // changes on this comment: neither identity is this comment's author)
        if (replyAuthors.length > 0 || crosspostAuthors.length > 0) {
            this._pkc._clientsManager.resolveAuthorNamesInBackground({
                authors: [...replyAuthors, ...crosspostAuthors],
                onResolved,
                abortSignal
            });
        }
    }

    _initProps(props: CommentIpfsType | CommentPubsubMessagePublication) {
        // Initializing CommentPubsubMessage
        super._initBaseRemoteProps(props);
        this.content = props.content;
        this.flairs = props.flairs;
        this.link = props.link;
        this.linkHeight = props.linkHeight;
        this.linkWidth = props.linkWidth;
        this.parentCid = props.parentCid;
        this.spoiler = props.spoiler;
        this.nsfw = props.nsfw;
        this.title = props.title;
        this.linkHtmlTagName = props.linkHtmlTagName;
        this.quotedCids = props.quotedCids;
        this.gallery = props.gallery;
        this.crosspost = props.crosspost ? cloneCrosspostForRuntime(props.crosspost, this._log) : undefined;
        // Initializing Comment Ipfs props
        if ("depth" in props && typeof props.depth === "number") {
            this.depth = props.depth;
            const postCid = props.postCid ? props.postCid : this.cid && this.depth === 0 ? this.cid : undefined;
            if (!postCid) throw Error("There is no way to set comment.postCid");
            this.postCid = postCid;
            this.previousCid = props.previousCid;
            this.thumbnailUrl = props.thumbnailUrl;
            this.thumbnailUrlHeight = props.thumbnailUrlHeight;
            this.thumbnailUrlWidth = props.thumbnailUrlWidth;
            this.pseudonymityMode = props.pseudonymityMode;
        }
    }

    _initCommentUpdate(props: CommentUpdateType | CommentWithinRepliesPostsPageJson, community?: Pick<CommunityIpfsType, "signature">) {
        const log = this._log;
        if ("depth" in props) {
            // CommentWithinPageJson — no extra setup needed
        } else {
            // CommentUpdate
            this.raw.commentUpdate = props;

            const unknownProps = difference(keys(props), keys(CommentUpdateSchema.shape));
            if (unknownProps.length > 0) {
                log("_initCommentUpdate: Found unknown props on CommentUpdate record", unknownProps, "Will set them on Comment instance");
                const { skipped } = assignUnknownProps({ target: this, record: props, knownKeys: keys(CommentUpdateSchema.shape) });
                if (skipped.length > 0)
                    log.error("_initCommentUpdate: Refused unknown props of CommentUpdate that collide with the instance", skipped);
            }
        }

        this.upvoteCount = props.upvoteCount;
        this.downvoteCount = props.downvoteCount;
        this.replyCount = props.replyCount;
        this.childCount = props.childCount;
        this.updatedAt = props.updatedAt;
        this.deleted = props.edit?.deleted;
        this.pinned = props.pinned;
        this.locked = props.locked;
        this.archived = props.archived;
        this.removed = props.removed;
        this.reason = props.reason;
        this.authorBanExpiresAt = props.authorBanExpiresAt;
        this.edit = props.edit;
        this.protocolVersion = props.protocolVersion;

        // Merge props from original comment and CommentUpdate
        this.spoiler =
            typeof props.spoiler === "boolean"
                ? props.spoiler
                : typeof props.edit?.spoiler === "boolean"
                  ? props.edit?.spoiler
                  : this.spoiler;

        this.nsfw = typeof props.nsfw === "boolean" ? props.nsfw : typeof props.edit?.nsfw === "boolean" ? props.edit?.nsfw : this.nsfw;
        if (props.author) {
            const { skipped } = mergeAuthorProps({ target: this.author, props: props.author });
            if (skipped.length > 0)
                this._log.error("_initCommentUpdate: Refused author props of CommentUpdate that collide with an object", skipped);
        }
        if (props.edit?.content) this.content = props.edit.content;
        // TODO flairs merging strategy will likely change — currently first-defined wins (mod > author edit > existing)
        this.flairs = props.flairs || props.edit?.flairs || this.flairs;
        this.author.flairs = props.author?.community?.flairs || props.edit?.author?.flairs || this.author?.flairs;
        this.lastChildCid = props.lastChildCid;
        this.lastReplyTimestamp = props.lastReplyTimestamp;

        this._updateRepliesPostsInstance(props.replies, community);
        if (typeof this.pendingApproval === "boolean" || "pendingApproval" in props)
            this.pendingApproval = Boolean("pendingApproval" in props && props.pendingApproval); // revert pendingApproval if we just received a CommentUpdate
        else if ("approved" in props && typeof props.approved === "boolean") {
            this.pendingApproval = false; // we received either a rejection or acceptance
        }
        this.approved = props.approved;
        this.number = props.number;
        this.postNumber = props.postNumber;
        this._setAuthorNameResolvedFromCache();
    }

    _updateRepliesPostsInstance(
        newReplies: CommentUpdateType["replies"] | CommentWithinRepliesPostsPageJson["replies"] | Pick<RepliesPagesTypeIpfs, "pageCids">,
        community?: Pick<CommunityIpfsType, "signature">
    ) {
        assert(this.cid, "Can't update comment.replies without comment.cid being defined");
        const log = this._log;
        const communitySignature = community?.signature || this.replies._community.signature;
        const repliesCreationTimestamp = this.updatedAt;
        if (typeof repliesCreationTimestamp !== "number") throw Error("comment.updatedAt should be defined when updating replies");

        this.replies._community.signature = communitySignature;
        const repliesCommunity = { publicKey: this.communityPublicKey, name: this.communityName, signature: communitySignature };
        if (!newReplies) {
            this.replies.resetPages();
        } else if (!("pages" in newReplies) && newReplies.pageCids) {
            // only pageCids is provided
            this.replies.updateProps({
                community: repliesCommunity,
                pageCids: newReplies.pageCids,
                pages: {}
            });
        } else if (!newReplies.pageCids && "pages" in newReplies && newReplies.pages) {
            // only pages is provided
            this.replies.updateProps({
                ...parseRawPages(newReplies, this._log),
                community: this.replies._community,
                pageCids: {}
            });
        } else if ("pages" in newReplies && newReplies.pages && "pageCids" in newReplies && newReplies.pageCids) {
            // both pageCids and pages are provided
            const shouldUpdateReplies = !isDeepEqual(this.replies.pageCids, newReplies.pageCids);

            if (shouldUpdateReplies) {
                log.trace(`_updateRepliesPostsInstanceIfNeeded: Updating the props of comment instance (${this.cid}) replies`);
                const parsedPages = <Pick<RepliesPages, "pages"> & { pagesIpfs: RepliesPagesTypeIpfs | undefined }>(
                    parseRawPages(newReplies, this._log)
                );
                this.replies.updateProps({
                    ...parsedPages,
                    community: repliesCommunity,
                    pageCids: newReplies.pageCids
                });
            }
        }
    }

    private async _verifyChallengeVerificationCommentProps(
        decryptedVerification: DecryptedChallengeVerification
    ): Promise<PKCError | undefined> {
        const log = this._log;

        if (!this.raw.pubsubMessageToPublish) throw Error("comment._pubsubMsgToPublish should be defined at this point");
        // verify that the community did not change any props that we published
        const keysToCompare = keys(omit(this.raw.pubsubMessageToPublish, ["signature", "author"])); // we're omitting these two because that would fail because of anonymity features in community
        const pubsubMsgFromCommentIpfs = pick(decryptedVerification.comment, keysToCompare);
        const pubsubMsgFromPublishedPubsubMsg = pick(this.raw.pubsubMessageToPublish, keysToCompare);

        if (!isDeepEqual(pubsubMsgFromCommentIpfs, pubsubMsgFromPublishedPubsubMsg)) {
            const error = new PKCError("ERR_COMMUNITY_CHANGED_COMMENT_PUBSUB_PUBLICATION_PROPS", {
                pubsubMsgFromSub: pubsubMsgFromCommentIpfs,
                originalPubsubMsg: this.raw.pubsubMessageToPublish
            });
            log.error("_verifyChallengeVerificationCommentProps:", error);
            return error;
        }

        const calculatedCid = await calculateIpfsHash(JSON.stringify(decryptedVerification.comment));

        const postCid = decryptedVerification.comment.postCid || (decryptedVerification.comment.depth === 0 ? calculatedCid : undefined);

        if (!postCid) {
            throw Error(
                "Unable to calculate postCid after receiving challengeVerification for comment. This is either a critical error in pkc-js or the community did not include postCid in replies"
            );
        }

        const commentIpfsValidity = await verifyCommentIpfs({
            comment: decryptedVerification.comment,
            resolveAuthorNames: this._pkc.resolveAuthorNames,
            clientsManager: this._clientsManager,
            calculatedCommentCid: calculatedCid
        });
        if (!commentIpfsValidity.valid) {
            const error = new PKCError("ERR_COMMUNITY_SENT_CHALLENGE_VERIFICATION_WITH_INVALID_COMMENT", {
                reason: commentIpfsValidity.reason,
                decryptedChallengeVerification: decryptedVerification
            });
            log.error("_verifyChallengeVerificationCommentProps:", error);
            return error;
        }
        const commentUpdateValidity = await verifyCommentUpdate({
            update: decryptedVerification.commentUpdate,
            clientsManager: this._clientsManager,
            comment: { ...decryptedVerification.comment, cid: calculatedCid, postCid },
            community: this._community!,
            resolveAuthorNames: this._pkc.resolveAuthorNames,
            validateUpdateSignature: true,
            validatePages: true,
            log: this._log
        });
        if (!commentUpdateValidity.valid) {
            const error = new PKCError("ERR_COMMUNITY_SENT_CHALLENGE_VERIFICATION_WITH_INVALID_COMMENTUPDATE", {
                reason: commentUpdateValidity.reason,
                decryptedChallengeVerification: decryptedVerification
            });
            log.error("_verifyChallengeVerificationCommentProps:", error);
            return error;
        }

        if (calculatedCid !== decryptedVerification.commentUpdate.cid) {
            const error = new PKCError("ERR_COMMUNITY_SENT_CHALLENGE_VERIFICATION_WITH_INVALID_CID", {
                cidSentBySub: decryptedVerification.commentUpdate.cid,
                calculatedCid,
                decryptedChallengeVerification: decryptedVerification
            });
            log.error("_verifyChallengeVerificationCommentProps:", error);
            return error;
        }
    }

    private async _addOwnCommentToIpfsIfConnectedToIpfsClient(decryptedVerification: DecryptedChallengeVerification) {
        // Will add and pin our own comment to IPFS
        // only if we're connected to kubo or helia/libp2p

        const log = this._log;
        if (!this.raw.comment) throw Error("comment.raw.commentIpfs should be defined after challenge verification");
        if (Object.keys(this._pkc.clients.kuboRpcClients).length === 0) {
            log(
                "_addOwnCommentToIpfsIfConnectedToIpfsClient: No kubo rpc client found, will not add newly published comment",
                this.cid,
                "to ipfs"
            );
            return;
        }
        if (decryptedVerification.commentUpdate.pendingApproval) {
            log(
                "_addOwnCommentToIpfsIfConnectedToIpfsClient: comment is pending approval, we're not gonna add it to IPFS node for now",
                this.cid
            );
            return;
        }
        if (decryptedVerification.comment.signature.publicKey !== this.raw.pubsubMessageToPublish?.signature?.publicKey) {
            log(
                "_addOwnCommentToIpfsIfConnectedToIpfsClient: We received a CommentIpfs whose publicKey is different than the one we published. We're gonna assume it's annoymized and skip adding to IPFS"
            );
            return;
        }
        const kuboRpcClient = this._clientsManager.getDefaultKuboRpcClient();
        // use p-retry here, 3 times maybe?
        const addRes = await retryKuboIpfsAdd({
            ipfsClient: kuboRpcClient._client,
            log: this._log,
            content: JSON.stringify(this.raw.comment),
            options: { pin: true }
        });

        if (!addRes.cid.equals(CID.parse(decryptedVerification.commentUpdate.cid)))
            throw new PKCError("ERR_ADDED_COMMENT_IPFS_TO_IPFS_BUT_GOT_DIFFERENT_CID", {
                addedCidToIpfs: addRes.cid,
                expectedCidString: decryptedVerification.commentUpdate.cid,
                expectedCid: CID.parse(decryptedVerification.commentUpdate.cid)
            });
        else log("_addOwnCommentToIpfsIfConnectedToIpfsClient: Added the file of comment ipfs", this.cid, "to IPFS network successfully");
    }

    _initCommentUpdateFromChallengeVerificationProps(commentUpdate: CommentUpdateForChallengeVerification) {
        this.raw.commentUpdateFromChallengeVerification = commentUpdate;
        if (commentUpdate.author) {
            const { skipped } = mergeAuthorProps({ target: this.author, props: commentUpdate.author });
            if (skipped.length > 0)
                this._log.error(
                    "_initCommentUpdateFromChallengeVerificationProps: Refused author props of the challenge verification that collide with an object",
                    skipped
                );
        }
        this.protocolVersion = commentUpdate.protocolVersion;
        if ("pendingApproval" in commentUpdate) this.pendingApproval = commentUpdate.pendingApproval;
        else this.pendingApproval = false;
        this.number = commentUpdate.number;
        this.postNumber = commentUpdate.postNumber;
    }

    private async _updateCommentPropsFromDecryptedChallengeVerification(decryptedVerification: DecryptedChallengeVerification) {
        const log = this._log;

        this.setCid(decryptedVerification.commentUpdate.cid);
        this._initIpfsProps(decryptedVerification.comment);
        this._initCommentUpdateFromChallengeVerificationProps(decryptedVerification.commentUpdate);
        // The first line that carries the comment's cid tag (setCid refreshed them), so a cid query also finds a
        // comment that was only published through this instance (issue #493)
        log("_updateCommentPropsFromDecryptedChallengeVerification: The community accepted the comment and assigned it the cid", this.cid);

        // handle extra props here
        const unknownProps = difference(keys(decryptedVerification.commentUpdate), keys(CommentUpdateForChallengeVerificationSchema.shape));
        if (unknownProps.length > 0) {
            log(
                "_updateCommentPropsFromDecryptedChallengeVerification: Found unknown props on decryptedVerification.commentUpdate record",
                unknownProps,
                "Will set them on Comment instance"
            );
            const { skipped } = assignUnknownProps({
                target: this,
                record: decryptedVerification.commentUpdate,
                knownKeys: keys(CommentUpdateForChallengeVerificationSchema.shape)
            });
            if (skipped.length > 0)
                log.error(
                    "_updateCommentPropsFromDecryptedChallengeVerification: Refused unknown props of the challenge verification that collide with the instance",
                    skipped
                );
        }
        this.emit("update", this);
        // RPC clients rely on the server for name resolution (sent via runtimeFields)
        if (!this._pkc._pkcRpcClient) {
            this._resolveAuthorNamesInBackground();
        }
    }

    protected override async _verifyDecryptedChallengeVerificationAndUpdateCommentProps(
        decryptedVerification: DecryptedChallengeVerification
    ) {
        // We're gonna update Comment instance with DecryptedChallengeVerification.{comment, commentUpdate}
        const log = this._log;
        log(
            "_verifyDecryptedChallengeVerificationAndUpdateCommentProps: Received update props from community after succcessful challenge exchange. Will attempt to validate if not connected to RPC",
            decryptedVerification
        );

        if (!this._pkc._pkcRpcClient) {
            // no need to validate if RPC
            // Thrown, not emitted here: the publication ends as failed with this error. Emitting it and returning let the
            // verdict be reported as "succeeded" for a comment that was never installed on this instance
            const errorInVerificationProps = await this._verifyChallengeVerificationCommentProps(decryptedVerification);
            if (errorInVerificationProps) throw errorInVerificationProps;
        }

        await this._updateCommentPropsFromDecryptedChallengeVerification(decryptedVerification);

        // Add the comment to IPFS network in the background
        if (Object.keys(this._pkc.clients.kuboRpcClients).length > 0 || Object.keys(this._pkc.clients.libp2pJsClients).length > 0)
            this._addOwnCommentToIpfsIfConnectedToIpfsClient(decryptedVerification).catch((err) =>
                log.error(
                    `_verifyDecryptedChallengeVerificationAndUpdateCommentProps: Failed to add the file of comment ipfs`,
                    this.cid,
                    "to ipfs network due to error",
                    err
                )
            );
    }

    override getType(): PublicationTypeName {
        return "comment";
    }

    setCid(newCid: string) {
        this.cid = newCid;
        this.shortCid = shortifyCid(this.cid);
        this._refreshLogTags();
        refreshTrackedCommentAliases(this._pkc, this);
    }

    override setCommunityAddress(newCommunityAddress: string) {
        super.setCommunityAddress(newCommunityAddress);
        this.replies._community.publicKey = this.communityPublicKey;
        this.replies._community.name = this.communityName;
        // An IPNS community address IS the anchor IPNS name (see names-and-addresses.md), so the
        // record topic is derivable directly. Domain addresses stay unscoped (issue #202).
        this.replies._community.ipnsPubsubTopic = isIpns(newCommunityAddress)
            ? ipnsNameToIpnsOverPubsubTopic(newCommunityAddress)
            : undefined;
    }

    private _isCommentIpfsErrorRetriable(err: PKCError | Error): boolean {
        if (!(err instanceof PKCError)) return false; // If it's not a recognizable error, then we throw to notify the user
        if (
            err.code === "ERR_COMMENT_IPFS_SIGNATURE_IS_INVALID" ||
            err.code === "ERR_INVALID_COMMENT_IPFS_SCHEMA" ||
            err.code === "ERR_CALCULATED_CID_DOES_NOT_MATCH" ||
            err.code === "ERR_OVER_DOWNLOAD_LIMIT" ||
            err.code === "ERR_INVALID_JSON" ||
            err.code === "ERR_COMMENT_IPFS_COMMUNITY_NAME_MISMATCH"
        )
            return false; // These errors means there's a problem with the record itself, not the loading

        if (err instanceof FailedToFetchCommentIpfsFromGatewaysError) {
            // If all gateway errors are due to the ipfs record itself, then it's a non-retriable error
            for (const gatewayError of Object.values(err.details.gatewayToError))
                if (this._isCommentIpfsErrorRetriable(gatewayError)) return true; // if there's at least one gateway whose error is not due to the record
            return false; // if all gateways have issues with the record validity itself, then we stop fetching
        }

        return true;
    }

    private async _retryLoadingCommentIpfs(cid: string, log: Logger): Promise<CommentIpfsType | PKCError | Error> {
        return new Promise((resolve) => {
            this._commentIpfsloadingOperation!.attempt(async (curAttempt) => {
                if (this.raw.comment) return resolve(this.raw.comment);
                log.trace(
                    `_verifyDecryptedChallengeVerificationAndUpdateCommentProps: Retrying to load comment ipfs (${this.cid}) for the ${curAttempt}th time`
                );
                try {
                    const commentInPage = this._clientsManager._findCommentInPagesOfUpdatingCommentsOrCommunity();
                    if (commentInPage) {
                        resolve(commentInPage.comment);
                    } else {
                        this._setUpdatingStateWithEmissionIfNewState("fetching-ipfs");
                        const res = await this._clientsManager.fetchAndVerifyCommentCid(cid);
                        resolve(res);
                    }
                } catch (e) {
                    const error = <PKCError | Error>e;
                    if (error.name === "AbortError") return resolve(error);
                    if (error instanceof PKCError && error.details)
                        error.details = { ...error.details, commentCid: this.cid, retryCount: curAttempt };
                    if (this._isCommentIpfsErrorRetriable(<PKCError>error)) {
                        log.error(
                            `_verifyDecryptedChallengeVerificationAndUpdateCommentProps: Error on loading comment ipfs (${this.cid}) for the ${curAttempt}th time`,
                            error
                        );

                        this._changeCommentStateEmitEventEmitStateChangeEvent({
                            newUpdatingState: "waiting-retry",
                            event: { name: "error", args: [error] }
                        });

                        if (curAttempt === 1 && this.communityAddress) {
                            log(
                                "_verifyDecryptedChallengeVerificationAndUpdateCommentProps: Failed the first time in loading comment",
                                this.cid,
                                "will try to load from community pages"
                            );
                            // if we fail for second time, start trying to find CommentIpfs using pages instead of comment.cid
                            await this._clientsManager._fetchCommentIpfsFromPages();
                        }

                        this._commentIpfsloadingOperation!.retry(<Error>e);
                    } else {
                        // a non retriable error
                        return resolve(<PKCError>e);
                    }
                }
            });
        });
    }

    // Started at the same moment as the CommentIpfs fetch, by both update() and pkc.getComment()
    // (issue #562). A fresh comment CID is often not listed on the HTTP routers yet, while the
    // community always is: pkc.getCommunity connects us to the community's peers, and the pending
    // want for the comment block is then served by one of them (see createNoProvidersRetryWaiter in
    // helia-for-pkc.ts for how an in-flight fetch picks up a peer that connects late).
    //
    // Not started when it cannot help: no community identity on the comment, the community already
    // updating on this pkc (its peers are connected), or no P2P client (a gateway cannot serve
    // bitswap, and under a PKC RPC client the server runs this instead).
    //
    // Resolves with the error the community load failed with, if any, and never rejects. An abort is
    // not a failure. `abortSignal` cancels the community load; update() passes its stop signal.
    async _startParallelCommunityConnect({ abortSignal }: { abortSignal?: AbortSignal }): Promise<Error | undefined> {
        const log = this._log;
        if (!this.communityName && !this.communityPublicKey) return undefined;
        if (this.raw.comment) return undefined;
        if (abortSignal?.aborted || this._pkc.destroyed) return undefined;
        const hasP2PClient =
            Object.keys(this._pkc.clients.libp2pJsClients).length > 0 || Object.keys(this._pkc.clients.kuboRpcClients).length > 0;
        if (!hasP2PClient) return undefined;
        if (findUpdatingCommunity(this._pkc, { publicKey: this.communityPublicKey, name: this.communityName })) return undefined;
        log(
            "_startParallelCommunityConnect: Starting parallel pkc.getCommunity for",
            this.cid,
            "so bitswap can fetch the comment block from community peers"
        );
        try {
            await this._pkc.getCommunity({ name: this.communityName, publicKey: this.communityPublicKey, abortSignal });
            return undefined;
        } catch (err) {
            if (abortSignal?.aborted || isAbortError(err as Error)) return undefined;
            log.error("_startParallelCommunityConnect: Parallel pkc.getCommunity failed for", this.cid, err);
            return err as Error;
        }
    }

    async _attemptToFetchCommentIpfsIfNeeded(log: Logger) {
        if (this.cid && !this.raw.comment) {
            // User may have attempted to call pkc.createComment({cid}).update
            const newCommentIpfsOrNonRetriableError = await this._retryLoadingCommentIpfs(this.cid, log); // Will keep retrying to load until comment.stop() is called

            if (newCommentIpfsOrNonRetriableError instanceof Error) {
                if (isAbortError(newCommentIpfsOrNonRetriableError) && (this.state === "stopped" || this._isStopAbortRequested())) return;
                // This is a non-retriable error, it should stop the comment from updating
                log.error(
                    `_verifyDecryptedChallengeVerificationAndUpdateCommentProps: Encountered a non retriable error while loading CommentIpfs (${this.cid}), will stop the update loop`,
                    newCommentIpfsOrNonRetriableError
                );
                // We can't proceed with an invalid CommentIpfs, so we're stopping the update loop and emitting an error event for the user
                // _stopUpdateLoop() drops the stop signal without aborting it, which would leave the parallel
                // community load running with a signal no later stop() can reach
                this._abortStopOperations(`Aborting comment operations for ${this.cid} because its CommentIpfs failed to load`);
                await this._stopUpdateLoop();
                this._changeCommentStateEmitEventEmitStateChangeEvent({
                    newUpdatingState: "failed",
                    newState: "stopped",
                    event: { name: "error", args: [newCommentIpfsOrNonRetriableError] }
                });
                return;
            } else {
                log(
                    `_verifyDecryptedChallengeVerificationAndUpdateCommentProps: Loaded the CommentIpfs props of cid (${this.cid}) correctly, updating the instance props`
                );
                this._initIpfsProps(newCommentIpfsOrNonRetriableError);
                this._changeCommentStateEmitEventEmitStateChangeEvent({
                    newUpdatingState: "succeeded",
                    event: { name: "update", args: [this] }
                });
                this._resolveAuthorNamesInBackground();
            }
        }
    }

    async _attemptInfintelyToLoadCommentIpfs() {
        const log = this._log;

        this._commentIpfsloadingOperation = retry.operation({ forever: true, factor: 2 });
        await this._attemptToFetchCommentIpfsIfNeeded(log);
        await this._commentIpfsloadingOperation.stop();
    }

    async startCommentUpdateCommunitySubscription(): Promise<void> {
        if (this.state !== "updating") return;
        const updateAttempt = this._updateAttempt;
        // Concurrent posts/replies otherwise each create a private mirror and hydrate the
        // same community or post on every update, even though their loop is shared (#516).
        // Only coordinate cold starts by exact key or CID. Names are not key aliases here.
        const key = this.depth === 0 ? this.communityPublicKey : this.postCid;
        const alreadyTracked =
            this.depth === 0
                ? key && (findUpdatingCommunity(this._pkc, { publicKey: key }) || findStartedCommunity(this._pkc, { publicKey: key }))
                : key && findUpdatingComment(this._pkc, { cid: key });

        if (key && !alreadyTracked) {
            let starts = parentStarts.get(this._pkc);
            if (!starts) parentStarts.set(this._pkc, (starts = new Map()));
            const identity = this.depth === 0 ? `community:${key}` : `post:${key}`;
            const pending = starts.get(identity);
            const signal = this._getStopAbortSignal();
            if (pending) {
                // A failed or stopped first caller leaves no parent. Recheck and let another
                // caller start it, always using this caller's own cancellation and listeners.
                await raceAgainstAbort(
                    pending.catch(() => {}),
                    signal
                );
                if (updateAttempt !== this._updateAttempt || this._pkc.destroyed) return;
                await this._attachUpdateParent();
            } else {
                const startup = raceAgainstAbort(this._attachUpdateParent(), signal);
                starts.set(identity, startup);
                try {
                    await startup;
                } finally {
                    starts.delete(identity);
                }
            }
        } else await this._attachUpdateParent();

        if (updateAttempt !== this._updateAttempt || this.state !== "updating") return;
        if (this._communityForUpdating?.community.raw.communityIpfs)
            await this._communityForUpdating.update(this._communityForUpdating.community);
        else if (this._postForUpdating?.comment.raw.commentUpdate) await this._postForUpdating.update(this._postForUpdating.comment);
    }

    private async _attachUpdateParent() {
        if (this.depth === 0) {
            if (!this._communityForUpdating) {
                const updateAttempt = this._updateAttempt;
                const communityForUpdating = await this._clientsManager._createCommunityInstanceWithStateTranslation({ byPublicKey: true });
                if (this.state !== "updating" || updateAttempt !== this._updateAttempt) {
                    // A stop() during the attach found nothing to release, so this loop releases what it attached,
                    // or an updating community would keep the listener count it gained and never stop (#695)
                    await this._clientsManager.cleanUpUpdatingCommunityInstance(communityForUpdating);
                    return;
                }
                this._communityForUpdating = communityForUpdating;
            }

            if (this.state !== "updating") return; // there are cases where stop() is called in parallel
            if (this._communityForUpdating.community.state === "stopped") await this._communityForUpdating.community.update();
        } else {
            if (!this._postForUpdating) {
                const updateAttempt = this._updateAttempt;
                const postForUpdating = await this._clientsManager._createPostInstanceWithStateTranslation();
                if (this.state !== "updating" || updateAttempt !== this._updateAttempt) {
                    // A stop() during the attach found nothing to release, so this loop releases what it attached,
                    // or the updating post would keep the listener count it gained and never stop (#695)
                    await this._clientsManager.cleanUpUpdatingPostInstance(postForUpdating);
                    return;
                }
                this._postForUpdating = postForUpdating;
            }
            if (this.state !== "updating") return; // there are cases where stop() is called in parallel
            if (this._postForUpdating!.comment.state === "stopped") await this._postForUpdating!.comment.update();
        }
    }

    async loadCommentIpfsAndStartCommentUpdateSubscription() {
        const log = this._log;
        this._createStopAbortController();
        void this._startParallelCommunityConnect({ abortSignal: this._getStopAbortSignal() });
        await this._attemptInfintelyToLoadCommentIpfs();
        if (!this.raw.comment) {
            if (this.state === "stopped" || this._isStopAbortRequested()) return;
            throw Error("Failed to load comment ipfs, user needs to check error event");
        }
        try {
            await this.startCommentUpdateCommunitySubscription(); // can only proceed if commentIpfs has been loaded successfully
        } catch (e) {
            if (isAbortError(e) && (this.state === "stopped" || this._isStopAbortRequested())) return;
            log.error("loadCommentIpfsAndStartCommentUpdateSubscription: Failed to start comment update subscription to community", e);
        }
    }

    _setUpdatingStateNoEmission(newState: Comment["updatingState"]) {
        if (newState === this._updatingState) return;
        this._updatingState = newState;
    }

    get updatingState(): Comment["_updatingState"] {
        if (this._updatingCommentInstance) {
            const mirroredComment = this._updatingCommentInstance.comment;
            if (mirroredComment === this) return this._updatingState; // prevent self-mirroring recursion
            return mirroredComment.updatingState;
        }
        return this._updatingState;
    }

    _changeCommentStateEmitEventEmitStateChangeEvent<T extends keyof Omit<PublicationEvents, "statechange" | "updatingstatechange">>(opts: {
        event: { name: T; args: PublicationEventArgs<T> };
        newUpdatingState?: Comment["updatingState"];
        newState?: Comment["state"];
    }) {
        // this code block is only called on a comment whose update loop is already started
        // never called in a comment that's mirroring a comment with an update loop
        const shouldEmitStateChange = opts.newState && opts.newState !== this.state;
        const shouldEmitUpdatingStateChange = opts.newUpdatingState && opts.newUpdatingState !== this._updatingState;
        if (opts.newState) this._setStateNoEmission(opts.newState);
        if (opts.newUpdatingState) this._setUpdatingStateNoEmission(opts.newUpdatingState);

        this.emit(opts.event.name, ...opts.event.args);

        if (shouldEmitStateChange) this.emit("statechange", this.state);
        if (shouldEmitUpdatingStateChange) this.emit("updatingstatechange", this.updatingState);
    }

    _setUpdatingStateWithEmissionIfNewState(newState: Comment["updatingState"]) {
        if (newState === this._updatingState) return;
        this._updatingState = newState;
        this.emit("updatingstatechange", this._updatingState);
    }
    protected override _setRpcClientState(newState: Comment["clients"]["pkcRpcClients"][""]["state"]) {
        const currentRpcUrl = keys(this.clients.pkcRpcClients)[0];
        if (newState === this.clients.pkcRpcClients[currentRpcUrl].state) return;
        this.clients.pkcRpcClients[currentRpcUrl].state = newState;
        this.clients.pkcRpcClients[currentRpcUrl].emit("statechange", newState);
    }

    protected _updateRpcClientStateFromUpdatingState(updatingState: Comment["updatingState"]) {
        // We're deriving the the rpc state from publishing state

        const mapper: Record<Comment["updatingState"], Comment["clients"]["pkcRpcClients"][number]["state"]> = {
            failed: "stopped",
            succeeded: "stopped",
            "fetching-ipfs": "fetching-ipfs",
            "waiting-retry": "stopped",
            "fetching-community-ipfs": "fetching-community-ipfs",
            "fetching-community-ipns": "fetching-community-ipns",
            "fetching-update-ipfs": "fetching-update-ipfs",
            "resolving-author-name": "resolving-author-name",
            "resolving-community-name": "resolving-community-name",
            stopped: "stopped"
        };

        const rpcState = mapper[updatingState] || updatingState; // in case rpc server transmits unknown prop, just use it as is

        this._setRpcClientState(rpcState);
    }

    private _isRetriableLoadingError(err: Error | PKCError) {
        // Critical Errors for now are:
        // Invalid signature of CommentIpfs
        // CommentUpdate will always be retried when a new community update is loaded
        if (this.raw.comment)
            return true; // if we already loaded CommentIpfs, we should always retry loading CommentUpdate
        else return this._isCommentIpfsErrorRetriable(err);
    }

    private _handleCommentEventFromRpc(args: any) {
        const log = this._log;
        let parsed: RpcCommentResultType;
        try {
            parsed = parseRpcCommentEventWithPKCErrorIfItFails(args.params.result);
        } catch (e) {
            log.error("_handleCommentEventFromRpc: Failed to parse the rpc comment event of", this.cid, e);
            this.emit("error", <PKCError>e);
            throw e;
        }
        log(`_handleCommentEventFromRpc: Received new CommentIpfs (${this.cid}) from RPC`);
        this._initIpfsProps(parsed.comment);
        if (parsed.runtimeFields) deepMergeRuntimeFields(this, parsed.runtimeFields);

        this.emit("update", this);
    }

    private _handleUpdateEventFromRpc(args: any) {
        const log = this._log;
        let parsed: RpcCommentUpdateResultType;
        try {
            parsed = parseRpcCommentUpdateEventWithPKCErrorIfItFails(args.params.result) as RpcCommentUpdateResultType;
        } catch (e) {
            log.error("_handleUpdateEventFromRpc: Failed to parse the rpc update event of", this.cid, e);
            this.emit("error", <PKCError>e);
            throw e;
        }
        const newUpdate = parsed.commentUpdate;
        if ((this.updatedAt || 0) <= newUpdate.updatedAt) {
            log(`_handleUpdateEventFromRpc: Received new CommentUpdate (${this.cid}) from RPC`);
            this._initCommentUpdate(newUpdate);
            if (parsed.runtimeFields) {
                this.raw.runtimeFieldsFromRpc = parsed.runtimeFields;
                deepMergeRuntimeFields(this, parsed.runtimeFields);
            }

            this.emit("update", this);
            // RPC clients rely on the server for name resolution (sent via runtimeFields);
            // client-side resolution would incorrectly set nameResolved=false since nameResolvers is undefined
            if (!this._pkc._pkcRpcClient) {
                this._resolveAuthorNamesInBackground();
            }
        }
    }

    private _handleRuntimeUpdateEventFromRpc(args: any) {
        const runtimeFields = args.params.result;
        if (runtimeFields) {
            deepMergeRuntimeFields(this, runtimeFields);
        }
        this.emit("update", this);
    }

    private _handleUpdatingStateChangeFromRpc(args: any) {
        const updateState: Comment["updatingState"] = args.params.result.state; // optimistic, rpc server could transmit an updating state that is not known to us
        this._setUpdatingStateWithEmissionIfNewState(updateState);
        this._updateRpcClientStateFromUpdatingState(updateState);
    }

    private _handleStateChangeFromRpc(args: any) {
        const commentState: Comment["state"] = args.params.result.state;
        this._setStateWithEmission(commentState);
    }

    private async _handleErrorEventFromRpc(args: any) {
        const log = this._log;
        const err = <CommentRpcErrorToTransmit>args.params.result;
        log("_handleErrorEventFromRpc: Received 'error' event from RPC", err);
        // Never set err.details.newUpdatingState silently: the server's updatingstatechange notification
        // for that state follows and is dropped as a duplicate, so the event would be lost (#364)
        if (!this._isRetriableLoadingError(err)) {
            log.error(
                "_handleErrorEventFromRpc: The RPC transmitted a non retriable error",
                "for comment",
                this.cid,
                "will clean up the subscription",
                err
            );
            untrackUpdatingComment(this._pkc, this); // before "stopped" is announced, as in stop()
            this._changeCommentStateEmitEventEmitStateChangeEvent({
                newUpdatingState: "failed",
                newState: "stopped",
                event: { name: "error", args: [err] }
            });
            await this._stopUpdateLoop();
        } else
            this._changeCommentStateEmitEventEmitStateChangeEvent({
                newUpdatingState: err.details?.newUpdatingState,
                event: { name: "error", args: [err] }
            });
    }

    private async _updateViaRpc() {
        const log = this._log;

        const rpcUrl = this._pkc.pkcRpcClientsOptions![0];
        if (!rpcUrl) throw Error("Failed to get rpc url");
        if (!this.cid) throw Error("Can't start updating comment without defining this.cid");
        const updateAttempt = this._updateAttempt;
        let subscriptionId: number;
        try {
            ({ subscriptionId } = await this._pkc._pkcRpcClient!.commentUpdateSubscribe({
                cid: this.cid,
                ...(this.raw.comment || this.raw.commentUpdate ? { raw: this.raw } : undefined),
                communityName: this.communityName,
                communityPublicKey: this.communityPublicKey,
                parentCid: this.parentCid,
                postCid: this.postCid
            }));
        } catch (e) {
            if (updateAttempt !== this._updateAttempt) {
                // stop() already settled the states, and a newer update() may be running: this failure is not theirs
                log.error("_updateViaRpc: A commentUpdate subscribe that stop() made stale failed", e);
                return;
            }
            log.error("_updateViaRpc: Failed to receive commentUpdate from RPC due to error", e);
            await this._stopUpdateLoop();
            this._setStateWithEmission("stopped");
            this._setUpdatingStateWithEmissionIfNewState("failed");
            throw e;
        }
        if (updateAttempt !== this._updateAttempt) {
            // stop() ran while subscribing: it had no subscription id to unsubscribe and already untracked this
            // instance, so keeping the subscription would leave an untracked, live update loop until pkc.destroy().
            // A newer update() has its own subscription or mirror
            try {
                await this._pkc._pkcRpcClient!.unsubscribe(subscriptionId);
            } catch (e) {
                log.error("_updateViaRpc: Failed to unsubscribe from a commentUpdate subscription stopped while subscribing", e);
            }
            return;
        }
        this._updateRpcSubscriptionId = subscriptionId;
        this._setStateWithEmission("updating");

        // Deferred so a listener attached synchronously after `await update()` resolves still
        // receives events the server emitted at subscribe time (#314); see
        // attachSubscriptionHandlersDeferred for the mechanism
        this._pkc._pkcRpcClient!.attachSubscriptionHandlersDeferred({
            subscriptionId,
            isStale: () => this._updateRpcSubscriptionId !== subscriptionId,
            attach: (subscription) =>
                subscription
                    .on("update", this._handleUpdateEventFromRpc.bind(this))
                    .on("comment", this._handleCommentEventFromRpc.bind(this))
                    .on("runtimeupdate", this._handleRuntimeUpdateEventFromRpc.bind(this))
                    .on("updatingstatechange", this._handleUpdatingStateChangeFromRpc.bind(this))
                    .on("statechange", this._handleStateChangeFromRpc.bind(this))
                    .on("error", this._handleErrorEventFromRpc.bind(this)),
            // Pre-deferral a replay throw rejected update(); the helper contains it (log, surface
            // as an "error" event, stop) so the comment does not stay "updating" with a
            // half-initialized subscription
            replayErrorContainment: {
                entityName: "comment",
                log,
                emitError: (error) => this.emit("error", error),
                stop: () => this.stop()
            }
        });
    }

    _useUpdatePropsFromUpdatingStartedCommunityIfPossible() {
        if (!this.cid) throw Error("Need to have comment.cid defined");
        if (!this.communityAddress) {
            // try to find cid in all _updatingCommunities
            for (const updatingCommunity of [...listUpdatingCommunities(this._pkc), ...listStartedCommunities(this._pkc)]) {
                const commentInCommunityPosts = findCommentInPageInstanceRecursively(updatingCommunity.posts, this.cid);
                if (commentInCommunityPosts) {
                    const record = commentInCommunityPosts.comment;
                    // Derive communityPublicKey/communityName before setCommunityAddress
                    // so that setCommunityAddress can propagate them to replies._community
                    if (!this.communityPublicKey) this.communityPublicKey = getCommunityPublicKeyFromWire(record);
                    if (!this.communityName) this.communityName = getCommunityNameFromWire(record);
                    this._refreshLogTags();
                    const addr = getCommunityAddressFromRecord(record);
                    if (addr) this.setCommunityAddress(addr);
                    break;
                }
            }
            if (!this.communityAddress) return;
        }
        const updatingCommunityInstance =
            findUpdatingCommunity(this._pkc, { publicKey: this.communityPublicKey, name: this.communityName }) ||
            this._communityForUpdating?.community ||
            findStartedCommunity(this._pkc, { publicKey: this.communityPublicKey, name: this.communityName });
        if (updatingCommunityInstance?.raw?.communityIpfs && this.cid) {
            const commentInCommunityPosts = findCommentInPageInstanceRecursively(updatingCommunityInstance.posts, this.cid);
            if (commentInCommunityPosts) {
                if (!this.raw.comment) {
                    this._initIpfsProps(commentInCommunityPosts.comment);
                    this.emit("update", this);
                    // Don't call _resolveAuthorNamesInBackground() here — this runs during createComment()
                    // before the stop abort controller exists. Resolution is handled by the update loop.
                }
                if ((this.updatedAt || 0) < commentInCommunityPosts.commentUpdate.updatedAt) {
                    this._initCommentUpdate(commentInCommunityPosts.commentUpdate, updatingCommunityInstance.raw.communityIpfs);
                    this.emit("update", this);
                }
            }
        }
    }

    _useUpdatePropsFromUpdatingCommentIfPossible() {
        if (!this.cid) throw Error("should have cid at this point");
        // An incompatible concurrent load may own the CID alias. Always read the instance
        // whose event we received once a mirror is attached.
        const updatingCommentInstance = this._updatingCommentInstance?.comment ?? findUpdatingComment(this._pkc, { cid: this.cid });
        if (updatingCommentInstance) {
            // TODO maybe we should just copy props with Object.assign? not sure
            if (!this.raw.comment && updatingCommentInstance.raw.comment) {
                this._initIpfsProps(updatingCommentInstance.raw.comment);
                this._copyNameResolvedFromComment(updatingCommentInstance);
                this.emit("update", this);
                // Don't call _resolveAuthorNamesInBackground() here — the updating instance already handles resolution.
                // This mirroring comment copies results via _copyNameResolvedFromComment.
            }
            if (updatingCommentInstance.raw.commentUpdate && (this.updatedAt || 0) < updatingCommentInstance.raw.commentUpdate.updatedAt) {
                this._initCommentUpdate(
                    updatingCommentInstance.raw.commentUpdate,
                    updatingCommentInstance._communityForUpdating?.community?.raw.communityIpfs
                );
                this._commentUpdateIpfsPath = updatingCommentInstance._commentUpdateIpfsPath;
                this._copyNameResolvedFromComment(updatingCommentInstance);
                if (updatingCommentInstance.raw.runtimeFieldsFromRpc)
                    deepMergeRuntimeFields(this, updatingCommentInstance.raw.runtimeFieldsFromRpc);
                this.emit("update", this);
            }
            // Propagate nameResolved changes even when neither CommentIpfs nor CommentUpdate
            // triggered a copy — background resolution can complete between those events
            if (this.raw.comment) {
                const prevNameResolved = this.author.nameResolved;
                this._copyNameResolvedFromComment(updatingCommentInstance);
                if (this.author.nameResolved !== prevNameResolved) {
                    this.emit("update", this);
                }
            }
        } else {
            const ancestorAndUpdatingCids = [
                this.postCid,
                this.parentCid,
                ...listUpdatingComments(this._pkc).map((comment) => comment.cid)
            ];
            for (const ancestorCid of ancestorAndUpdatingCids) {
                if (!ancestorCid) continue;
                const updatingCommentInstanceOfAncestor = findUpdatingComment(this._pkc, { cid: ancestorCid });
                if (updatingCommentInstanceOfAncestor) {
                    const commentInAncestor = findCommentInPageInstanceRecursively(updatingCommentInstanceOfAncestor.replies, this.cid!);
                    if (commentInAncestor) {
                        if (!this.raw.comment) {
                            this._initIpfsProps(commentInAncestor.comment);
                            this.emit("update", this);
                        }
                        if ((this.updatedAt || 0) < commentInAncestor.commentUpdate.updatedAt) {
                            this._initCommentUpdate(
                                commentInAncestor.commentUpdate,
                                findUpdatingCommunity(this._pkc, { publicKey: this.communityPublicKey, name: this.communityName })?.raw
                                    ?.communityIpfs
                            );
                            this.emit("update", this);
                        }
                        break; // if we found it once we won't be finding it in other comments
                    }
                }
            }
        }
    }

    _useUpdatingCommentFromPKC(updatingCommentInstance: Comment) {
        if (updatingCommentInstance === this) return; // don't mirror to itself; prevents recursive events
        this._updatingCommentInstance = {
            comment: updatingCommentInstance,
            statechange: async (newState) => {
                if (newState === "stopped" && this.state === "updating")
                    // pkc._updatingComments[this.cid].stop() has been called
                    await this.stop();
            },
            update: () => this._useUpdatePropsFromUpdatingCommentIfPossible(),
            updatingstatechange: (newState) => this.emit("updatingstatechange", newState),
            error: async (err) => {
                if (!this._isRetriableLoadingError(err)) {
                    this._changeCommentStateEmitEventEmitStateChangeEvent({
                        newUpdatingState: "failed",
                        newState: "stopped",
                        event: { name: "error", args: [err] }
                    });
                    await this._stopUpdateLoop();
                } else this.emit("error", err);
            }
        };

        updatingCommentInstance.on("update", this._updatingCommentInstance.update);
        updatingCommentInstance.on("error", this._updatingCommentInstance.error);
        updatingCommentInstance.on("updatingstatechange", this._updatingCommentInstance.updatingstatechange);
        updatingCommentInstance.on("statechange", this._updatingCommentInstance.statechange);

        const clientKeys = keys(this.clients);
        for (const clientType of clientKeys)
            if (this.clients[clientType])
                for (const clientUrl of Object.keys(this.clients[clientType]))
                    this.clients[clientType][clientUrl].mirror(updatingCommentInstance.clients[clientType][clientUrl]);
        updatingCommentInstance._numOfListenersForUpdatingInstance++;
        this._useUpdatePropsFromUpdatingCommentIfPossible();
    }

    async _setUpNewUpdatingCommentInstance() {
        // create a new pkc._updatingComments[this.cid]
        const log = this._log;

        const updateAttempt = this._updateAttempt;
        const updatingCommentInstance = await this._pkc.createComment(this);
        // stop() during the await above found no mirror to detach, so tracking, mirroring and starting the shared
        // instance now would leave a stopped comment with a live update loop that nothing ever stops. After a stop() and
        // a new update(), it would orphan one of two shared instances, and the other update() would fail to mirror
        if (updateAttempt !== this._updateAttempt) return;
        if (this._pkc.destroyed) throw new PKCError("ERR_PKC_IS_DESTROYED");

        // createComment() yielded. Another caller may already have started this CID (#516).
        // Check and attach without yielding again, so the last listener cannot stop it in between.
        const concurrent = findUpdatingComment(this._pkc, { cid: this.cid });
        // A stored record is input from the caller. A CID-only loader must still fetch and
        // verify its own record, and a stored loader must not wait for an unrelated fetch.
        if (
            concurrent &&
            concurrent.communityPublicKey === this.communityPublicKey &&
            concurrent.communityName === this.communityName &&
            concurrent.postCid === this.postCid &&
            concurrent.parentCid === this.parentCid &&
            isDeepEqual(concurrent.raw.comment, this.raw.comment) &&
            isDeepEqual(concurrent.raw.commentUpdate, this.raw.commentUpdate)
        ) {
            const startup = joinRpcStartup(concurrent, this);
            this._useUpdatingCommentFromPKC(concurrent);
            return startup;
        }
        trackUpdatingComment(this._pkc, updatingCommentInstance);

        const attach = () => {
            this._useUpdatingCommentFromPKC(updatingCommentInstance);
            updatingCommentInstance._setStateWithEmission("updating");
        };
        if (this._pkc._pkcRpcClient) {
            return startRpcUpdate({
                owner: updatingCommentInstance,
                mirror: this,
                subscribe: async () => {
                    attach();
                    if (updatingCommentInstance._numOfListenersForUpdatingInstance > 0) await updatingCommentInstance._updateViaRpc();
                    else untrackUpdatingComment(this._pkc, updatingCommentInstance);
                }
            });
        } else {
            attach();
            updatingCommentInstance
                .loadCommentIpfsAndStartCommentUpdateSubscription()
                .catch((e) => log.error("_setUpNewUpdatingCommentInstance: Failed to update comment", e));
        }
    }

    /**
     * Start receiving updates of this comment, until `stop()`. Always await it, and await a `stop()` of the same comment
     * before calling it again.
     */
    async update() {
        const log = this._log;
        if (this.state === "updating") return; // Do nothing if it's already updating

        if (!this.cid) throw Error("Can't call comment.update() without defining cid");
        const updateAttempt = ++this._updateAttempt;
        this._setStateWithEmission("updating");
        // A statechange listener called stop() for "updating". The start-up below reads the attempt after this point, so it
        // would take the stop()'s attempt for its own and track, mirror and start an instance for the stopped comment
        if (updateAttempt !== this._updateAttempt) return;

        const { comment, commentUpdate } = this.raw;
        const existingUpdatingComment = findUpdatingComment(this._pkc, { cid: this.cid });
        if (existingUpdatingComment) {
            if (existingUpdatingComment === this) {
                // This instance is already tracked; start the update loop without mirroring to itself
                if (this._pkc._pkcRpcClient) {
                    await startRpcUpdate({ owner: this, mirror: this, subscribe: () => this._updateViaRpc() });
                } else {
                    this.loadCommentIpfsAndStartCommentUpdateSubscription().catch((e) => log.error("update: Failed to update comment", e));
                }
            } else {
                // Logged because a mirror emits nothing of its own, so a mirror of a stalled entry used
                // to leave no trace at all (issue #253).
                log(
                    "update: Comment",
                    this.cid,
                    "will mirror the existing pkc._updatingComments entry, its state is",
                    existingUpdatingComment.state,
                    "updatingState",
                    existingUpdatingComment.updatingState,
                    "updatedAt",
                    existingUpdatingComment.updatedAt
                );
                const startup = joinRpcStartup(existingUpdatingComment, this);
                this._useUpdatingCommentFromPKC(existingUpdatingComment);
                if (startup) await startup;
            }
        } else {
            try {
                await this._setUpNewUpdatingCommentInstance();
            } catch (e) {
                if (updateAttempt === this._updateAttempt) await this.stop();
                throw e;
            }
        }

        // The mirror already announces records applied during attach. Only replay an
        // unchanged record we had before starting.
        if (
            updateAttempt === this._updateAttempt &&
            (comment || commentUpdate) &&
            this.raw.comment === comment &&
            this.raw.commentUpdate === commentUpdate
        )
            this.emit("update", this);
    }

    private async _stopUpdateLoop() {
        const log = this._log;
        if (!this.cid) return;
        // Before any await below: an update() of another comment of this cid must not attach to an instance that is shutting
        // down, it would never receive an update (issue #595)
        untrackUpdatingComment(this._pkc, this);
        this._commentIpfsloadingOperation?.stop();
        this._clientsManager._cancelTransientFetchRetry();
        if (this._updateRpcSubscriptionId) {
            // Clear the id synchronously, before the awaited unsubscribe round trip, so the
            // deferred attach-and-replay timer from _updateViaRpc (#314) sees the stop immediately
            // instead of replaying buffered events into a stopping comment
            const subscriptionId = this._updateRpcSubscriptionId;
            this._updateRpcSubscriptionId = undefined;
            try {
                await this._pkc._pkcRpcClient!.unsubscribe(subscriptionId);
            } catch (e) {
                log.error("_stopUpdateLoop: Failed to unsubscribe from commentUpdate", e);
            }
            this._setRpcClientState("stopped");
        }

        // clean up _communityForUpdating subscriptions
        if (this._communityForUpdating) {
            // this post instance is pkc._updatingComments[cid] and it's updating
            // Released before the await: a stop() overlapping this one (destroy() while a reply's stop() cascades
            // into this post) must find nothing left to clean up (#695)
            const communityForUpdating = this._communityForUpdating;
            this._communityForUpdating = undefined;
            await this._clientsManager.cleanUpUpdatingCommunityInstance(communityForUpdating);
            this._invalidCommentUpdateMfsPaths.clear();
        }

        if (this._postForUpdating) {
            // this reply instance is subscribed to an updating post
            // Released before the await, like _communityForUpdating above: an overlapping stop() must not release the
            // post a second time (#695)
            const postForUpdating = this._postForUpdating;
            this._postForUpdating = undefined;
            await this._clientsManager.cleanUpUpdatingPostInstance(postForUpdating);
        }

        if (this._updatingCommentInstance) {
            // this post|reply instance is subscribed to pkc._updatingComments[cid]

            const owner = this._updatingCommentInstance.comment;
            if (this._pkc._updatingComments.has(owner)) detachRpcStartup(owner, this);
            this._updatingState = this._updatingCommentInstance.comment.updatingState; // need to capture the last updating state before stopping
            this._updatingCommentInstance.comment.removeListener("statechange", this._updatingCommentInstance.statechange);
            this._updatingCommentInstance.comment.removeListener("updatingstatechange", this._updatingCommentInstance.updatingstatechange);
            this._updatingCommentInstance.comment.removeListener("update", this._updatingCommentInstance.update);
            this._updatingCommentInstance.comment.removeListener("error", this._updatingCommentInstance.error);

            const clientKeys = keys(this.clients);

            for (const clientType of clientKeys)
                if (this.clients[clientType])
                    for (const clientUrl of Object.keys(this.clients[clientType])) this.clients[clientType][clientUrl].unmirror();

            this._updatingCommentInstance.comment._numOfListenersForUpdatingInstance--;
            if (
                this._updatingCommentInstance.comment._numOfListenersForUpdatingInstance === 0 &&
                this._updatingCommentInstance.comment.state !== "stopped"
            ) {
                log("_stopUpdateLoop: Cleaning up pkc._updatingComments", this.cid, "There are no comments using it for updates");
                await this._updatingCommentInstance.comment.stop();
            } else if (
                this._updatingCommentInstance.comment._numOfListenersForUpdatingInstance === 0 &&
                this._updatingCommentInstance.comment.state === "stopped" &&
                findUpdatingComment(this._pkc, { cid: this.cid }) === this._updatingCommentInstance.comment
            ) {
                // No listeners left and the updating comment is already stopped; remove the stale entry
                untrackUpdatingComment(this._pkc, this._updatingCommentInstance.comment);
            }
            this._updatingCommentInstance = undefined;
        }
        this._clearStopAbortController();
    }

    /**
     * Stop the updates started by `update()`, or the publishing started by `publish()`. Always await it before calling
     * `update()` again on the same comment: an `update()` made while `stop()` is still running can be ignored or undone by it.
     */
    override async stop() {
        // Before "stopped" is announced and before any await, see _stopUpdateLoop() (issue #595)
        untrackUpdatingComment(this._pkc, this);
        const updateAttempt = ++this._updateAttempt; // an update() start-up still awaiting sees it is stale and leaves this comment alone
        this._abortStopOperations(
            `Aborting comment operations for ${this.cid || this.author?.address || "comment"} because comment.stop() was called`
        );
        const isPublishing = () => this.state === "publishing"; // read again after an await, where the state can have changed
        if (isPublishing()) {
            await super.stop();
            // A verdict recorded before this stop() still lands while the teardown above is awaited, and its listener may
            // have called update(). That update() came after this stop(), so the rest of this stop() must not undo it
            if (updateAttempt !== this._updateAttempt) return;
            this._setStateWithEmission("stopped");
        } else {
            // The state is written after the await, not before it: until the update loop is stopped below, this is still
            // an updating comment, and an update() called meanwhile has to see that and do nothing
            await this._cancelBackgroundCommunityRefresh();
            // A publish() called right after a stop() that was not awaited set "publishing", which this stop() has no
            // business undoing
            if (!isPublishing()) this._setStateWithEmission("stopped");
        }
        await this._stopUpdateLoop();
        this.replies._stop();
        this._setUpdatingStateWithEmissionIfNewState("stopped");
    }

    protected override async _validateSignatureHook() {
        const stopAbortController = this._createStopAbortController();
        const commentObj = JSON.parse(JSON.stringify(this.raw.pubsubMessageToPublish!)); // Stringify so it resembles messages from pubsub
        try {
            const signatureValidity = await verifyCommentPubsubMessage({
                comment: commentObj,
                resolveAuthorNames: this._pkc.resolveAuthorNames,
                clientsManager: this._clientsManager,
                abortSignal: stopAbortController.signal
            });
            if (!signatureValidity.valid) throw new PKCError("ERR_SIGNATURE_IS_INVALID", { signatureValidity });
        } finally {
            if (this.state !== "updating") this._clearStopAbortController();
        }
    }
}
