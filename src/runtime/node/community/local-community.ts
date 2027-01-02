import type { EventEmitter } from "events";
import { PKC } from "../../../pkc/pkc.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import type {
    CommunityEditOptions,
    CreateNewLocalCommunityParsedOptions,
    InternalCommunityRecordBeforeFirstUpdateType,
    InternalCommunityRecordAfterFirstUpdateType,
    ParsedCommunityEditOptions,
    CommunityChallengeSetting,
    CommunityIpfsType,
    RpcInternalCommunityRecordBeforeFirstUpdateType,
    RpcInternalCommunityRecordAfterFirstUpdateType,
    CommunityEvents,
    AnchorPublishPreparation,
    PublishedAnchorRecord
} from "../../../community/types.js";
import { LRUCache } from "../../../lru-cache.js";
import { PageGenerator } from "./page-generator.js";
import { DbHandler } from "./db-handler.js";
import { calculateIpfsCid as calculateIpfsHash } from "../../../ipfs-cid.js";
import {
    utf8ByteLength,
    hideClassPrivateProps,
    ipnsNameToIpnsOverPubsubTopic,
    isStringDomain,
    pubsubTopicToDhtKey,
    retryKuboIpfsAddAndProvide
} from "../../../util.js";
import { communityIdentityPublicKey } from "./local-community/identity.js";
import {
    prepareAnchorPublish as prepareAnchorPublishFreeFunction,
    publishAnchorRecord as publishAnchorRecordFreeFunction
} from "./local-community/anchor-publishing.js";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import { PKCError } from "../../../pkc-error.js";
import type {
    ChallengeAnswerMessageType,
    ChallengeRequestMessageType,
    DecryptedChallengeAnswer,
    DecryptedChallengeRequestMessageType
} from "../../../pubsub-messages/types.js";
import { storePublication } from "./local-community/publication-store.js";
import type { IpfsHttpClientPubsubMessage } from "../../../types.js";
import { verifyCommunity } from "../../../signer/signatures.js";
import { deriveCommentIpfsFromCommentTableRow } from "../util.js";
import { SignerWithPublicKeyAddress } from "../../../signer/index.js";
import { RpcLocalCommunity } from "../../../community/rpc-local-community.js";
import { omit, pick } from "remeda";
import type { CommentsTableRow } from "../../../publications/comment/types.js";
import { CommunityIpfsSchema } from "../../../community/schema.js";
import { MAX_FILE_SIZE_BYTES_FOR_COMMUNITY_IPFS } from "../../../community/community-client-manager.js";
import { sha256 } from "js-sha256";
import { AllPageCids } from "../../../pages/types.js";
import {
    CHALLENGE_EXCHANGE_TTL_MS,
    MAX_MS_STOP_WAITS_FOR_CHALLENGE_REQUESTS,
    SLOW_GET_CHALLENGE_WARNING_MS,
    generateDefaultChallenges
} from "./local-community/defaults.js";
import {
    createNewLocalCommunityDb,
    getDbInternalState,
    initDbHandlerIfNeeded,
    initInternalCommunityAfterFirstUpdateNoMerge,
    initInternalCommunityBeforeFirstUpdateNoMerge,
    initNewLocalCommunityPropsNoMerge,
    updateDbInternalState,
    updateInstancePropsWithStartedCommunityOrDb
} from "./local-community/db-state.js";

export { createNewLocalCommunityDb, updateInstancePropsWithStartedCommunityOrDb };
import { listenToIncomingRequests } from "./local-community/pubsub.js";
import { repinCommentsIPFSIfNeeded } from "./local-community/cleanup.js";
import {
    handleChallengeAnswer as handleChallengeAnswerFreeFunction,
    handleChallengeExchange as handleChallengeExchangeFreeFunction,
    handleChallengeRequest as handleChallengeRequestFreeFunction,
    publishChallengeVerification,
    publishIdempotentDuplicateVerification
} from "./local-community/challenges.js";
import { loadPageSortsForStartedCommunity, type ResolvedPageSorts } from "./page-sorts/index.js";
import { checkPublicationValidity } from "./local-community/publication-validation.js";
import { calculateLocalMfsPathForCommentUpdate, updateCommentsThatNeedToBeUpdated } from "./local-community/comment-updates.js";
import { purgeDisapprovedCommentsOlderThan } from "./local-community/cleanup.js";
import {
    addOldPageCidsToCidsToUnpin,
    calculateLatestUpdateTrigger,
    calculateNewPostUpdates,
    shouldResolveDomainForVerification,
    updateCommunityIpnsIfNeeded
} from "./local-community/ipns-publishing.js";
import {
    deleteCommunity,
    start as lifecycleStart,
    startWithinOperation as lifecycleStartWithinOperation,
    stop as lifecycleStop,
    stopWithinOperation as lifecycleStopWithinOperation,
    update as lifecycleUpdate
} from "./local-community/lifecycle.js";
import { edit as editCommunity, editWithinOperation as editCommunityWithinOperation } from "./local-community/editing.js";
import { OperationQueue, type LocalCommunityOperationKind } from "./operation-queue.js";
import type {
    ChallengeExchangeBeingDecided,
    ChallengeExchangeEndReason,
    ChallengeRequestBeingHandled
} from "./local-community/exchange-end.js";
import { exportCommunityEmbedded, exportsStateOf } from "./local-community/export.js";
import { backupHoldsPrivateKey } from "../util.js";
import { findStateOfExport, type CommunityExportsState } from "./local-community/export-state.js";
import type {
    CommunityExportRecord,
    ExportCommunityUserOptions,
    ExportCommunityModLogsOptions,
    PageSortFileFactoryInput
} from "../../../community/types.js";
import type { CommentModerationTableRow } from "../../../publications/comment-moderation/types.js";

