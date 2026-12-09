import { OptionsToLoadFromGateway, PreResolveNameResolverOptions } from "../../clients/base-client-manager.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import type { PageIpfs, PageTypeJson } from "../../pages/types.js";
import type { CommunityIpfsType } from "../../community/types.js";
import { NameResolverClient } from "../../clients/name-resolver-client.js";
import { Comment } from "./comment.js";
import { clone, keys } from "remeda";
import type { CommentIpfsType, CommentUpdateType } from "./types.js";
import {
    parseCommentIpfsSchemaWithPKCErrorIfItFails,
    parseCommentUpdateSchemaWithPKCErrorIfItFails,
    parseJsonWithPKCErrorIfFails
} from "../../schema/schema-util.js";
import { FailedToFetchCommentUpdateFromGatewaysError, FailedToFetchPageIpfsFromGatewaysError, PKCError } from "../../pkc-error.js";
import { verifyCommentIpfs, verifyCommentUpdate } from "../../signer/signatures.js";
import { getPKCAddressFromPublicKeySync } from "../../signer/util.js";
import {
    getPostUpdateTimestampRange,
    hideClassPrivateProps,
    ipnsNameToIpnsOverPubsubTopic,
    isAbortError,
    isIpns,
    linkAbortSignals,
    resolveWhenPredicateIsTrue,
    throwIfAbortSignalAborted
} from "../../util.js";
import { PublicationClientsManager } from "../publication-client-manager.js";
import { MAX_FILE_SIZE_BYTES_FOR_COMMENT_UPDATE } from "../../constants.js";
import { RemoteCommunity } from "../../community/remote-community.js";
import { findCommentInPageInstance, findCommentInPageInstanceRecursively, findCommentInParsedPages } from "../../pages/util.js";
import {
    CommentIpfsGatewayClient,
    CommentKuboPubsubClient,
    CommentKuboRpcClient,
    CommentLibp2pJsClient,
    CommentPKCRpcStateClient
} from "./comment-clients.js";
import { PKC } from "../../pkc/pkc.js";
import type { PublicationEvents } from "../types.js";
import { InflightResourceTypes } from "../../util/inflight-fetch-manager.js";
import { loadAllPagesUnderCommunityToFindComment } from "./comment-util.js";
import {
    findStartedCommunity,
    findUpdatingComment,
    findUpdatingCommunity,
    listStartedCommunities,
    listUpdatingCommunities,
    untrackUpdatingComment
} from "../../pkc/tracked-instance-registry-util.js";

// Backoff of the retry that follows a CommentUpdate lookup failing while fetching (issue #515): the delay doubles from
// the minimum with each failed attempt in a row, up to the maximum
const TRANSIENT_FETCH_RETRY_MIN_DELAY_MS = 1000;
const TRANSIENT_FETCH_RETRY_MAX_DELAY_MS = 30_000;

// A parent page that was fetched and is wrong in itself. The same page cid always holds the same bytes, so fetching it
// again cannot help; every other page fetch failure is a loading problem and is retried.
const PARENT_PAGE_ERROR_CODES_NOT_WORTH_A_RETRY: ReadonlySet<string> = new Set([
    "ERR_REPLIES_PAGE_IS_INVALID",
    "ERR_POSTS_PAGE_IS_INVALID",
    "ERR_PAGE_SIGNATURE_IS_INVALID",
    "ERR_PAGE_COMMENT_IS_INVALID",
    "ERR_INVALID_PAGE_IPFS_SCHEMA",
    "ERR_CALCULATED_CID_DOES_NOT_MATCH",
    "ERR_OVER_DOWNLOAD_LIMIT",
    "ERR_INVALID_JSON"
]);

// Why a reply's search through its parent's pages ended without its CommentUpdate. Carried as `details.reason` of
// ERR_FAILED_TO_FIND_REPLY_COMMENT_UPDATE_WITHIN_PARENT_COMMENT_PAGE_CIDS
export type ReplyPageSearchFailureReason = "page-fetch-failed" | "page-invalid" | "reply-not-in-pages" | "sort-not-in-page-cids";

export function isParentPageFetchErrorWorthARetry(err: PKCError | Error): boolean {
    if (!(err instanceof PKCError)) return false; // not an error we recognize as a loading problem
    if (PARENT_PAGE_ERROR_CODES_NOT_WORTH_A_RETRY.has(err.code)) return false;
    if (err instanceof FailedToFetchPageIpfsFromGatewaysError) {
        // Worth a retry as long as one gateway failed for a reason other than the page itself
        for (const gatewayError of Object.values(err.details.gatewayToError))
            if (isParentPageFetchErrorWorthARetry(gatewayError as PKCError | Error)) return true;
        return false;
    }
    return true;
}

type NewCommentUpdate =
    | { commentUpdate: CommentUpdateType; commentUpdateIpfsPath: NonNullable<Comment["_commentUpdateIpfsPath"]> }
    | undefined;

// What a postUpdates lookup resolves to when every folder the post could be in was read and none has an entry for it.
// The folders are named by their cids, so that holds for as long as the community record does: nothing failed to load,
// and there is nothing to retry against the same record.
const POST_NOT_IN_POST_UPDATES = "post-not-in-post-updates";
type PostUpdatesLookupResult = NewCommentUpdate | typeof POST_NOT_IN_POST_UPDATES;

// Re-exported so every caller that has always imported the cap from here keeps working
export { MAX_FILE_SIZE_BYTES_FOR_COMMENT_UPDATE };

export class CommentClientsManager extends PublicationClientsManager {
    override clients!: {
        ipfsGateways: { [ipfsGatewayUrl: string]: CommentIpfsGatewayClient };
        kuboRpcClients: { [ipfsClientUrl: string]: CommentKuboRpcClient };
        pubsubKuboRpcClients: { [pubsubClientUrl: string]: CommentKuboPubsubClient };
        pkcRpcClients: Record<string, CommentPKCRpcStateClient>;
        libp2pJsClients: { [libp2pJsClientKey: string]: CommentLibp2pJsClient };
        nameResolvers: { [resolverKey: string]: NameResolverClient };
    };
    private _postForUpdating?: {
        comment: Comment;
        ipfsGatewayListeners?: Record<string, Parameters<Comment["clients"]["ipfsGateways"][string]["on"]>[1]>;
        kuboRpcListeners?: Record<string, Parameters<Comment["clients"]["kuboRpcClients"][string]["on"]>[1]>;
        libp2pJsClientListeners?: Record<string, Parameters<Comment["clients"]["libp2pJsClients"][string]["on"]>[1]>;
        nameResolverListeners?: Record<string, Parameters<Comment["clients"]["nameResolvers"][string]["on"]>[1]>;
    } & Pick<PublicationEvents, "error" | "updatingstatechange" | "update"> = undefined;
    private _comment: Comment;
    private _parentFirstPageCidsAlreadyLoaded: Set<string>;
    private _fetchingUpdateForReplyUsingPageCidsPromise?:
        | ReturnType<CommentClientsManager["usePageCidsOfParentToFetchCommentUpdateForReply"]>
        | undefined;
    // Aborted when `handleUpdateEventFromCommunity` / `handleUpdateEventFromPostToFetchReplyCommentUpdate`
    // is re-entered with newer parent state. Any in-flight retry loop for the previous invocation
    // honours this signal and bails early, so we don't keep retrying a stale postUpdate path or page CID
    // when the parent has already moved on.
    private _freshHandlerAbortController?: AbortController;
    // The pending retry of a CommentUpdate lookup that failed while fetching (issue #515). Such a failure is not followed
    // by an update event of the community or the post unless one of them changes, so without a retry of its own the
    // comment would wait for that change, on a quiet community for good.
    private _transientFetchRetry: { attempts: number; timer?: ReturnType<typeof setTimeout> } = { attempts: 0 };
    // Counts the CommentUpdate lookups started by the update handlers. A lookup that finds a newer one started while it
    // was running was replaced by it, and leaves the retry and its backoff to that one
    private _commentUpdateLookupsStarted = 0;

    // One child per parent (issue #493): a reply line that also concerns its parent (the parent's page cids, the
    // post's update event) adds { parentCid } on top of the comment's { signature, cid }. Created lazily, re-created
    // only if the parentCid changes, so it is never a child per call.
    private _parentLog?: { parentCid: string; log: Logger };

    constructor(comment: Comment) {
        super(comment);
        this._comment = comment;
        this._fetchingUpdateForReplyUsingPageCidsPromise = undefined;
        this._parentFirstPageCidsAlreadyLoaded = new Set<string>();
        hideClassPrivateProps(this);
    }

    // Aborts any in-flight retry (so stale fetches give up quickly) and returns a fresh signal for
    // the new handler invocation. Call at the top of `handleUpdateEventFromCommunity` /
    // `handleUpdateEventFromPostToFetchReplyCommentUpdate`.
    private _resetFreshHandlerAbortController() {
        if (this._freshHandlerAbortController) this._freshHandlerAbortController.abort();
        this._freshHandlerAbortController = new AbortController();
    }

    // Called when the comment stops and when a lookup settles without a fetch failure. Also forgets how many attempts
    // failed in a row, so the next failure starts the backoff over.
    _cancelTransientFetchRetry() {
        clearTimeout(this._transientFetchRetry.timer);
        this._transientFetchRetry = { attempts: 0 };
    }

    // Drops the pending retry and keeps the count of failed attempts: the lookup that replaces it resets the count if it
    // settles without a fetch failure, and carries the backoff on if it fails too. The timer is forgotten as well as
    // cleared, since "no retry pending" is what lets that lookup reset the count.
    private _dropPendingTransientFetchRetry() {
        clearTimeout(this._transientFetchRetry.timer);
        this._transientFetchRetry.timer = undefined;
    }