// This is a sub we have locally in our pkc datapath, in a NodeJS environment
export class LocalCommunity extends RpcLocalCommunity implements CreateNewLocalCommunityParsedOptions {
    override signer!: SignerWithPublicKeyAddress;
    override raw: RpcLocalCommunity["raw"] = {};
    _postUpdatesBuckets = [86400, 604800, 2592000, 3153600000]; // 1 day, 1 week, 1 month, 100 years. Expecting to be sorted from smallest to largest
    _defaultCommunityChallenges: CommunityChallengeSetting[] = generateDefaultChallenges();

    // These caches below will be used to facilitate challenges exchange with authors, they will expire after 10 minutes
    // Most of the time they will be delete and cleaned up automatically
    _challengeAnswerPromises!: LRUCache<string, Promise<DecryptedChallengeAnswer["challengeAnswers"]>>;
    _challengeAnswerResolveReject!: LRUCache<
        string,
        { resolve: (answers: DecryptedChallengeAnswer["challengeAnswers"]) => void; reject: (error: Error) => void }
    >;
    _ongoingChallengeExchanges!: LRUCache<string, boolean>;
    _challengeExchangeLogs!: LRUCache<string, Logger>; // the exchange's tagged logger by challengeRequestId (issue #493)
    _duplicatePublicationAttempts!: LRUCache<string, number>;
    _challengeExchangesFromLocalPublishers: Record<string, boolean> = {}; // key is stringified challengeRequestId and value is true if the challenge exchange is ongoing
    // One entry per signed publication whose challenge exchange is running, keyed by publication
    // signature. A second request for the same signed publication (a client retry under a new
    // challengeRequestId, issue #228) waits on this promise instead of running its own exchange.
    _inFlightPublicationExchanges: Map<string, Promise<void>> = new Map();
    // The challenge exchanges that are still being decided, by challengeRequestId. An edit or a stop of the community
    // ends them (issue #656, see exchange-end.ts).
    _challengeExchangesBeingDecided: Map<string, ChallengeExchangeBeingDecided> = new Map();
    // The challenge requests whose handler is still running, by challengeRequestId (see exchange-end.ts). Optional in the
    // type only: the request handler also runs on the hand-built communities of unit tests, and makes the map there.
    // Both fields are given a value here, so the constructor hides them from JSON with the other underscore fields.
    _challengeRequestsBeingHandled?: Map<string, ChallengeRequestBeingHandled> = new Map();
    // Set by a stop from the moment it ends the exchanges that are being decided, until the community is started again:
    // a request that gets to its exchange meanwhile is failed with this reason, as the ones the stop ended were.
    _newChallengeExchangesRefusedWith: ChallengeExchangeEndReason | undefined = undefined;
    // How long a stop waits for the challenge requests that are still being handled (see stopCommunity)
    _maxMsStopWaitsForChallengeRequests: number = MAX_MS_STOP_WAITS_FOR_CHALLENGE_REQUESTS;
    // Tail of the per-alias-key chain of comment stores, keyed by pseudonymityAliasLockKey. A comment
    // whose alias would be shared (per-post, per-author) waits here until the previous store under the
    // same key has inserted its alias row, so the author's concurrent first publications resolve to
    // one alias instead of each generating their own (issue #399).
    _pseudonymityAliasLocks: Map<string, Promise<void>> = new Map();

    // Lifetime of one challenge exchange (see CHALLENGE_EXCHANGE_TTL_MS). Read when the caches
    // above are created at start; an instance field so a test can lower it.
    _challengeExchangeTtlMs: number = CHALLENGE_EXCHANGE_TTL_MS;
    // How long a getChallenge() call may run before the community logs it as slow (issue #362).
    // A field rather than the bare constant so tests can shorten it.
    _slowGetChallengeWarningMs: number = SLOW_GET_CHALLENGE_WARNING_MS;

    _mfsPathsToRemove: Set<string> = new Set<string>();
    // The cid MFS held for each postUpdates bucket the last time this process wrote to it or removed from it,
    // by bucket. The record build stats every bucket anyway, and a different cid means somebody else changed it.
    // Empty after a restart: the first stat of a bucket is taken as what it should be.
    _postUpdatesBucketCids: Map<number, string> = new Map();
    // The cid of a bucket this process started to swap in, until the swap is confirmed: a swap that fails after the
    // daemon did it leaves this bucket in MFS, and it is this process's own
    _postUpdatesBucketPendingCids: Map<number, string> = new Map();
    // Buckets this process removed paths from without being able to say what MFS holds as a result: the rm failed
    // (the daemon may still have applied it) or another removal changed the bucket meanwhile. A bucket whose cid
    // is not the remembered one is expected for these, so a write audits it and goes on when nothing is missing.
    _postUpdatesBucketsWithUnconfirmedRemovals: Set<number> = new Set();
    // Each set here is handed every MFS path whose removal starts while it is registered: a postUpdates bucket
    // swap in progress repeats those removals on the bucket it swaps in (see writePostUpdatesToMfs)
    _mfsPathRemovalWatchers: Set<Set<string>> = new Set();
    _communityUpdateTriggerValue: boolean = false;
    // Counts every request for a new record (each time the trigger is set to true), so the publish loop can tell a new
    // request from the trigger a failed cycle left set (issue #430)
    _updateTriggerGeneration: number = 0;
    get _communityUpdateTrigger(): boolean {
        return this._communityUpdateTriggerValue;
    }
    set _communityUpdateTrigger(value: boolean) {
        if (value) this._updateTriggerGeneration++;
        this._communityUpdateTriggerValue = value;
        if (value) this._wakePublishLoop?.();
    }
    // Set by the publish loop while it sleeps between cycles: ends the sleep. Called on every request for a new
    // record (the setter above) and by stop(), which is what lets the loop sleep without polling (issue #576)
    _wakePublishLoop?: () => void = undefined;
    _combinedHashOfPendingCommentsCids: string = sha256("");

    _pageGenerator!: PageGenerator;
    // settings.pages resolved against the loaded sort files (issue #73); set at start and on every settings edit.
    // Initialized (not just declared) so hideClassPrivateProps sees it and keeps it out of JSON.
    _pageSorts: ResolvedPageSorts | undefined = undefined;
    // The registry factory each settings.pages entry resolved to when _pageSorts was built (lookupPageSortFactories).
    // Each cycle compares it with === to notice a package replaced in the registry (issue #411).
    _pageSortFactories: (PageSortFileFactoryInput | undefined)[] | undefined = undefined;
    // The unloadable settings.challenges entries syncChallengesWithRegistry last reported, so a package that stays
    // uninstalled is reported once instead of on every cycle (issue #428).
    _reportedChallengeLoadFailures: string | undefined = undefined;
    // A challenge or a page sort this community names was registered or removed on its PKC instance since its last
    // registry sync (issue #775, registry-events.ts). The publish loop syncs and clears it.
    _registrySyncRequested = false;
    _dbHandler!: DbHandler;
    _startTakenByAnotherInstance = false; // set by the publish loop when another PKC instance has claimed this started community, read by the teardown of stop()
    _stopHasBeenCalled: boolean; // we use this to track if community.stop() has been called after community.start() or community.update()
    _publishLoopPromise?: Promise<void> = undefined;
    _updateLoopPromise?: Promise<void> = undefined;
    // start(), update(), stop(), edit() and delete() of this instance run one at a time, in the order they were called
    // (issue #654, see operation-queue.ts). The publish loop is not in it.
    _operations = new OperationQueue<LocalCommunityOperationKind>();
    // The props of an edit() of this started community that are in the DB and not on this instance yet. The publish cycle
    // builds the whole record from the instance, and adds these so it does not write the record over such an edit.
    _editsStoredNotApplied = new Set<Partial<InternalCommunityRecordBeforeFirstUpdateType | InternalCommunityRecordAfterFirstUpdateType>>();
    _updateLoopAbortController?: AbortController;
    _internalStateUpdateId: InternalCommunityRecordBeforeFirstUpdateType["_internalStateUpdateId"] = "";
    _lastPubsubTopicRoutingProvideAt?: number = undefined;
    // The challenge exchange topic we last subscribed to. pubsubTopic can change while the community is
    // started, and the kubo node is shared with other communities, so this is the only safe way to know
    // which subscription is ours to drop (see listenToIncomingRequests).
    _subscribedChallengePubsubTopic?: string = undefined;
    // Browser-dialable (WSS/WebRTC) self-addresses last announced for the connection-critical CIDs.
    // When this set changes (checked once per publish-loop cycle, throttled) we re-provide so HTTP routers
    // stop serving stale addresses (see reprovide-on-address-change.ts).
    _lastProvidedBrowserDialableSelfAddrs?: string[] = undefined;
    _lastAddressReprovideCheckAt?: number = undefined;
    // Last time this node re-put its delegated community's anchor record. Undefined means "never this
    // process", which is exactly when a re-provide is due: a restarted kubo keeps the record but drops
    // the pubsub subscription that serves it (see anchor-publishing.ts).
    _lastAnchorRecordReprovideAt?: number = undefined;
    _mirroredStartedOrUpdatingCommunity?: { community: LocalCommunity } & Pick<
        CommunityEvents,
        | "error"
        | "updatingstatechange"
        | "update"
        | "statechange"
        | "startedstatechange"
        | "challengerequest"
        | "challengeverification"
        | "challenge"
        | "challengeanswer"
    > = undefined; // The pkc._startedCommunities we're subscribed to
    _pendingEditProps: Partial<ParsedCommunityEditOptions & { editId: string }>[] = [];
    _blocksToRm: string[] = [];
    _postsAllPageCids: AllPageCids | undefined = undefined;