    // Runs `lookup` again after a backoff that doubles from TRANSIENT_FETCH_RETRY_MIN_DELAY_MS up to
    // TRANSIENT_FETCH_RETRY_MAX_DELAY_MS, for as long as the comment keeps updating. `lookup` is the update handler
    // itself, the same entry a new community record or post update takes, and that entry drops the pending timer: a
    // lookup against newer state replaces the retry of the older one.
    private _scheduleTransientFetchRetry(lookup: () => Promise<void>, log: Logger) {
        clearTimeout(this._transientFetchRetry.timer);
        const delayMs = Math.min(
            TRANSIENT_FETCH_RETRY_MIN_DELAY_MS * 2 ** this._transientFetchRetry.attempts,
            TRANSIENT_FETCH_RETRY_MAX_DELAY_MS
        );
        this._transientFetchRetry.attempts++;
        log.trace("_scheduleTransientFetchRetry: Comment", this._comment.cid, "will retry its CommentUpdate lookup in", delayMs, "ms");
        const timer = setTimeout(() => {
            if (this._transientFetchRetry.timer !== timer) return;
            this._transientFetchRetry.timer = undefined;
            if (this._comment.state !== "updating") return;
            lookup().catch((error) =>
                log.error("_scheduleTransientFetchRetry: Comment", this._comment.cid, "failed to retry its CommentUpdate lookup", error)
            );
        }, delayMs);
        // A pending retry must not keep a process alive that is otherwise done (Node only; a browser timer has no unref)
        if (typeof timer === "object" && "unref" in timer) timer.unref();
        this._transientFetchRetry.timer = timer;
    }

    // Combines the comment's stop signal with the fresh-handler signal, so retries bail on either
    // user-initiated stop or a newer handler invocation superseding this one. Linked with listeners, not
    // AbortSignal.any(): the stop signal lives as long as the comment updates, and on Node 20/22 every
    // AbortSignal.any() over it retained memory until then, once per CommentUpdate fetch (#502). The
    // caller disposes the link when its lookup settles.
    private _combinedAbortSignalForRetry(): { signal: AbortSignal | undefined; dispose: () => void } {
        return linkAbortSignals([this._comment._getStopAbortSignal(), this._freshHandlerAbortController?.signal]);
    }

    protected override _initKuboRpcClients(): void {
        if (this._pkc.clients.kuboRpcClients)
            for (const ipfsUrl of keys(this._pkc.clients.kuboRpcClients))
                this.clients.kuboRpcClients = { ...this.clients.kuboRpcClients, [ipfsUrl]: new CommentKuboRpcClient("stopped") };
    }

    protected override _initLibp2pJsClients(): void {
        for (const libp2pJsClientKey of keys(this._pkc.clients.libp2pJsClients))
            this.clients.libp2pJsClients = { ...this.clients.libp2pJsClients, [libp2pJsClientKey]: new CommentLibp2pJsClient("stopped") };
    }

    protected override _initPKCRpcClients() {
        for (const rpcUrl of keys(this._pkc.clients.pkcRpcClients))
            this.clients.pkcRpcClients = { ...this.clients.pkcRpcClients, [rpcUrl]: new CommentPKCRpcStateClient("stopped") };
    }

    override updateLibp2pJsClientState(newState: CommentLibp2pJsClient["state"], libp2pJsClientKey: string) {
        super.updateLibp2pJsClientState(newState, libp2pJsClientKey);
    }

    override updateKuboRpcState(newState: CommentKuboRpcClient["state"], kuboRpcClientUrl: string) {
        super.updateKuboRpcState(newState, kuboRpcClientUrl);
    }

    override updateGatewayState(newState: CommentIpfsGatewayClient["state"], ipfsGatewayClientUrl: string) {
        super.updateGatewayState(newState, ipfsGatewayClientUrl);
    }

    override updateKuboRpcPubsubState(newState: CommentKuboPubsubClient["state"], pubsubKuboRpcClientUrl: string) {
        super.updateKuboRpcPubsubState(newState, pubsubKuboRpcClientUrl);
    }

    // Resolver methods here
    override preResolveNameResolver(opts: PreResolveNameResolverOptions): void {
        super.preResolveNameResolver(opts);
        if (this._comment.state === "updating") this._comment._setUpdatingStateWithEmissionIfNewState("resolving-author-name"); // Resolving for CommentIpfs and author.address is a domain
    }

    _calculatePathForPostCommentUpdate(folderCid: string, postCid: string) {
        return `${folderCid}/` + postCid + "/update";
    }

    // A post file that is not newer than the CommentUpdate this comment holds is ignored, and if no later cycle
    // publishes a newer one the comment never sees what changed in it (issue #456). Logs both sides of the comparison
    // and where the held one came from: _commentUpdateIpfsPath is only set by a postUpdates load, so a held update
    // taken from a page keeps the path of an older file
    private _logIgnoredNotNewerPostCommentUpdate(log: Logger, path: string, loaded: CommentUpdateType) {
        const held = this._comment.raw.commentUpdate;
        log.trace(`Comment ${this._comment.cid} ignored the CommentUpdate at ${path} as not newer than the one it holds`, {
            loaded: {
                updatedAt: loaded.updatedAt,
                replyCount: loaded.replyCount,
                pageCids: Object.keys(loaded.replies?.pageCids ?? {})
            },
            held: {
                updatedAt: held?.updatedAt,
                replyCount: held?.replyCount,
                pageCids: Object.keys(held?.replies?.pageCids ?? {}),
                lastPostUpdatesPath: this._comment._commentUpdateIpfsPath
            }
        });
    }

    // IPNS-over-pubsub record topic of the comment's community, used to scope bitswap session
    // seed peers when fetching this comment's CIDs through helia (issue #202). Prefer the
    // updating community instance (anchor-aware for delegated/domain communities); otherwise an
    // IPNS community address IS the anchor IPNS name, so the topic is derivable directly.
    // Undefined (unscoped fetch) for a bare cid-only comment whose community isn't known yet.
    private _bitswapSessionSeedScopeIpnsPubsubTopic(): string | undefined {
        if (this._communityForUpdating?.community?.ipnsPubsubTopic) return this._communityForUpdating.community.ipnsPubsubTopic;
        const communityAddress = this._comment.communityAddress;
        if (communityAddress && isIpns(communityAddress)) return ipnsNameToIpnsOverPubsubTopic(communityAddress);
        return undefined;
    }

    _updateKuboRpcClientOrHeliaState(
        newState: CommentKuboRpcClient["state"] | CommentLibp2pJsClient["state"],
        kuboRpcOrHelia: PKC["clients"]["kuboRpcClients"][string] | PKC["clients"]["libp2pJsClients"][string]
    ) {
        if ("_helia" in kuboRpcOrHelia) this.updateLibp2pJsClientState(newState, kuboRpcOrHelia._libp2pJsClientsOptions.key);
        else this.updateKuboRpcState(newState as CommentKuboRpcClient["state"], kuboRpcOrHelia.url);
    }

    // Whether the post's file at `path` is one this comment already judged, told without reading it: the same path, or
    // another folder whose entry for this post resolves to the same cid. A bucket folder's cid changes with any post's
    // activity in it, the cid of this post's file only with this post's CommentUpdate (issue #312). Also returns the
    // resolved cid, for the fetch that follows to record. Throws when the resolve times out (see _resolveIpfsPathToCid).
    private async _isPostUpdateFileAlreadyJudged(
        folderCid: string,
        path: string,
        log: Logger,
        abortSignal: AbortSignal | undefined
    ): Promise<{ alreadyJudged: boolean; cid: string | undefined }> {
        const judged = this._comment._lastJudgedPostUpdate;
        if (judged?.path === path) return { alreadyJudged: true, cid: judged.cid };
        const cid = await this._resolveIpfsPathToCid({
            root: folderCid,
            path: path.slice(folderCid.length + 1),
            timeoutMs: this._pkc._timeouts["comment-update-ipfs"],
            abortSignal,
            log,
            bitswapSessionSeedScopeIpnsPubsubTopic: this._bitswapSessionSeedScopeIpnsPubsubTopic()
        });
        if (cid === undefined || cid !== judged?.cid) return { alreadyJudged: false, cid };
        this._comment._lastJudgedPostUpdate = { path, cid };
        return { alreadyJudged: true, cid };
    }

    // A record's preloaded pages and its postUpdates come from the same publish cycle: the CommentUpdates are written to
    // postUpdates, then the pages are built from the same rows. So when the record's own pages carry the CommentUpdate
    // this post holds, the post's file under that record's postUpdates is the same CommentUpdate, judged without a fetch
    // (issue #312). Only the record's own pages count: another instance's or a parent's pages may come from another record.
    private _markRecordPostUpdateJudgedIfItsPagesHoldTheHeldUpdate(community: RemoteCommunity): boolean {
        const record = community.raw.communityIpfs;
        const postCid = this._comment.postCid;
        const heldUpdatedAt = this._comment.raw?.commentUpdate?.updatedAt;
        if (!record?.postUpdates || !postCid || !this._comment.cid || typeof this._comment.timestamp !== "number") return false;
        const inRecordPages = findCommentInPageInstance(community.posts, this._comment.cid);
        if (!inRecordPages || inRecordPages.commentUpdate.updatedAt !== heldUpdatedAt) return false;
        const [timestampRange] = getPostUpdateTimestampRange(record.postUpdates, this._comment.timestamp);
        if (!timestampRange) return false;
        const path = this._calculatePathForPostCommentUpdate(record.postUpdates[timestampRange], postCid);
        // The cid is learned when one is next resolved; until then the path alone marks the file as judged
        if (this._comment._lastJudgedPostUpdate?.path !== path) this._comment._lastJudgedPostUpdate = { path, cid: undefined };
        return true;
    }

    // A file not newer than the held CommentUpdate is discarded, so it is judged before its signature is verified
    private _isNotNewerThanHeldCommentUpdate(commentUpdate: CommentUpdateType): boolean {
        return commentUpdate.updatedAt <= (this._comment.raw?.commentUpdate?.updatedAt || 0);
    }