    // The community's exports, shared with its other instances in this process. Read it through exportsStateOf()
    _exportsState?: CommunityExportsState = undefined;
    private _stopListeningToExports?: () => void = undefined;

    protected override _logNamespace(): string {
        return "pkc-js:local-community";
    }

    constructor(pkc: PKC) {
        super(pkc);
        this.handleChallengeExchange = this.handleChallengeExchange.bind(this);
        this._setState("stopped");
        this.started = false;
        this._stopHasBeenCalled = false;

        // need to make sure these props are undefined on the constructor level, so they wouldn't show while logging

        //@ts-expect-error
        this._pageGenerator = undefined;
        //@ts-expect-error
        this._challengeAnswerPromises = undefined;
        //@ts-expect-error
        this._challengeAnswerResolveReject = undefined;
        //@ts-expect-error
        this._ongoingChallengeExchanges = undefined;
        //@ts-expect-error
        this._challengeExchangeLogs = undefined;
        //@ts-expect-error
        this._duplicatePublicationAttempts = undefined;
        //@ts-expect-error
        this._internalStateUpdateId = undefined;

        //@ts-expect-error
        this._dbHandler = undefined;

        // The shared exports state refers to this instance only while somebody listens to it here. A reference kept for
        // the instance's whole life would keep every instance alive as long as one of them is (the leak of issue #490)
        const emitter = this as unknown as EventEmitter;
        emitter.on("newListener", (eventName: string | symbol) => {
            if (eventName !== "exportschange" || this._stopListeningToExports) return;
            this._stopListeningToExports = exportsStateOf(this)?.listen((records) => this.emit("exportschange", records));
        });
        emitter.on("removeListener", (eventName: string | symbol) => {
            if (eventName !== "exportschange" || this.listenerCount("exportschange") > 0) return;
            this._stopListeningToExports?.();
            this._stopListeningToExports = undefined;
        });

        hideClassPrivateProps(this);
    }

    // This will be stored in DB and also shared between instances via _updateInstancePropsWithStartedCommunityOrDb.
    // Must NOT convert posts to CID-ref format here — that's only for DB storage (done in _updateDbInternalState).
    // CID-ref conversion strips preloaded page data which breaks reply CommentUpdate resolution
    // when other instances read the shared state.
    toJSONInternalAfterFirstUpdate(): InternalCommunityRecordAfterFirstUpdateType {
        const rpcJson = this.toJSONInternalRpcAfterFirstUpdate();
        return {
            ...rpcJson.community,
            ...omit(rpcJson.localCommunity, ["started", "startedState", "anchorRecordSequence"]),
            updateCid: rpcJson.runtimeFields.updateCid,
            signer: pick(this.signer, ["privateKey", "type", "address", "shortAddress", "publicKey"]),
            _internalStateUpdateId: this._internalStateUpdateId,
            _mfsPathsToRemove: [...this._mfsPathsToRemove],
            _pendingEditProps: this._pendingEditProps,
            // rpcJson.community is the published record, which omits pubsubTopic entirely while
            // settings.disablePubsubChallengeExchange is on (issue #229). Carry the configured topic
            // separately so reloading internal state, in this process or after a restart, does not
            // silently replace it with the signer-address default the next record would fall back to.
            _configuredPubsubTopic: this.pubsubTopic
        };
    }