    // `abortSignal` is the signal of the handler invocation that started this lookup, taken once: a newer community record
    // aborts it, and the lookup must then stop instead of moving on to its old record's next bucket (issue #312)
    async _fetchPostCommentUpdateIpfsP2P(
        subIpns: CommunityIpfsType,
        timestampRanges: string[],
        log: Logger,
        abortSignal: AbortSignal | undefined
    ): Promise<PostUpdatesLookupResult> {
        // only get new CommentUpdates
        // not interested in CommentUpdate we already fetched before
        const attemptedPathsToLoadErrors: Record<string, Error> = {};
        const pathsNotInTheirFolder: string[] = [];
        const kuboRpcOrHelia = this.getDefaultKuboRpcClientOrHelia();

        for (const timestampRange of timestampRanges) {
            const folderCid = subIpns.postUpdates![timestampRange];
            const path = this._calculatePathForPostCommentUpdate(folderCid, this._comment.postCid!);
            throwIfAbortSignalAborted(abortSignal);
            let judgedLookup: { alreadyJudged: boolean; cid: string | undefined };
            try {
                judgedLookup = await this._isPostUpdateFileAlreadyJudged(folderCid, path, log, abortSignal);
            } catch (e) {
                throwIfAbortSignalAborted(abortSignal);
                if (e instanceof PKCError && e.code === "ERR_IPFS_PATH_NOT_IN_FOLDER") {
                    // The folder was read and has no entry for the post: not a failure to load, and a fetch would
                    // only be told the same
                    log.trace(
                        "_fetchPostCommentUpdateIpfsP2P: Post",
                        this._comment.cid,
                        "has no CommentUpdate at",
                        path,
                        "trying the next timestamp range"
                    );
                    pathsNotInTheirFolder.push(path);
                    continue;
                }
                // The resolve timed out walking this folder; a fetch would wait out the same timeout on the same blocks
                log.trace(`Timed out resolving CommentUpdate path (${path}) with IPFS P2P. Trying the next timestamp range`);
                attemptedPathsToLoadErrors[path] = <Error>e;
                continue;
            }
            const { alreadyJudged, cid } = judgedLookup;
            throwIfAbortSignalAborted(abortSignal); // the resolve gives up silently when superseded or stopped
            if (alreadyJudged) {
                log.trace("Comment", this._comment.cid, "already judged the CommentUpdate at", path, "skipping it");
                return undefined;
            }
            this._comment._setUpdatingStateWithEmissionIfNewState("fetching-update-ipfs");
            this._updateKuboRpcClientOrHeliaState("fetching-update-ipfs", kuboRpcOrHelia);
            let res: string;
            const commentUpdateTimeoutMs = this._pkc._timeouts["comment-update-ipfs"];
            try {
                res = await this._retryTransientP2PFetch(
                    () =>
                        this._fetchCidP2P(path, {
                            maxFileSizeBytes: MAX_FILE_SIZE_BYTES_FOR_COMMENT_UPDATE,
                            timeoutMs: commentUpdateTimeoutMs,
                            abortSignal,
                            bitswapSessionSeedScopeIpnsPubsubTopic: this._bitswapSessionSeedScopeIpnsPubsubTopic()
                        }),
                    { abortSignal, log, context: `post-update ${path}` }
                );
            } catch (e) {
                throwIfAbortSignalAborted(abortSignal); // superseded or stopped: not a failure to try the next range for
                if (e instanceof PKCError && !this._shouldWeFetchCommentUpdateFromNextTimestamp(e)) {
                    // Not a failure to load: the file was fetched and is wrong in itself (over the download limit). The
                    // same path holds the same bytes, so it ends the lookup, as it does when a gateway reports it
                    this._comment._invalidCommentUpdateMfsPaths.add(path);
                    e.details = { ...e.details, commentUpdatePath: path, postCid: this._comment.cid };
                    throw e;
                }
                // failed to load the record, maybe our node is offline or the content is unreachable
                log.trace(`Failed to fetch CommentUpdate from path (${path}) with IPFS P2P. Trying the next timestamp range`);
                attemptedPathsToLoadErrors[path] = <Error>e;
                continue;
            } finally {
                this._updateKuboRpcClientOrHeliaState("stopped", kuboRpcOrHelia);
            }
            try {
                const commentUpdate = parseCommentUpdateSchemaWithPKCErrorIfItFails(parseJsonWithPKCErrorIfFails(res));
                if (this._isNotNewerThanHeldCommentUpdate(commentUpdate)) {
                    this._comment._lastJudgedPostUpdate = { path, cid };
                    this._logIgnoredNotNewerPostCommentUpdate(log, path, commentUpdate);
                    return undefined;
                }
                await this._throwIfCommentUpdateHasInvalidSignature(commentUpdate, subIpns);
                this._comment._lastJudgedPostUpdate = { path, cid };
                return { commentUpdate, commentUpdateIpfsPath: path };
            } catch (e) {
                // there's a problem with the record itself, could be signature or schema or bad json
                this._comment._invalidCommentUpdateMfsPaths.add(path);
                if (e instanceof PKCError) e.details = { ...e.details, commentUpdatePath: path, postCid: this._comment.cid };
                throw e;
            }
        }
        // Only when every folder was read: one that failed to load may be the one that has the post
        if (pathsNotInTheirFolder.length === timestampRanges.length) return POST_NOT_IN_POST_UPDATES;
        throw new PKCError("ERR_FAILED_TO_FETCH_COMMENT_UPDATE_FROM_ALL_POST_UPDATES_RANGES", {
            timestampRanges,
            attemptedPathsToLoadErrors,
            pathsNotInTheirFolder,
            postCid: this._comment.cid,
            commentDepth: this._comment.depth
        });
    }

    // A gateway does not hand over the folder's blocks, so "the folder was read and lacks the post" is taken from the
    // gateways' word: every configured gateway answered HTTP 404 for the path. One that timed out, failed to connect
    // or answered anything else has not answered about the folder, and the lookup is then a loading failure
    private _didEveryGatewayAnswerNotFound(err: unknown): boolean {
        if (!(err instanceof FailedToFetchCommentUpdateFromGatewaysError)) return false;
        const gatewayUrls = Object.keys(this._pkc.clients.ipfsGateways);
        return (
            gatewayUrls.length > 0 &&
            gatewayUrls.every((gatewayUrl) => {
                const gatewayError = err.details.gatewayToError[gatewayUrl];
                return gatewayError?.code === "ERR_FAILED_TO_FETCH_IPFS_VIA_GATEWAY" && gatewayError.details?.status === 404;
            })
        );
    }

    _shouldWeFetchCommentUpdateFromNextTimestamp(err: PKCError | Error): boolean {
        // Is there a problem with the record itself, or is this an issue with fetching?
        if (!(err instanceof PKCError)) return false; // If it's not a recognizable error, then we throw to notify the user
        if (
            err.code === "ERR_COMMENT_UPDATE_SIGNATURE_IS_INVALID" ||
            err.code === "ERR_INVALID_COMMENT_UPDATE_SCHEMA" ||
            err.code === "ERR_OVER_DOWNLOAD_LIMIT" ||
            err.code === "ERR_INVALID_JSON"
        )
            return false; // These errors means there's a problem with the record itself, not the loading

        if (err instanceof FailedToFetchCommentUpdateFromGatewaysError) {
            // If all gateway errors are due to the record itself, then we throw an error and don't jump to the next timestamp
            for (const gatewayError of Object.values(err.details.gatewayToError))
                if (this._shouldWeFetchCommentUpdateFromNextTimestamp(gatewayError)) return true; // if there's at least one gateway whose error is not due to the record
            return false; // if all gateways have issues with the record validity itself, then we stop fetching
        }

        return true;
    }

    private async _throwIfCommentUpdateHasInvalidSignature(commentUpdate: CommentUpdateType, communityIpfs: CommunityIpfsType) {
        if (!this._comment.raw.comment) throw Error("Can't validate comment update when CommentIpfs hasn't been loaded");
        if (!this._comment.cid) throw Error("can't validate comment update when cid is not defined");
        if (!this._comment.postCid) throw Error("can't validate comment update when postCid is not defined");
        const verifyOptions = {
            update: commentUpdate,
            resolveAuthorNames: this._pkc.resolveAuthorNames,
            clientsManager: this,
            community: {
                publicKey: getPKCAddressFromPublicKeySync(communityIpfs.signature.publicKey),
                name: communityIpfs.name,
                signature: communityIpfs.signature
            },
            comment: { ...this._comment.raw.comment, cid: this._comment.cid, postCid: this._comment.postCid },
            validatePages: this._pkc.validatePages,
            validateUpdateSignature: true,
            abortSignal: this._comment._getStopAbortSignal(),
            log: this._log
        };
        const signatureValidity = await verifyCommentUpdate(verifyOptions);
        if (!signatureValidity.valid)
            throw new PKCError("ERR_COMMENT_UPDATE_SIGNATURE_IS_INVALID", {
                signatureValidity,
                verifyOptions
            });
    }