    toJSONInternalBeforeFirstUpdate(): InternalCommunityRecordBeforeFirstUpdateType {
        const rpcJson = this.toJSONInternalRpcBeforeFirstUpdate();
        return {
            // anchorRecordSequence is derived from its own keyv slot, which publishAnchorRecord owns.
            // Duplicating it into this record would let a stale copy overwrite the live value on load.
            ...omit(rpcJson.localCommunity, ["started", "startedState", "anchorRecordSequence"]),
            signer: pick(this.signer, ["privateKey", "type", "address", "shortAddress", "publicKey"]),
            _internalStateUpdateId: this._internalStateUpdateId,
            _pendingEditProps: this._pendingEditProps
        };
    }

    override toJSONInternalRpcAfterFirstUpdate(): RpcInternalCommunityRecordAfterFirstUpdateType {
        const base = super.toJSONInternalRpcAfterFirstUpdate();
        return {
            ...base,
            localCommunity: {
                ...base.localCommunity,
                signer: pick(this.signer, ["publicKey", "address", "shortAddress", "type"])
            }
        };
    }

    override toJSONInternalRpcBeforeFirstUpdate(): RpcInternalCommunityRecordBeforeFirstUpdateType {
        const base = super.toJSONInternalRpcBeforeFirstUpdate();
        return {
            localCommunity: {
                ...base.localCommunity,
                signer: pick(this.signer, ["publicKey", "address", "shortAddress", "type"])
            }
        };
    }

    // A publisher never resolves itself, so unlike a reader it always mints under its own key: the
    // record it publishes lives at signer.address, and so do its ipns-over-pubsub topic and that
    // topic's routing CID. The inherited implementation prefers ipnsHops[0], which is correct for a
    // reader and wrong here — on a delegated community it would move this node's own record topic to
    // the anchor, whose record is signed by a key this node does not have. Overriding once covers
    // every init path (see db-state.ts). #234 adds the anchor's topic as a second subscription
    // instead of moving this one. See docs/protocol/delegated-ipns.md.
    override _updateIpnsPubsubPropsIfNeeded(_newProps: Parameters<RpcLocalCommunity["_updateIpnsPubsubPropsIfNeeded"]>[0]) {
        if (!this.signer?.address) return;
        this.ipnsName = this.signer.address;
        this.ipnsPubsubTopic = ipnsNameToIpnsOverPubsubTopic(this.ipnsName);
        this.ipnsPubsubTopicRoutingCid = pubsubTopicToDhtKey(this.ipnsPubsubTopic);
    }

    async _updateStartedValue() {
        // Read from the communities registry, which is also where `started` in pkc.communities comes from (issues #455
        // and #585). A start or a stop by this PKC instance changes the registry, and with it the list, itself. One by
        // another instance is read here at once and reaches the list on its timer, so this can be ahead of the list
        this.started = await this._dbHandler.isCommunityStartLocked(this.address);
    }

    async initNewLocalCommunityPropsNoMerge(newProps: CreateNewLocalCommunityParsedOptions) {
        return initNewLocalCommunityPropsNoMerge(this, newProps);
    }

    async initInternalCommunityAfterFirstUpdateNoMerge(newProps: InternalCommunityRecordAfterFirstUpdateType) {
        return initInternalCommunityAfterFirstUpdateNoMerge(this, newProps);
    }

    async initInternalCommunityBeforeFirstUpdateNoMerge(newProps: InternalCommunityRecordBeforeFirstUpdateType) {
        return initInternalCommunityBeforeFirstUpdateNoMerge(this, newProps);
    }

    async initDbHandlerIfNeeded() {
        return initDbHandlerIfNeeded(this);
    }