    // `abortSignal`: see _fetchPostCommentUpdateIpfsP2P
    async _fetchPostCommentUpdateFromGateways(
        subIpns: CommunityIpfsType,
        timestampRanges: string[],
        log: Logger,
        abortSignal: AbortSignal | undefined
    ): Promise<PostUpdatesLookupResult> {
        const attemptedPathsToLoadErrors: Record<string, Error> = {};
        const pathsNotInTheirFolder: string[] = [];

        let commentUpdate: CommentUpdateType | undefined;

        const validateCommentFromGateway: OptionsToLoadFromGateway["validateGatewayResponseFunc"] = async (res) => {
            if (typeof res.resText !== "string") throw Error("Gateway response has no body");
            const commentUpdateBeforeSignature = parseCommentUpdateSchemaWithPKCErrorIfItFails(parseJsonWithPKCErrorIfFails(res.resText));
            // Verified even when not newer: a gateway's body is not checked against the folder, and an unverified one
            // would be remembered as judged
            await this._throwIfCommentUpdateHasInvalidSignature(commentUpdateBeforeSignature, subIpns);
            commentUpdate = commentUpdateBeforeSignature; // at this point, we know the gateway has provided a valid comment update and we can use it
        };

        for (const timestampRange of timestampRanges) {
            // We're validating schema and signature here for every gateway because it's not a regular cid whose content we can verify to match the cid

            const folderCid = subIpns.postUpdates![timestampRange];
            const path = this._calculatePathForPostCommentUpdate(folderCid, this._comment.postCid!);
            throwIfAbortSignalAborted(abortSignal);
            const { alreadyJudged, cid } = await this._isPostUpdateFileAlreadyJudged(folderCid, path, log, abortSignal);
            throwIfAbortSignalAborted(abortSignal); // the resolve gives up silently when superseded or stopped
            if (alreadyJudged) {
                log.trace("Comment", this._comment.cid, "already judged the CommentUpdate at", path, "skipping it");
                return undefined;
            }
            this._comment._setUpdatingStateWithEmissionIfNewState("fetching-update-ipfs");

            try {
                // Validate the Comment Update within the gateway fetching algo
                // fetchFromMultipleGateways will throw if all gateways failed to load the record
                await this.fetchFromMultipleGateways({
                    recordIpfsType: "ipfs",
                    root: folderCid,
                    path: path.replace(`${folderCid}/`, ""),
                    recordPKCType: "comment-update",
                    validateGatewayResponseFunc: validateCommentFromGateway,
                    log,
                    maxFileSizeBytes: MAX_FILE_SIZE_BYTES_FOR_COMMENT_UPDATE,
                    timeoutMs: this._pkc._timeouts["comment-update-ipfs"],
                    abortSignal
                });
                if (!commentUpdate) throw Error("Failed to load comment update from gateways. This is a critical logic error");
                this._comment._lastJudgedPostUpdate = { path, cid };
                if (!this._isNotNewerThanHeldCommentUpdate(commentUpdate)) return { commentUpdate, commentUpdateIpfsPath: path };
                this._logIgnoredNotNewerPostCommentUpdate(log, path, commentUpdate);
                return undefined;
            } catch (e) {
                throwIfAbortSignalAborted(abortSignal); // superseded or stopped: not a failure to try the next range for
                if (this._didEveryGatewayAnswerNotFound(e)) {
                    log.trace(
                        "_fetchPostCommentUpdateFromGateways: Post",
                        this._comment.cid,
                        "has no CommentUpdate at",
                        path,
                        "trying the next timestamp range"
                    );
                    pathsNotInTheirFolder.push(path);
                    continue;
                }
                // We need to find out if it's loading error, and if it is we just move on to the next timestamp range
                // If it's a schema or signature error we should stop and throw
                if (this._shouldWeFetchCommentUpdateFromNextTimestamp(<PKCError>e)) {
                    attemptedPathsToLoadErrors[path] = <Error>e;
                    log.trace(`Failed to fetch CommentUpdate from path (${path}) from gateways. Trying the next timestamp range`);
                    continue;
                } else {
                    // non retriable error
                    // a problem with the record itself, bad signature/schema/etc
                    this._comment._invalidCommentUpdateMfsPaths.add(path);
                    throw e;
                }
            }
        }
        // Only when every folder was read: one that failed to load may be the one that has the post
        if (pathsNotInTheirFolder.length === timestampRanges.length) return POST_NOT_IN_POST_UPDATES;
        throw new PKCError("ERR_FAILED_TO_FETCH_COMMENT_UPDATE_FROM_ALL_POST_UPDATES_RANGES", {
            timestampRanges,
            attemptedPathsToLoadErrors,
            pathsNotInTheirFolder,
            commentCid: this._comment.cid,
            commentDepth: this._comment.depth
        });
    }