    async _validateCommunitySizeSchemaAndSignatureBeforePublishing(recordToPublishRaw: CommunityIpfsType) {
        const log = this._log;

        const stringifiedNewCommunityRecord = deterministicStringify(recordToPublishRaw);
        const calculatedSizeOfNewCommunityRecord = utf8ByteLength(stringifiedNewCommunityRecord);

        // Check if the community record size is less than 1MB
        if (calculatedSizeOfNewCommunityRecord > MAX_FILE_SIZE_BYTES_FOR_COMMUNITY_IPFS) {
            const error = new PKCError("ERR_LOCAL_COMMUNITY_RECORD_TOO_LARGE", {
                calculatedSizeOfNewCommunityRecord,
                maxSize: MAX_FILE_SIZE_BYTES_FOR_COMMUNITY_IPFS,
                recordToPublishRaw,
                address: this.address
            });
            log.error(
                `_validateCommunitySchemaAndSignatureBeforePublishing: Local community (${this.address}) produced a record that is too large (${calculatedSizeOfNewCommunityRecord.toFixed(2)} bytes). Maximum size is ${MAX_FILE_SIZE_BYTES_FOR_COMMUNITY_IPFS} bytes.`,
                error
            );
            throw error;
        }

        const parseRes = CommunityIpfsSchema.safeParse(recordToPublishRaw);
        if (!parseRes.success) {
            const error = new PKCError("ERR_LOCAL_COMMUNITY_PRODUCED_INVALID_SCHEMA", {
                invalidRecord: recordToPublishRaw,
                err: parseRes.error
            });
            log.error(
                `_validateCommunitySchemaAndSignatureBeforePublishing: Local community (${this.address}) produced an invalid CommunityIpfs schema`,
                error
            );
            throw error;
        }

        const verificationOpts = {
            community: recordToPublishRaw,
            // The same chain a reader resolves: the record we are about to publish is signed by our own
            // key, which on a delegated community is the minter (the last hop), while the content
            // inside it is labelled with the anchor (the first). Handing the verifier one name would
            // leave it comparing one of the two against the wrong key.
            // See docs/protocol/delegated-ipns.md.
            communityIpnsHops: this.ipnsHops ?? [this.signer.address],
            resolveAuthorNames: false,
            clientsManager: this._clientsManager,
            validatePages: true,
            cacheIfValid: false,
            log: this._log
        };
        try {
            const validation = await verifyCommunity(verificationOpts);
            if (!validation.valid) {
                throw new PKCError("ERR_LOCAL_COMMUNITY_PRODUCED_INVALID_SIGNATURE", {
                    validation,
                    verificationOpts
                });
            }
        } catch (e) {
            log.error(
                `_validateCommunitySchemaAndSignatureBeforePublishing: Local community (${this.address}) produced an invalid signature`,
                e
            );
            throw e;
        }

        verificationOpts.community = JSON.parse(stringifiedNewCommunityRecord); // let's stringify and parse again to make sure we're not using any invalid data
        try {
            const validation = await verifyCommunity(verificationOpts);
            if (!validation.valid) {
                throw new PKCError("ERR_LOCAL_COMMUNITY_PRODUCED_INVALID_SIGNATURE", {
                    validation,
                    verificationOpts
                });
            }
        } catch (e) {
            log.error(
                `_validateCommunitySchemaAndSignatureBeforePublishing: Local community (${this.address}) produced an invalid signature after stringifying and parsing again. This is a critical bug.`,
                e
            );
            throw e;
        }

        if (this.shouldResolveDomainForVerification()) {
            try {
                log(
                    `_validateCommunitySchemaAndSignatureBeforePublishing: Resolving domain ${this.address} to make sure it's the same as ${communityIdentityPublicKey(this)}`
                );
                await this._assertDomainResolvesCorrectly(this.address);
            } catch (e) {
                log.error("_validateCommunitySchemaAndSignatureBeforePublishing:", e);
                this.emit("error", e as PKCError);
            }
        }
    }

    async handleChallengeRequest(request: ChallengeRequestMessageType, isLocalPublisher: boolean) {
        return handleChallengeRequestFreeFunction(this, request, isLocalPublisher);
    }

    async handleChallengeAnswer(challengeAnswer: ChallengeAnswerMessageType) {
        return handleChallengeAnswerFreeFunction(this, challengeAnswer);
    }

    async handleChallengeExchange(pubsubMsg: IpfsHttpClientPubsubMessage) {
        return handleChallengeExchangeFreeFunction(this, pubsubMsg);
    }

    async _addCommentRowToIPFS(unpinnedCommentRow: CommentsTableRow, log: Logger) {
        const ipfsClient = this._clientsManager.getDefaultKuboRpcClient();

        const finalCommentIpfsJson = deriveCommentIpfsFromCommentTableRow(unpinnedCommentRow);
        const commentIpfsContent = deterministicStringify(finalCommentIpfsJson);
        const contentHash: string = await calculateIpfsHash(commentIpfsContent);
        if (contentHash !== unpinnedCommentRow.cid) {
            throw Error("Unable to recreate the CommentIpfs. This is a critical error");
        }

        const addRes = await retryKuboIpfsAddAndProvide({
            ipfsClient: ipfsClient._client,
            log,
            content: commentIpfsContent,
            addOptions: { pin: true },
            provideOptions: { recursive: true },
            provideInBackground: false
        });
        if (addRes.path !== unpinnedCommentRow.cid) throw Error("Unable to recreate the CommentIpfs. This is a critical error");
        log.trace(
            "_validateCommunitySchemaAndSignatureBeforePublishing: Pinned comment",
            unpinnedCommentRow.cid,
            "of community",
            this.address,
            "to IPFS node"
        );
    }

    async _assertDomainResolvesCorrectly(newAddressAsDomain: string) {
        if (isStringDomain(newAddressAsDomain)) {
            const resolvedIpnsFromNewDomain = await this._clientsManager.resolveCommunityNameIfNeeded({
                communityName: newAddressAsDomain,
                // Admin domain edits don't need second-fresh data.
                cache: { maxAge: 600 }
            });
            // A domain's TXT record points at the name readers resolve, which on a delegated community
            // is the anchor and not the minter we sign with. Comparing against signer.address here
            // would make a correctly configured delegated community reject its own domain.
            const identityPublicKey = communityIdentityPublicKey(this);
            if (resolvedIpnsFromNewDomain !== identityPublicKey)
                throw new PKCError("ERR_DOMAIN_COMMUNITY_ADDRESS_TXT_RECORD_POINT_TO_DIFFERENT_ADDRESS", {
                    currentCommunityAddress: this.address,
                    newAddressAsDomain,
                    resolvedIpnsFromNewDomain,
                    identityPublicKey,
                    signerAddress: this.signer.address,
                    started: this.started
                });
        }
    }

    // Delegation setup (#234). Both work on a stopped community: the anchor record can only be signed
    // once the community exists and its minter is known, and the community refuses to start until that
    // record has been published. See docs/protocol/delegated-ipns.md.
    override async prepareAnchorPublish(): Promise<AnchorPublishPreparation> {
        return prepareAnchorPublishFreeFunction(this);
    }

    override async publishAnchorRecord(recordBytes: Uint8Array): Promise<PublishedAnchorRecord> {
        return publishAnchorRecordFreeFunction(this, recordBytes);
    }

    override async start() {
        return lifecycleStart(this);
    }

    override async update() {
        return lifecycleUpdate(this);
    }

    override async stop() {
        return lifecycleStop(this);
    }

    override async delete() {
        return deleteCommunity(this);
    }

    override async edit(newCommunityOptions: CommunityEditOptions): Promise<typeof this> {
        return (await editCommunity(this, newCommunityOptions)) as typeof this;
    }

    // The forms of start(), stop() and edit() that do not take a turn in the operation queue. Only for an operation that
    // runs another one of this same instance from inside its own turn (a rename stops and starts the community, start()
    // edits in the default challenges): queued, that call would wait for the operation that is making it. Called from
    // anywhere else they run next to whatever the queue is running.
    async _startWithinOperation(): Promise<void> {
        return lifecycleStartWithinOperation(this);
    }

    // `exchangeEndReason`: what the authors of the challenge exchanges this stop ends are told. A rename, which stops
    // the community on its way, passes the reason of an edit.
    async _stopWithinOperation(exchangeEndReason?: ChallengeExchangeEndReason): Promise<void> {
        return lifecycleStopWithinOperation(this, exchangeEndReason);
    }

    async _editWithinOperation(newCommunityOptions: CommunityEditOptions): Promise<LocalCommunity> {
        return editCommunityWithinOperation(this, newCommunityOptions);
    }

    override get exports(): CommunityExportRecord[] {
        return exportsStateOf(this)?.snapshot() ?? [];
    }

    // For the RPC server, which follows and downloads exports without an instance of the community
    _getExportsState(): CommunityExportsState | undefined {
        return exportsStateOf(this);
    }

    static _backupHoldsPrivateKey(filePath: string): boolean {
        return backupHoldsPrivateKey(filePath);
    }

    static _findStateOfExport(opts: { dataPath: string; exportId: string }): CommunityExportsState | undefined {
        return findStateOfExport(opts);
    }

    override async export(options?: ExportCommunityUserOptions): Promise<{ exportId: string }> {
        return exportCommunityEmbedded(this, options);
    }

    override async exportCommunityModLogs(opts?: ExportCommunityModLogsOptions): Promise<{ moderations: CommentModerationTableRow[] }> {
        await this.initDbHandlerIfNeeded(); // create the handler if missing (never-started community)
        await this._dbHandler.initDbIfNeeded(); // re-open the connection if a prior stop() closed it
        try {
            return { moderations: this._dbHandler.queryAllCommentModerations(opts) };
        } finally {
            // Don't leave a DB connection open on a community that isn't running. A start() or update() that is setting
            // the instance up is still "stopped" and owns the connection, on which a start() holds the start lock once
            // it has taken it
            if (this.state === "stopped" && !this._operations.has("start") && !this._operations.has("update"))
                this._dbHandler.destoryConnection();
        }
    }