    _useLoadedCommentUpdateIfNewInfo(
        loadedCommentUpdate: NonNullable<NewCommentUpdate> | Pick<NonNullable<NewCommentUpdate>, "commentUpdate">,
        community: Pick<CommunityIpfsType, "signature">,
        log: Logger
    ) {
        if ((this._comment.raw.commentUpdate?.updatedAt || 0) < loadedCommentUpdate.commentUpdate.updatedAt) {
            log(`${this._comment.depth === 0 ? "Post" : "Reply"} (${this._comment.cid}) received a new CommentUpdate`);
            this._comment._initCommentUpdate(loadedCommentUpdate.commentUpdate, community);
            if ("commentUpdateIpfsPath" in loadedCommentUpdate)
                this._comment._commentUpdateIpfsPath = loadedCommentUpdate.commentUpdateIpfsPath;
            this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                newUpdatingState: "succeeded",
                event: { name: "update", args: [this._comment] }
            });
            return true;
        } else return false;
    }

    // Returns "fetch-failed" when the lookup failed while fetching and is worth another attempt against the same record
    async useCommunityPostUpdatesToFetchCommentUpdateForPost(subIpfs: CommunityIpfsType): Promise<"fetch-failed" | undefined> {
        const log = this._log;
        if (!subIpfs.postUpdates) {
            throw new PKCError("ERR_COMMUNITY_HAS_NO_POST_UPDATES", { subIpfs, postCid: this._comment.cid });
        }

        const postCid = this._comment.postCid;
        if (!postCid) throw Error("comment.postCid needs to be defined to fetch comment update");
        const postTimestamp = this._comment.timestamp;
        if (typeof postTimestamp !== "number") throw Error("Post timestamp is not defined by the time we're fetching from postUpdates");
        const timestampRanges = getPostUpdateTimestampRange(subIpfs.postUpdates, postTimestamp);
        if (timestampRanges.length === 0) throw Error("Post has no timestamp range bucket");

        // Taken once for the whole lookup: read again later it would be a newer invocation's signal (issue #312)
        const linkedAbortSignal = this._combinedAbortSignalForRetry();
        const abortSignal = linkedAbortSignal.signal;
        let newCommentUpdate: PostUpdatesLookupResult;
        try {
            if (Object.keys(this._pkc.clients.kuboRpcClients).length > 0 || Object.keys(this._pkc.clients.libp2pJsClients).length > 0) {
                newCommentUpdate = await this._fetchPostCommentUpdateIpfsP2P(subIpfs, timestampRanges, log, abortSignal);
            } else {
                newCommentUpdate = await this._fetchPostCommentUpdateFromGateways(subIpfs, timestampRanges, log, abortSignal);
            }
        } catch (e) {
            if (e instanceof Error) {
                if (isAbortError(e)) return;
                if (this._shouldWeFetchCommentUpdateFromNextTimestamp(<PKCError>e)) {
                    // this is a retriable error
                    // could be problems loading from the network or gateways
                    log.trace(
                        `useCommunityPostUpdatesToFetchCommentUpdate: Post`,
                        this._comment.cid,
                        "Failed to load CommentUpdate. Will retry later",
                        e
                    );
                    this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                        newUpdatingState: "waiting-retry",
                        event: { name: "error", args: [e] }
                    });
                    return "fetch-failed";
                } else {
                    // non retriable error, problem with schema/signature
                    log.error(
                        "useCommunityPostUpdatesToFetchCommentUpdate: Received a non retriable error when attempting to load post commentUpdate. Will be emitting error",
                        this._comment.cid!,
                        e
                    );
                    this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                        newUpdatingState: "failed",
                        event: { name: "error", args: [e] }
                    });
                }
            }
            return;
        } finally {
            linkedAbortSignal.dispose();
        }
        if (newCommentUpdate === POST_NOT_IN_POST_UPDATES) {
            // Nothing failed to load: the record's postUpdates don't hold the post (yet). The next record is checked again
            log(
                "useCommunityPostUpdatesToFetchCommentUpdate: Post",
                this._comment.cid,
                "is not under the postUpdates of this community record"
            );
            this._comment._setUpdatingStateWithEmissionIfNewState("waiting-retry");
        } else if (newCommentUpdate) {
            this._useLoadedCommentUpdateIfNewInfo(newCommentUpdate, subIpfs, log);
        } else if (newCommentUpdate === undefined) {
            log.trace(
                `useCommunityPostUpdatesToFetchCommentUpdate: Comment`,
                this._comment.cid,
                "has no newer CommentUpdate under postUpdates"
            );
            this._comment._setUpdatingStateWithEmissionIfNewState("waiting-retry");
        }
        return undefined;
    }

    private async _fetchRawCommentCidIpfsP2P(cid: string): Promise<string> {
        const kuboRpcOrHelia = this.getDefaultKuboRpcClientOrHelia();
        this._updateKuboRpcClientOrHeliaState("fetching-ipfs", kuboRpcOrHelia);
        let commentRawString: string;
        const commentTimeoutMs = this._pkc._timeouts["comment-ipfs"];
        try {
            commentRawString = await this._fetchCidP2P(cid, {
                maxFileSizeBytes: 1024 * 1024,
                timeoutMs: commentTimeoutMs,
                abortSignal: this._comment._getStopAbortSignal(),
                bitswapSessionSeedScopeIpnsPubsubTopic: this._bitswapSessionSeedScopeIpnsPubsubTopic()
            });
        } catch (e) {
            //@ts-expect-error
            e.details = { ...e.details, commentCid: cid, commentTimeoutMs };
            throw e;
        } finally {
            this._updateKuboRpcClientOrHeliaState("stopped", kuboRpcOrHelia);
        }

        return commentRawString;
    }

    private async _fetchCommentIpfsFromGateways(parentCid: string): Promise<string> {
        // We only need to validate once, because with Comment Ipfs the fetchFromMultipleGateways already validates if the response is the same as its cid

        const log = this._log;
        const res = await this.fetchFromMultipleGateways({
            recordIpfsType: "ipfs",
            recordPKCType: "comment",
            root: parentCid,
            validateGatewayResponseFunc: async () => {},
            log,
            maxFileSizeBytes: 1024 * 1024,
            timeoutMs: this._pkc._timeouts["comment-ipfs"],
            abortSignal: this._comment._getStopAbortSignal()
        });
        return res.resText;
    }

    private async _throwIfCommentIpfsIsInvalid(commentIpfs: CommentIpfsType, commentCid: string) {
        // Can potentially throw if resolver if not working
        const verificationOpts = {
            comment: commentIpfs,
            resolveAuthorNames: this._pkc.resolveAuthorNames,
            clientsManager: this,
            calculatedCommentCid: commentCid,
            communityPublicKeyFromInstance: this._comment.communityPublicKey,
            communityNameFromInstance: this._comment.communityName,
            abortSignal: this._comment._getStopAbortSignal()
        };
        const commentIpfsValidation = await verifyCommentIpfs(verificationOpts);
        if (!commentIpfsValidation.valid)
            throw new PKCError("ERR_COMMENT_IPFS_SIGNATURE_IS_INVALID", { commentIpfsValidation, verificationOpts });
    }

    async _fetchCommentIpfsFromPages() {
        // this code below won't be executed by a post, and instead it will be a reply
        // what do we do if we don't have parentCid?

        // - download all comments under a community and look for our specific comment
        if (!this._comment.communityAddress) throw Error("Comment communityAddress should be defined");
        if (!this._comment.cid) throw Error("Comment cid should be defined");
        const community = await this._pkc.createCommunity({
            name: this._comment.communityName,
            publicKey: this._comment.communityPublicKey
        });

        const abortController = new AbortController();
        const abortIfNeeded = async () => {
            if (!abortController.signal.aborted) abortController.abort();
            if (community.state === "updating") await community.stop();
        };
        const onCommentUpdate = async () => {
            if (this._comment.raw.comment) await abortIfNeeded();
        };
        const onStateChange = async (newState: Comment["state"]) => {
            if (newState === "stopped") await abortIfNeeded();
        };

        this._comment.on("update", onCommentUpdate);
        this._comment.on("statechange", onStateChange);

        if (this._comment.state === "stopped" || this._pkc.destroyed) return;
        try {
            if (abortController.signal.aborted) return;
            await community.update();
            await new Promise<void>((resolve, reject) => {
                const abortError = () => {
                    const error = new Error("The operation was aborted");
                    error.name = "AbortError";
                    return error;
                };
                const cleanup = () => {
                    community.removeListener("update", onUpdate);
                    abortController.signal.removeEventListener("abort", onAbort);
                };
                const onAbort = () => {
                    cleanup();
                    reject(abortError());
                };
                const onUpdate = async () => {
                    try {
                        if (typeof community.updatedAt === "number") {
                            cleanup();
                            resolve();
                        }
                    } catch (error) {
                        cleanup();
                        reject(error as Error);
                    }
                };
                if (abortController.signal.aborted) {
                    reject(abortError());
                    return;
                }
                abortController.signal.addEventListener("abort", onAbort);
                community.on("update", onUpdate);
                void onUpdate();
            });

            await community.stop();

            const commentAfterSearchingAllPages = await loadAllPagesUnderCommunityToFindComment({
                community: community,
                commentCidToFind: this._comment.cid,
                postCid: this._comment.postCid,
                parentCid: this._comment.parentCid,
                signal: abortController.signal,
                log: this._log
            });
            if (commentAfterSearchingAllPages) {
                if (!this._comment.raw.comment) {
                    this._comment._initIpfsProps(commentAfterSearchingAllPages.comment);
                    this._comment.emit("update", this._comment);
                }
                if ((this._comment.updatedAt || 0) < commentAfterSearchingAllPages.commentUpdate.updatedAt)
                    this._comment._initCommentUpdate(commentAfterSearchingAllPages.commentUpdate, community.raw.communityIpfs);
            }
        } catch (err) {
            if ((err as Error)?.name !== "AbortError") throw err;
        } finally {
            this._comment.removeListener("update", onCommentUpdate);
            this._comment.removeListener("statechange", onStateChange);
        }
    }

    // We're gonna fetch Comment Ipfs, and verify its signature and schema
    async fetchAndVerifyCommentCid(cid: string): Promise<CommentIpfsType> {
        const cachedComment = this._pkc._memCaches.commentIpfs.get(cid);
        if (cachedComment) {
            this._log.trace("fetchAndVerifyCommentCid: Serving comment CID from cache", cid);
            return clone(cachedComment);
        }

        const fetchAndVerify = async () => {
            this._log.trace("fetchAndVerifyCommentCid: Fetching comment CID", cid);
            let commentRawString: string;
            if (Object.keys(this._pkc.clients.kuboRpcClients).length > 0 || Object.keys(this._pkc.clients.libp2pJsClients).length > 0) {
                commentRawString = await this._fetchRawCommentCidIpfsP2P(cid);
            } else commentRawString = await this._fetchCommentIpfsFromGateways(cid);

            const commentIpfs = parseCommentIpfsSchemaWithPKCErrorIfItFails(parseJsonWithPKCErrorIfFails(commentRawString)); // could throw if schema is invalid
            await this._throwIfCommentIpfsIsInvalid(commentIpfs, cid);
            return commentIpfs;
        };
        // The stop signal is this comment's own cancellation: when the fetch we joined belongs to another comment
        // that gets stopped, we fetch on our own instead, unless this comment was stopped too
        const verifiedComment = await this._pkc._inflightFetchManager.withResource(
            InflightResourceTypes.COMMENT_IPFS,
            cid,
            fetchAndVerify,
            this._comment._getStopAbortSignal()
        );

        this._pkc._memCaches.commentIpfs.set(cid, verifiedComment);
        return verifiedComment;
    }

    protected _isPublishing() {
        return this._comment.state === "publishing";
    }

    _findCommentInPagesOfUpdatingCommentsOrCommunity(opts?: {
        community?: RemoteCommunity;
        post?: Comment;
        parent?: Comment;
    }): PageIpfs["comments"][0] | undefined {
        // TODO rewrite this to use updating comments and community
        if (typeof this._comment.cid !== "string") throw Error("Need to have defined cid");
        let updateFromCommunity: PageIpfs["comments"][0] | undefined;
        if (this._comment.communityPublicKey || this._comment.communityName) {
            // Community identity is known — look up the specific community
            const community: RemoteCommunity | undefined =
                findStartedCommunity(this._pkc, { publicKey: this._comment.communityPublicKey, name: this._comment.communityName }) ||
                findUpdatingCommunity(this._pkc, { publicKey: this._comment.communityPublicKey, name: this._comment.communityName }) ||
                opts?.community;
            if (community) updateFromCommunity = findCommentInPageInstanceRecursively(community.posts, this._comment.cid);
        } else {
            // Community identity not known yet (e.g. createComment({cid}) before CommentIpfs loaded)
            // — search all tracked communities for this CID
            for (const community of [...listStartedCommunities(this._pkc), ...listUpdatingCommunities(this._pkc)]) {
                updateFromCommunity = findCommentInPageInstanceRecursively(community.posts, this._comment.cid);
                if (updateFromCommunity) break;
            }
            if (!updateFromCommunity && opts?.community)
                updateFromCommunity = findCommentInPageInstanceRecursively(opts.community.posts, this._comment.cid);
        }

        const post: Comment | undefined = this._comment.postCid
            ? findUpdatingComment(this._pkc, { cid: this._comment.postCid })
            : opts?.post;
        let updateFromPost: PageIpfs["comments"][0] | undefined;
        if (post) updateFromPost = findCommentInPageInstanceRecursively(post.replies, this._comment.cid);

        const parent: Comment | undefined = this._comment.parentCid
            ? opts?.parent || findUpdatingComment(this._pkc, { cid: this._comment.parentCid })
            : undefined;
        let updateFromParent: PageIpfs["comments"][0] | undefined;
        if (parent) {
            updateFromParent = parent.replies && findCommentInPageInstance(parent.replies, this._comment.cid);
        }

        const updates: PageIpfs["comments"][0][] = [updateFromCommunity, updateFromPost, updateFromParent].filter((update) => !!update);
        const latestUpdate = updates.sort((a, b) => b.commentUpdate.updatedAt - a.commentUpdate.updatedAt)[0];
        return latestUpdate;
    }

    // will handling community states down here
    // this is for posts with depth === 0
    override async handleUpdateEventFromCommunity(community: RemoteCommunity) {
        this._dropPendingTransientFetchRetry(); // this lookup replaces the pending retry of an older one
        const lookup = ++this._commentUpdateLookupsStarted;
        const fetchFailed = await this._fetchPostCommentUpdateOnCommunityRecord(community);
        // Replaced by a newer lookup while it ran (which aborted it): it has no result of its own. Counting it as a
        // success would start the backoff over although nothing was loaded
        if (lookup !== this._commentUpdateLookupsStarted) return;
        // The record stays the same until the community publishes again, so a failed fetch is retried here (issue #515)
        if (fetchFailed) this._scheduleTransientFetchRetry(() => this.handleUpdateEventFromCommunity(community), this._log);
        else if (this._transientFetchRetry.timer === undefined) this._transientFetchRetry.attempts = 0;
    }

    // Resolves to true when the lookup failed while fetching and is worth another attempt against the same record
    private async _fetchPostCommentUpdateOnCommunityRecord(community: RemoteCommunity): Promise<boolean | void> {
        const log = this._log;
        if (!this._comment.cid) {
            log("update: comment.cid is not defined because comment is publishing, waiting until cid is defined");
            return;
        }
        // a new update has been emitted by community
        if (this._comment.state === "stopped") {
            // there are async cases where we fetch a CommunityUpdate in the background and stop() is called midway
            await this._comment.stop();
            return;
        }

        if (!community.raw.communityIpfs) {
            // communityIpfs can be undefined after key migration (_clearDataForKeyMigration clears it).
            // Skip this update; the community will re-fetch with the new key and emit another update.
            log("update: community.raw.communityIpfs is undefined (likely key migration in progress), skipping this update");
            return;
        }
        // let's try to find a CommentUpdate in community pages, or _updatingComments
        // this._communityForUpdating!.community.raw.communityIpfs?.posts.

        // A fresh push has arrived — abort any in-flight retry loop from a previous invocation so
        // we don't keep fetching stale postUpdate paths. The new fetch below runs under a new signal.
        this._resetFreshHandlerAbortController();

        // The community's own page sweep runs on every one of its updates, and this is where a comment gets
        // the same cadence: an author verdict is only ever recorded when the CommentIpfs first loads, so
        // without this a `false` that has since lapsed out of nameResolvedCache would never be re-earned for
        // as long as this instance lives. Free while the verdict stands, since resolveAuthorNamesInBackground
        // skips every entry the cache still holds. RPC clients resolve nothing themselves (issue #353).
        if (!this._pkc._pkcRpcClient) this._comment._resolveAuthorNamesInBackground();

        const postInUpdatingCommunity = this._findCommentInPagesOfUpdatingCommentsOrCommunity({ community });

        if (
            postInUpdatingCommunity &&
            postInUpdatingCommunity.commentUpdate.updatedAt > (this._comment.raw?.commentUpdate?.updatedAt || 0)
        ) {
            const log = this._log;
            this._useLoadedCommentUpdateIfNewInfo(
                { commentUpdate: postInUpdatingCommunity.commentUpdate },
                community.raw.communityIpfs,
                log
            );
            this._markRecordPostUpdateJudgedIfItsPagesHoldTheHeldUpdate(community);
        } else if (this._markRecordPostUpdateJudgedIfItsPagesHoldTheHeldUpdate(community)) {
            log.trace("update: Comment", this._comment.cid, "is current with the record's pages, nothing to fetch from postUpdates");
            this._comment._setUpdatingStateWithEmissionIfNewState("waiting-retry");
        } else
            try {
                // this is only for posts with depth === 0
                return (await this.useCommunityPostUpdatesToFetchCommentUpdateForPost(community.raw.communityIpfs)) === "fetch-failed";
            } catch (e) {
                if (isAbortError(e)) return;
                if (e instanceof PKCError && e.code === "ERR_COMMUNITY_HAS_NO_POST_UPDATES") {
                    // Nothing failed to load: the record has no postUpdates to look in yet. The next record is checked again
                    log("update: Post", this._comment.cid, "can't fetch its CommentUpdate, the community record has no postUpdates yet");
                    this._comment._setUpdatingStateWithEmissionIfNewState("waiting-retry");
                    return;
                }
                log.error("update: Failed to use community update to fetch new CommentUpdate", e);
                this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                    newUpdatingState: "failed",
                    event: { name: "error", args: [e as PKCError] }
                });
            }
    }

    _chooseWhichPagesBasedOnParentAndReplyTimestamp(parentCommentTimestamp: number): "old" | "new" {
        // Choose which page type to search first based on our reply's timestamp
        const replyTimestamp = this._comment.timestamp;
        const currentTime = Math.floor(Date.now() / 1000);

        // Calculate if our reply is relatively newer or older within the reply timeline
        // The reply timeline spans from parentComment timestamp to current time
        const replyTimelineSpan = currentTime - parentCommentTimestamp;

        // Ensure our reply timestamp is at least the parentComment timestamp
        const adjustedReplyTimestamp = Math.max(replyTimestamp, parentCommentTimestamp);

        // Calculate how far along the timeline our reply is (0 = oldest possible, 1 = newest possible)
        const replyRelativeAge = (currentTime - adjustedReplyTimestamp) / replyTimelineSpan;

        // If replyRelativeAge is closer to 0, the reply is newer (less age)
        // If replyRelativeAge is closer to 1, the reply is older (more age)
        // So we start with 'new' pages if replyRelativeAge < 0.5
        const startWithNewPages = replyRelativeAge < 0.5;
        return startWithNewPages ? "new" : "old";
    }

    private _logForParent(): Logger {
        const parentCid = this._comment.parentCid;
        if (!parentCid) return this._log;
        if (this._parentLog?.parentCid !== parentCid) this._parentLog = { parentCid, log: this._log.child({ tags: { parentCid } }) };
        return this._parentLog.log;
    }

    async usePageCidsOfParentToFetchCommentUpdateForReply(
        postCommentInstance: Comment,
        communityWithSignature: Pick<CommunityIpfsType, "signature">
    ) {
        const log = this._logForParent();
        if (!this._comment.cid) throw Error("comment.cid needs to be defined to fetch comment update of reply");
        if (!this._comment.parentCid) throw Error("comment.parentCid needs to be defined to fetch comment update of reply");
        const parentCommentInstance =
            postCommentInstance.cid === this._comment.parentCid
                ? postCommentInstance
                : await this._pkc.createComment({ cid: this._comment.parentCid });
        let startedUpdatingParentComment = false;
        if (parentCommentInstance.state === "stopped") {
            await parentCommentInstance.update();
            startedUpdatingParentComment = true;
        }
        await resolveWhenPredicateIsTrue({
            toUpdate: parentCommentInstance,
            predicate: () => typeof parentCommentInstance.updatedAt === "number"
        });
        if (startedUpdatingParentComment) await parentCommentInstance.stop();
        if (parentCommentInstance.updatedAt! < this._comment.timestamp) return; // if updatedAt is older then it doesn't include this comment yet
        const replyInPreloadedParentPages =
            parentCommentInstance.replies && findCommentInPageInstance(parentCommentInstance.replies, this._comment.cid);

        if (
            replyInPreloadedParentPages &&
            replyInPreloadedParentPages.commentUpdate.updatedAt > (this._comment.raw?.commentUpdate?.updatedAt || 0)
        ) {
            this._useLoadedCommentUpdateIfNewInfo(
                { commentUpdate: replyInPreloadedParentPages.commentUpdate },
                communityWithSignature,
                log
            );
            return;
        }
        if (Object.keys(parentCommentInstance.replies.pageCids).length === 0) {
            // Parent has no pageCids - all replies fit in preloaded pages
            // If we found the reply in preloaded pages (line 675-676), use it even if not strictly "newer"
            if (replyInPreloadedParentPages) {
                log(
                    "usePageCidsOfParentToFetchCommentUpdateForReply: Parent comment",
                    this._comment.parentCid,
                    "has no pageCids but reply",
                    this._comment.cid,
                    "found in preloaded pages - using it"
                );
                this._useLoadedCommentUpdateIfNewInfo(
                    { commentUpdate: replyInPreloadedParentPages.commentUpdate },
                    communityWithSignature,
                    log
                );
                return;
            }

            // Reply not in preloaded pages and no pageCids to search - wait for update
            log(
                "usePageCidsOfParentToFetchCommentUpdateForReply: Parent comment",
                this._comment.parentCid,
                "of reply",
                this._comment.cid,
                "does not have any pageCids and reply not in preloaded pages, will wait until another update event by post"
            );
            this._comment._setUpdatingStateWithEmissionIfNewState("waiting-retry");
            return;
        }
        const pageSortName = this._chooseWhichPagesBasedOnParentAndReplyTimestamp(parentCommentInstance.timestamp);

        const firstPageCid: string | undefined = parentCommentInstance.replies.pageCids[pageSortName];
        if (!firstPageCid) {
            // The parent lists pageCids, but none for the sort this search walks. A later update of the parent may list it
            this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                newUpdatingState: "waiting-retry",
                event: {
                    name: "error",
                    args: [
                        new PKCError("ERR_FAILED_TO_FIND_REPLY_COMMENT_UPDATE_WITHIN_PARENT_COMMENT_PAGE_CIDS", {
                            replyCid: this._comment.cid,
                            parentCommentCid: parentCommentInstance.cid,
                            pageSortName,
                            reason: <ReplyPageSearchFailureReason>"sort-not-in-page-cids",
                            parentPageCids: parentCommentInstance.replies.pageCids
                        })
                    ]
                }
            });
            return;
        }
        let curPageCid: string | undefined = firstPageCid;

        if (this._parentFirstPageCidsAlreadyLoaded.has(curPageCid)) {
            log(
                `usePageCidsOfParentToFetchCommentUpdateForReply: Reply`,
                this._comment.cid,
                `:SKIPPING: Page CID ${curPageCid} already loaded parent page cid`
            );
            // we already loaded this page before and have its comment update, no need to do anything
            return;
        }

        this._comment._setUpdatingStateWithEmissionIfNewState("fetching-update-ipfs");
        let newCommentUpdate: PageIpfs["comments"][0] | undefined;
        const pageCidsSearchedForNewUpdate: {
            pageCid: string;
            error?: Error;
            replyWithinUpdatingPages?: boolean;
            replyWithinParentPage?: boolean;
        }[] = [];
        let replyFoundWithoutNewerUpdate = false;
        while (curPageCid && !newCommentUpdate) {
            let pageLoaded: PageTypeJson;
            try {
                pageLoaded = await parentCommentInstance.replies.getPage({ cid: curPageCid });
            } catch (e) {
                if (isAbortError(e)) throw e;
                pageCidsSearchedForNewUpdate.push({ pageCid: curPageCid, error: e as Error });
                break;
            }
            const replyWithinParentPage = findCommentInParsedPages(pageLoaded, this._comment.cid)?.raw;
            const replyWithinUpdatingPages = this._findCommentInPagesOfUpdatingCommentsOrCommunity({ parent: parentCommentInstance });

            pageCidsSearchedForNewUpdate.push({
                pageCid: curPageCid,
                replyWithinParentPage: Boolean(replyWithinParentPage),
                replyWithinUpdatingPages: Boolean(replyWithinUpdatingPages)
            });

            if (replyWithinParentPage) {
                const isNewUpdate = replyWithinParentPage.commentUpdate.updatedAt > (this._comment.raw?.commentUpdate?.updatedAt || 0);
                if (isNewUpdate) {
                    newCommentUpdate = replyWithinParentPage;
                } else {
                    replyFoundWithoutNewerUpdate = true;
                }
                break; // if we found the comment in parent pages, there's no point in continuing to look for it in updating pages
            } else if (replyWithinUpdatingPages) {
                const isNewUpdate = replyWithinUpdatingPages.commentUpdate.updatedAt > (this._comment.raw?.commentUpdate?.updatedAt || 0);
                if (isNewUpdate) newCommentUpdate = replyWithinUpdatingPages;
                else replyFoundWithoutNewerUpdate = true;
            }

            if (pageSortName === "new" && pageLoaded.comments.find((comment) => comment.timestamp < this._comment.timestamp)) {
                log(
                    "usePageCidsOfParentToFetchCommentUpdateForReply: Reply",
                    this._comment.cid,
                    "we found a comment in the page that is older than our reply, stopping search for new comment update"
                );
                break;
            } else if (pageSortName === "old" && pageLoaded.comments.find((comment) => comment.timestamp > this._comment.timestamp)) {
                log(
                    "usePageCidsOfParentToFetchCommentUpdateForReply: Reply",
                    this._comment.cid,
                    "we found a comment in the page that is newer than our reply, stopping search for old comment update"
                );
                break;
            }
            curPageCid = pageLoaded.nextCid;
        }
        log(
            "usePageCidsOfParentToFetchCommentUpdateForReply: Searched for new comment update of comment",
            this._comment.cid,
            "in the following pageCids of page sort",
            pageSortName,
            "of parent comment:",
            parentCommentInstance.cid,
            pageCidsSearchedForNewUpdate,
            "and found",
            newCommentUpdate ? "a new comment update" : "no new comment update"
        );
        // The pages behind a first page cid never change, so a walk that read them is not repeated until the parent lists
        // another first page. A walk that a loading failure cut short read only part of them and has to run again (#515).
        const pageFetchError = pageCidsSearchedForNewUpdate.find((searched) => searched.error)?.error;
        const pageFetchFailed = pageFetchError !== undefined && isParentPageFetchErrorWorthARetry(pageFetchError);
        if (!pageFetchFailed) this._parentFirstPageCidsAlreadyLoaded.add(firstPageCid);

        if (newCommentUpdate)
            this._useLoadedCommentUpdateIfNewInfo({ commentUpdate: newCommentUpdate.commentUpdate }, communityWithSignature, log);
        else if (!replyFoundWithoutNewerUpdate || pageFetchError) {
            // Finding the reply with the update it already holds in pages that were in memory says nothing about a
            // page that failed to load or is invalid: the walk is incomplete, and is retried or reported like any other
            const reason: ReplyPageSearchFailureReason = pageFetchFailed
                ? "page-fetch-failed"
                : pageFetchError
                  ? "page-invalid"
                  : "reply-not-in-pages";
            throw new PKCError("ERR_FAILED_TO_FIND_REPLY_COMMENT_UPDATE_WITHIN_PARENT_COMMENT_PAGE_CIDS", {
                replyCid: this._comment.cid,
                parentCommentCid: parentCommentInstance.cid,
                pageSortName,
                reason,
                pageCidsSearchedForNewUpdate
            });
        }
    }

    override async handleErrorEventFromCommunity(error: PKCError | Error) {
        if (this._comment.state === "publishing") return super.handleErrorEventFromCommunity(error);
        // A failure the community tries again by itself (a Kubo RPC connection blip in a local community's cycle, #584)
        // ends nothing here: the comment takes the community's next update as usual
        if (error instanceof PKCError && error.details?.retriableError === true) {
            this._log("update: the community of", this._comment.cid, "reported an error it retries by itself, still updating", error);
            return;
        }
        // we received a non retriable error from community instance
        if (this._communityForUpdating?.community?.updatingState === "failed") {
            // let's make sure
            // we're updating a comment
            const log = this._log;
            log.error(
                "update:",
                this._comment.depth === 0 ? "Post" : "Reply",
                this._comment.cid,
                "received a non retriable error from its community instance. Will stop comment updating",
                error
            );
            this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                newUpdatingState: "failed",
                event: { name: "error", args: [error] }
            });
            await this._comment.stop();
        }
    }

    override handleIpfsGatewayCommunityState(
        communityNewGatewayState: RemoteCommunity["clients"]["ipfsGateways"][string]["state"],
        gatewayUrl: string
    ) {
        if (this._comment.state === "publishing") return super.handleIpfsGatewayCommunityState(communityNewGatewayState, gatewayUrl);
        // we're updating
        else if (communityNewGatewayState === "fetching-ipns") this.updateGatewayState("fetching-community-ipns", gatewayUrl);
    }

    _translateCommunityUpdatingStateToCommentUpdatingState(newCommunityUpdatingState: RemoteCommunity["updatingState"]) {
        const communityUpdatingStateToCommentUpdatingState: Record<typeof newCommunityUpdatingState, Comment["updatingState"] | undefined> =
            {
                failed: "failed",
                "fetching-ipfs": "fetching-community-ipfs",
                "fetching-ipns": "fetching-community-ipns",
                "resolving-name": "resolving-community-name",
                "waiting-retry": "waiting-retry",
                stopped: "stopped",
                succeeded: undefined,
                "publishing-ipns": undefined
            };
        const translatedCommentUpdatingState = communityUpdatingStateToCommentUpdatingState[newCommunityUpdatingState];
        if (translatedCommentUpdatingState) this._comment._setUpdatingStateWithEmissionIfNewState(translatedCommentUpdatingState);
    }

    override handleUpdatingStateChangeEventFromCommunity(newCommunityUpdatingState: RemoteCommunity["updatingState"]) {
        if (this._comment.state === "publishing") return super.handleUpdatingStateChangeEventFromCommunity(newCommunityUpdatingState);
        if (this._comment.updatingState === "fetching-update-ipfs") return;

        this._translateCommunityUpdatingStateToCommentUpdatingState(newCommunityUpdatingState);
    }

    handleErrorEventFromPost(error: PKCError | Error) {
        this._comment.emit("error", error);
    }

    handleUpdatingStateChangeEventFromPost(newState: Comment["updatingState"]) {
        const postUpdatingStateToReplyUpdatingState: Record<Comment["updatingState"], Comment["updatingState"] | undefined> = {
            failed: "failed",
            "fetching-community-ipfs": "fetching-community-ipfs",
            "fetching-community-ipns": "fetching-community-ipns",
            "resolving-community-name": "resolving-community-name",
            "waiting-retry": "waiting-retry",
            stopped: undefined,
            succeeded: undefined,
            "fetching-ipfs": undefined,
            "resolving-author-name": undefined,
            "fetching-update-ipfs": undefined
        };
        const replyState = postUpdatingStateToReplyUpdatingState[newState];
        if (replyState) {
            if (this._fetchingUpdateForReplyUsingPageCidsPromise)
                this._fetchingUpdateForReplyUsingPageCidsPromise.then(() =>
                    this._comment._setUpdatingStateWithEmissionIfNewState(replyState)
                );
            else this._comment._setUpdatingStateWithEmissionIfNewState(replyState);
        }
    }

    _handleIpfsGatewayPostState(newState: Comment["clients"]["ipfsGateways"][string]["state"], gatewayUrl: string) {
        this.updateGatewayState(newState, gatewayUrl);
    }

    _handleKuboRpcPostState(newState: Comment["clients"]["kuboRpcClients"][string]["state"], kuboRpcUrl: string) {
        this.updateKuboRpcState(newState, kuboRpcUrl);
    }

    _handleLibp2pJsClientPostState(newState: Comment["clients"]["libp2pJsClients"][string]["state"], libp2pJsClientKey: string) {
        this.updateLibp2pJsClientState(newState, libp2pJsClientKey);
    }

    _handleNameResolverPostState(newState: Comment["clients"]["nameResolvers"][string]["state"], resolverKey: string) {
        // Don't forward page-author resolution states from the post — only community-name resolution is relevant
        if (newState === "resolving-author-name") return;
        this.updateNameResolverState(newState, resolverKey);
    }

    async handleUpdateEventFromPostToFetchReplyCommentUpdate(postInstance: Comment) {
        this._dropPendingTransientFetchRetry(); // this search replaces the pending retry of an older one
        const lookup = ++this._commentUpdateLookupsStarted;
        const fetchFailed = await this._fetchReplyCommentUpdateOnPostUpdate(postInstance);
        // Replaced by a newer search while it ran (which aborted it): see handleUpdateEventFromCommunity
        if (lookup !== this._commentUpdateLookupsStarted) return;
        // The post emits no update until its own CommentUpdate changes, so a failed page fetch is retried here (issue #515)
        if (fetchFailed)
            this._scheduleTransientFetchRetry(() => this.handleUpdateEventFromPostToFetchReplyCommentUpdate(postInstance), this._log);
        else if (this._transientFetchRetry.timer === undefined) this._transientFetchRetry.attempts = 0;
    }

    // Resolves to true when the search failed while fetching a parent page and is worth another attempt
    private async _fetchReplyCommentUpdateOnPostUpdate(postInstance: Comment): Promise<boolean | void> {
        if (!this._comment.cid) throw Error("comment.cid should be defined");
        const log = this._logForParent();
        log(
            "handleUpdateEventFromPost: Received update event from post",
            postInstance.cid,
            "for reply",
            this._comment.cid,
            "with depth",
            this._comment.depth
        );
        // A fresh post update has arrived — abort any in-flight retry loop from a previous invocation
        // so we don't keep fetching page CIDs that may be stale under the new post state.
        this._resetFreshHandlerAbortController();

        // A reply's per-cycle tick, the counterpart of the one in handleUpdateEventFromCommunity: a lapsed
        // author verdict is re-earned here rather than held for the life of the instance (issue #353).
        if (!this._pkc._pkcRpcClient) this._comment._resolveAuthorNamesInBackground();
        if (Object.keys(postInstance.replies.pageCids).length === 0 && Object.keys(postInstance.replies.pages).length === 0) {
            log(
                "handleUpdateEventFromPost: Post",
                postInstance.cid,
                "has no replies, therefore reply",
                this._comment.cid,
                "will wait until another update event by post"
            );
            this._comment._setUpdatingStateWithEmissionIfNewState("waiting-retry");
            return;
        }
        const replyInPage = this._findCommentInPagesOfUpdatingCommentsOrCommunity({ post: postInstance });

        const updatingCommunity = findUpdatingCommunity(this._pkc, {
            publicKey: postInstance.communityPublicKey,
            name: postInstance.communityName
        });
        const startedCommunity = findStartedCommunity(this._pkc, {
            publicKey: postInstance.communityPublicKey,
            name: postInstance.communityName
        });
        const repliesCommunity = <Pick<CommunityIpfsType, "signature">>(
            (updatingCommunity?.raw?.communityIpfs || startedCommunity?.raw?.communityIpfs || postInstance.replies._community)
        );
        if (!repliesCommunity.signature) throw Error("repliesCommunity.signature needs to be defined to fetch comment update of reply");
        if (replyInPage && !this._comment.raw.comment) {
            this._comment._initIpfsProps(replyInPage.comment);
            this._comment.emit("update", this._comment);
        }
        if (replyInPage && replyInPage.commentUpdate.updatedAt > (this._comment.raw?.commentUpdate?.updatedAt || 0)) {
            this._useLoadedCommentUpdateIfNewInfo({ commentUpdate: replyInPage.commentUpdate }, repliesCommunity, log);
            return; // we found an update from pages, no need to do anything else
        }

        if (this._fetchingUpdateForReplyUsingPageCidsPromise) await this._fetchingUpdateForReplyUsingPageCidsPromise;

        let fetchFailed = false;
        this._fetchingUpdateForReplyUsingPageCidsPromise = this.usePageCidsOfParentToFetchCommentUpdateForReply(
            postInstance,
            repliesCommunity
        )
            .catch((error) => {
                if (isAbortError(error)) return;
                const reason: ReplyPageSearchFailureReason | undefined =
                    error instanceof PKCError && error.code === "ERR_FAILED_TO_FIND_REPLY_COMMENT_UPDATE_WITHIN_PARENT_COMMENT_PAGE_CIDS"
                        ? error.details.reason
                        : undefined;
                if (reason === "reply-not-in-pages") {
                    // Nothing failed to load: the parent's pages don't hold the reply yet. They are walked again once
                    // the parent lists another first page
                    log("handleUpdateEventFromPost: Reply", this._comment.cid, "is not in its parent's pages yet", error.details);
                    this._comment._setUpdatingStateWithEmissionIfNewState("waiting-retry");
                    return;
                }
                log.error("handleUpdateEventFromPost: Failed to fetch reply commentUpdate update from parent pages", error);
                if (reason === "page-fetch-failed") {
                    this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                        newUpdatingState: "waiting-retry",
                        event: { name: "error", args: [error as PKCError] }
                    });
                    fetchFailed = true;
                    return;
                }
                this._comment._changeCommentStateEmitEventEmitStateChangeEvent({
                    newUpdatingState: "failed",
                    event: { name: "error", args: [error as PKCError | Error] }
                });
            })
            .finally(() => {
                this._fetchingUpdateForReplyUsingPageCidsPromise = undefined;
            });
        await this._fetchingUpdateForReplyUsingPageCidsPromise;
        this._fetchingUpdateForReplyUsingPageCidsPromise = undefined;
        return fetchFailed;
    }

    async _createPostInstanceWithStateTranslation(): Promise<CommentClientsManager["_postForUpdating"]> {
        // this function will be for translating between the states of the post and its clients to reply states
        if (!this._comment.postCid) throw Error("comment.postCid needs to be defined to fetch comment update of reply");
        const post =
            findUpdatingComment(this._pkc, { cid: this._comment.postCid }) ||
            (await this._pkc.createComment({ cid: this._comment.postCid }));

        this._postForUpdating = {
            comment: post,
            error: this.handleErrorEventFromPost.bind(this),
            update: this.handleUpdateEventFromPostToFetchReplyCommentUpdate.bind(this),
            updatingstatechange: this.handleUpdatingStateChangeEventFromPost.bind(this)
        };

        if (
            this._postForUpdating.comment.clients.ipfsGateways &&
            Object.keys(this._postForUpdating.comment.clients.ipfsGateways).length > 0
        ) {
            // we're using gateways
            const ipfsGatewayListeners: (typeof this._postForUpdating)["ipfsGatewayListeners"] = {};

            for (const gatewayUrl of Object.keys(this._postForUpdating.comment.clients.ipfsGateways)) {
                const ipfsStateListener = (postNewIpfsState: Comment["clients"]["ipfsGateways"][string]["state"]) =>
                    this._handleIpfsGatewayPostState(postNewIpfsState, gatewayUrl);

                this._postForUpdating.comment.clients.ipfsGateways[gatewayUrl].on("statechange", ipfsStateListener);
                ipfsGatewayListeners[gatewayUrl] = ipfsStateListener;
            }
            this._postForUpdating.ipfsGatewayListeners = ipfsGatewayListeners;
        }

        // Add Kubo RPC client state listeners
        if (
            this._postForUpdating.comment.clients.kuboRpcClients &&
            Object.keys(this._postForUpdating.comment.clients.kuboRpcClients).length > 0
        ) {
            const kuboRpcListeners: Record<string, Parameters<Comment["clients"]["kuboRpcClients"][string]["on"]>[1]> = {};

            for (const kuboRpcUrl of Object.keys(this._postForUpdating.comment.clients.kuboRpcClients)) {
                const kuboRpcStateListener = (postNewKuboRpcState: Comment["clients"]["kuboRpcClients"][string]["state"]) =>
                    this._handleKuboRpcPostState(postNewKuboRpcState, kuboRpcUrl);

                this._postForUpdating.comment.clients.kuboRpcClients[kuboRpcUrl].on("statechange", kuboRpcStateListener);
                kuboRpcListeners[kuboRpcUrl] = kuboRpcStateListener;
            }
            this._postForUpdating.kuboRpcListeners = kuboRpcListeners;
        }

        if (
            this._postForUpdating.comment.clients.libp2pJsClients &&
            Object.keys(this._postForUpdating.comment.clients.libp2pJsClients).length > 0
        ) {
            const libp2pJsClientListeners: Record<string, Parameters<Comment["clients"]["libp2pJsClients"][string]["on"]>[1]> = {};

            for (const libp2pJsClientKey of Object.keys(this._postForUpdating.comment.clients.libp2pJsClients)) {
                const libp2pJsStateListener = (postNewLibp2pJsState: Comment["clients"]["libp2pJsClients"][string]["state"]) =>
                    this._handleLibp2pJsClientPostState(postNewLibp2pJsState, libp2pJsClientKey);

                this._postForUpdating.comment.clients.libp2pJsClients[libp2pJsClientKey].on("statechange", libp2pJsStateListener);
                libp2pJsClientListeners[libp2pJsClientKey] = libp2pJsStateListener;
            }
            this._postForUpdating.libp2pJsClientListeners = libp2pJsClientListeners;
        }

        // Add name resolver state listeners
        if (
            this._postForUpdating.comment.clients.nameResolvers &&
            Object.keys(this._postForUpdating.comment.clients.nameResolvers).length > 0
        ) {
            const nameResolverListeners: Record<string, Parameters<Comment["clients"]["nameResolvers"][string]["on"]>[1]> = {};

            for (const resolverKey of Object.keys(this._postForUpdating.comment.clients.nameResolvers)) {
                const resolverStateListener = (postNewResolverState: Comment["clients"]["nameResolvers"][string]["state"]) =>
                    this._handleNameResolverPostState(postNewResolverState, resolverKey);

                this._postForUpdating.comment.clients.nameResolvers[resolverKey].on("statechange", resolverStateListener);
                nameResolverListeners[resolverKey] = resolverStateListener;
            }
            this._postForUpdating.nameResolverListeners = nameResolverListeners;
        }

        this._postForUpdating.comment.on("update", this._postForUpdating.update);

        this._postForUpdating.comment.on("updatingstatechange", this._postForUpdating.updatingstatechange);

        this._postForUpdating.comment.on("error", this._postForUpdating.error);
        // This reply depends on the post instance for its CommentUpdates, so it has to hold a
        // listener count on it, otherwise the last direct mirror of the post calling stop() would
        // tear down pkc._updatingComments[postCid] while this reply is still updating
        this._postForUpdating.comment._numOfListenersForUpdatingInstance++;
        return this._postForUpdating;
    }

    async cleanUpUpdatingPostInstance() {
        if (!this._postForUpdating) return; // it has been cleared out somewhere else

        // Clean up IPFS Gateway listeners
        if (this._postForUpdating.ipfsGatewayListeners) {
            for (const gatewayUrl of Object.keys(this._postForUpdating.ipfsGatewayListeners)) {
                this._postForUpdating.comment.clients.ipfsGateways[gatewayUrl].removeListener(
                    "statechange",
                    this._postForUpdating.ipfsGatewayListeners[gatewayUrl]
                );
                this.updateGatewayState("stopped", gatewayUrl); // need to reset all gateway states
            }
        }

        // Clean up Kubo RPC listeners
        if (this._postForUpdating.kuboRpcListeners) {
            for (const kuboRpcUrl of Object.keys(this._postForUpdating.kuboRpcListeners)) {
                this._postForUpdating.comment.clients.kuboRpcClients[kuboRpcUrl].removeListener(
                    "statechange",
                    this._postForUpdating.kuboRpcListeners[kuboRpcUrl]
                );
                this.updateKuboRpcState("stopped", kuboRpcUrl); // need to reset all Kubo RPC states
            }
        }

        // Clean up libp2pJs client listeners
        if (this._postForUpdating.libp2pJsClientListeners) {
            for (const libp2pJsClientKey of Object.keys(this._postForUpdating.libp2pJsClientListeners)) {
                this._postForUpdating.comment.clients.libp2pJsClients[libp2pJsClientKey].removeListener(
                    "statechange",
                    this._postForUpdating.libp2pJsClientListeners[libp2pJsClientKey]
                );
                this.updateLibp2pJsClientState("stopped", libp2pJsClientKey); // need to reset all libp2pJs client states
            }
        }

        // Clean up name resolver listeners
        if (this._postForUpdating.nameResolverListeners) {
            for (const resolverKey of Object.keys(this._postForUpdating.nameResolverListeners)) {
                this._postForUpdating.comment.clients.nameResolvers[resolverKey].removeListener(
                    "statechange",
                    this._postForUpdating.nameResolverListeners[resolverKey]
                );
                this.updateNameResolverState("stopped", resolverKey); // need to reset all name resolver states
            }
        }

        // Remove update event at the end
        this._postForUpdating.comment.removeListener("updatingstatechange", this._postForUpdating.updatingstatechange);
        this._postForUpdating.comment.removeListener("error", this._postForUpdating.error);
        this._postForUpdating.comment.removeListener("update", this._postForUpdating.update);

        const postForUpdating = this._postForUpdating.comment;
        postForUpdating._numOfListenersForUpdatingInstance--;
        if (postForUpdating._updatingCommentInstance) {
            // this reply created its own post instance mirroring pkc._updatingComments[postCid]; no other comment holds it
            await postForUpdating.stop();
        } else if (postForUpdating._numOfListenersForUpdatingInstance === 0 && postForUpdating.state !== "stopped") {
            // this reply was the last user of pkc._updatingComments[postCid]
            await postForUpdating.stop();
        } else if (
            postForUpdating._numOfListenersForUpdatingInstance === 0 &&
            postForUpdating.state === "stopped" &&
            postForUpdating.cid &&
            findUpdatingComment(this._pkc, { cid: postForUpdating.cid }) === postForUpdating
        ) {
            // No listeners left and the updating post is already stopped; remove the stale entry
            untrackUpdatingComment(this._pkc, postForUpdating);
        }
        this._parentFirstPageCidsAlreadyLoaded.clear();
        this._postForUpdating = undefined;
    }
}