    // The three helpers below stay as methods (in addition to being free functions in their
    // respective modules) because integration tests in test/node/community/ monkey-patch
    // community._xxx = async () => { throw ... } to inject failures into the start/publish
    // loops. Production callers in lifecycle.ts/db-state.ts/etc. go through these methods
    // (not the bare imports) so the patches still take effect.
    // Synchronous: updateDbInternalState() reads through it inside its write transaction
    _getDbInternalState() {
        return getDbInternalState(this);
    }

    _requestRegistrySync() {
        this._registrySyncRequested = true;
        this._wakePublishLoop?.();
    }

    async _listenToIncomingRequests() {
        return listenToIncomingRequests(this);
    }

    async _repinCommentsIPFSIfNeeded() {
        return repinCommentsIPFSIfNeeded(this);
    }

    // Kept as a method (in addition to the free function) because the pseudonymityMode
    // integration tests in test/node/community/features/ invoke it directly on the
    // community instance to set up parent comments. Not on master's public API surface,
    // but treated as one by those tests.
    async storePublication(request: DecryptedChallengeRequestMessageType, pendingApproval?: boolean) {
        // Standalone entry point with no surrounding challenge request, so the matcher is left to default:
        // issue #354's sharing only applies inside a real exchange.
        return storePublication({ community: this, request, pendingApproval });
    }

    // Method facades for helpers stubbed/called as methods by garbage.collection and
    // start.community integration tests. Internal production callers in lifecycle.ts
    // and the facade above go through these methods (not the bare imports) so test
    // stubs intercept correctly.
    async updateCommunityIpnsIfNeeded(args: { cidsUpdatedInThisCycle: Parameters<typeof updateCommunityIpnsIfNeeded>[1] }) {
        return updateCommunityIpnsIfNeeded(this, args.cidsUpdatedInThisCycle);
    }

    async _addOldPageCidsToCidsToUnpin(
        curPages: Parameters<typeof addOldPageCidsToCidsToUnpin>[1],
        newPages: Parameters<typeof addOldPageCidsToCidsToUnpin>[2],
        addToBlockRm?: boolean
    ) {
        return addOldPageCidsToCidsToUnpin(this, curPages, newPages, addToBlockRm);
    }

    private shouldResolveDomainForVerification() {
        return shouldResolveDomainForVerification(this);
    }

    // Method facades for helpers stubbed by the garbage.collection.community test's
    // mock community (it relies on these being instance methods for vi.fn() overrides).
    // Production callers in ipns-publishing.ts/lifecycle.ts/editing.ts go through the
    // methods so the stubs intercept.
    async _calculateNewPostUpdates() {
        return calculateNewPostUpdates(this);
    }

    _calculateLatestUpdateTrigger() {
        return calculateLatestUpdateTrigger(this);
    }

    async _updateDbInternalState(props: Parameters<typeof updateDbInternalState>[1]) {
        return updateDbInternalState(this, props);
    }

    // Method facades for additional private helpers that integration tests
    // (unique.publishing, purge.expire.rejection, edgecases.page.generation)
    // invoke directly on the instance via `(ctx.community as LocalCommunity)._foo(...)`.
    async _updateCommentsThatNeedToBeUpdated() {
        return updateCommentsThatNeedToBeUpdated(this);
    }

    // Resolve settings.pages into this._pageSorts, reporting every invalid entry on the error event and keeping the
    // valid ones, so a broken third-party sort never stops the community from publishing. Needs an open DB.
    async _loadPageSorts() {
        return loadPageSortsForStartedCommunity(this);
    }

    async _ensurePageSortsLoaded(): Promise<ResolvedPageSorts> {
        return this._pageSorts ?? this._loadPageSorts();
    }

    async _purgeDisapprovedCommentsOlderThan() {
        return purgeDisapprovedCommentsOlderThan(this);
    }

    async _publishChallengeVerification(
        challengeResult: Parameters<typeof publishChallengeVerification>[0]["challengeResult"],
        request: Parameters<typeof publishChallengeVerification>[0]["request"]
    ) {
        return publishChallengeVerification({ community: this, challengeResult, request });
    }

    async _publishIdempotentDuplicateVerification(
        ...args: Parameters<typeof publishIdempotentDuplicateVerification> extends [unknown, ...infer Rest] ? Rest : never
    ) {
        return publishIdempotentDuplicateVerification(this, ...args);
    }

    async _checkPublicationValidity(args: Omit<Parameters<typeof checkPublicationValidity>[0], "community">) {
        return checkPublicationValidity({ ...args, community: this });
    }

    _calculateLocalMfsPathForCommentUpdate(
        ...args: Parameters<typeof calculateLocalMfsPathForCommentUpdate> extends [unknown, ...infer Rest] ? Rest : never
    ) {
        return calculateLocalMfsPathForCommentUpdate(this, ...args);
    }
}
