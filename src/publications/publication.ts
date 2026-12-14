import assert from "assert";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { omitEmptyLogTags } from "../log-tags.js";
import { Signer, decryptEd25519AesGcm, encryptEd25519AesGcm } from "../signer/index.js";
import type {
    ChallengeAnswerMessageType,
    ChallengeMessageType,
    ChallengeRequestMessageType,
    ChallengeVerificationMessageType,
    DecryptedChallenge,
    DecryptedChallengeAnswer,
    DecryptedChallengeAnswerMessageType,
    DecryptedChallengeMessageType,
    DecryptedChallengeRequest,
    DecryptedChallengeRequestMessageType,
    DecryptedChallengeVerification,
    DecryptedChallengeVerificationMessageType,
    DecryptedCommunityQueryChallengeVerification,
    EncryptedEncoded,
    EncodedDecryptedChallengeAnswerMessageType,
    EncodedDecryptedChallengeMessageType,
    EncodedDecryptedChallengeRequestMessageType,
    EncodedDecryptedChallengeVerificationMessageType,
    PublicationFromDecryptedChallengeRequest
} from "../pubsub-messages/types.js";
import type { AuthorPubsubJsonType, CreatePublicationOptions, IpfsHttpClientPubsubMessage, PublicationTypeName } from "../types.js";
import { guardDetached } from "../detached-guard.js";
import env from "../version.js";
import { PKC } from "../pkc/pkc.js";
import {
    cleanUpBeforePublishing,
    signChallengeAnswer,
    signChallengeRequest,
    verifyChallengeMessage,
    verifyChallengeVerification
} from "../signer/signatures.js";
import {
    deepMergeRuntimeFields,
    hideClassPrivateProps,
    isStringDomain,
    shortifyAddress,
    sleepUntilTimeoutOrAbort,
    timestamp
} from "../util.js";
import { TypedEmitter } from "tiny-typed-emitter";
import { Comment } from "./comment/comment.js";
import { PKCError } from "../pkc-error.js";
import { verifyAuthorWalletEntry } from "../signer/author-wallet-proof.js";
import { getHeliaDebugContext, type HeliaDebugContext } from "../helia/util.js";
import { getBufferedPKCAddressFromPublicKey, getPKCAddressFromPublicKeySync } from "../signer/util.js";
import * as cborg from "cborg";
import { isDeepEqual, keys, omit } from "remeda";
import type { CommunityIpfsType } from "../community/types.js";
import { findCommunityRecordNameMismatch } from "../community/community-wire.js";
import { findStartedCommunity, findUpdatingCommunity } from "../pkc/tracked-instance-registry-util.js";
import { findNameNormalizationProblem } from "../name-normalization.js";
import type { CommentIpfsType } from "./comment/types.js";
import {
    parseDecryptedChallengeAnswerWithPKCErrorIfItFails,
    parseDecryptedChallengeVerification,
    parseDecryptedCommunityQueryChallengeVerification,
    parseDecryptedChallengeWithPKCErrorIfItFails,
    parseJsonWithPKCErrorIfFails
} from "../schema/schema-util.js";
import {
    ChallengeRequestMessageSchema,
    ChallengeAnswerMessageSchema,
    ChallengeMessageSchema,
    ChallengeVerificationMessageSchema
} from "../pubsub-messages/schema.js";

import {
    decodeRpcChallengeAnswerPubsubMsg,
    decodeRpcChallengePubsubMsg,
    decodeRpcChallengeRequestPubsubMsg,
    decodeRpcChallengeVerificationPubsubMsg
} from "../clients/rpc-client/decode-rpc-response-util.js";
import type {
    PublicationEventArgs,
    PublicationEvents,
    PublicationPublishingState,
    PublicationRpcErrorToTransmit,
    PublicationState
} from "./types.js";
import type { RpcSubscriptionIdResult } from "../clients/rpc-client/types.js";
import type { SignerType } from "../signer/types.js";
import PKCRpcClient from "../clients/rpc-client/pkc-rpc-client.js";
import { PublicationClientsManager } from "./publication-client-manager.js";
import { LocalCommunity } from "../runtime/node/community/local-community.js";
import { buildRuntimeAuthor } from "./publication-author.js";
import { buildRuntimeCommunityFields, getCommunityNameFromWire, normalizeCommunityInputFromCommunity } from "./publication-community.js";
import { mergeAuthorProps } from "../unknown-props.js";

// The providerUrl of an exchange whose request went straight to a started local community. It names no pubsub client
const LOCAL_COMMUNITY_PROVIDER = "publishing directly to local community instance";

class Publication extends TypedEmitter<PublicationEvents> {
    // Only publication props
    clients!: PublicationClientsManager["clients"];

    communityAddress!: string;
    shortCommunityAddress!: string;
    communityPublicKey?: string; // IPNS key of the community
    communityName?: string; // domain name of the community
    timestamp!: PublicationFromDecryptedChallengeRequest["timestamp"];
    signature!: PublicationFromDecryptedChallengeRequest["signature"] | CommentIpfsType["signature"];
    signer?: SignerType;
    author!: AuthorPubsubJsonType;
    protocolVersion!: DecryptedChallengeRequestMessageType["protocolVersion"];

    challengeRequest?: CreatePublicationOptions["challengeRequest"];

    state!: PublicationState | Comment["state"];
    publishingState!: PublicationPublishingState;

    raw: {
        pubsubMessageToPublish?: PublicationFromDecryptedChallengeRequest;
        unsignedPublicationOptions?: CreatePublicationOptions;
    } = {};

    // private
    _community?: {
        address: string;
        publicKey: string;
        name?: string;
        encryption: CommunityIpfsType["encryption"];
        pubsubTopic?: CommunityIpfsType["pubsubTopic"];
    } = undefined; // will be used for publishing
    _publishingToLocalCommunity?: LocalCommunity;
    // The message createX signed with only the community fields it knew, and the options it signed it from. When it was
    // created with just the community's key, publish() re-signs it with the name of the community it loaded (issue #401).
    // Initialized (not just declared) so hideClassPrivateProps sees it and keeps it out of JSON.
    private _signedWithKnownCommunityFields:
        | {
              message: PublicationFromDecryptedChallengeRequest;
              unsignedOptions: CreatePublicationOptions;
          }
        | undefined = undefined;
    // In-flight stale-cache community refresh fired by _fetchCommunityForPublishing. Deliberately
    // not awaited by the publish path, so stop() drains it (issue #270).
    _backgroundCommunityRefresh?: Promise<unknown>;
    // Aborted by stop(), so a community fetch that is already in flight unwinds immediately instead
    // of blocking the caller for the whole community-ipns timeout (issue #275). Combined once with
    // pkc's destroy signal; recreated by publish() when a stop() before it left the signal aborted.
    private _communityFetchAbortController?: AbortController;
    private _communityFetchAbortSignal?: AbortSignal;
    // Ends the provider-threshold waits of the current publish() run. Aborted when the run finishes
    // (verification, failure or stop(), all through _postSucessOrFailurePublishing). Those waits used to
    // wake only on their timer or on pkc.destroy(), so every finished publication stayed referenced by
    // its timer and by a listener on the pkc destroy signal for up to two minutes after it was done.
    private _publishRunAbortController?: AbortController;
    private _publishRunWaitSignal?: AbortSignal;

    _challengeExchanges: Record<
        string, // challengeRequestId stringified
        {
            challengeAnswer?: DecryptedChallengeAnswerMessageType;
            challengeRequest: DecryptedChallengeRequestMessageType;
            challenge?: DecryptedChallengeMessageType;
            challengeVerification?: DecryptedChallengeVerificationMessageType;
            challengeRequestPublishTimestamp?: number; // in seconds
            challengeAnswerPublishTimestamp?: number; // in seconds
            // Set synchronously when publishChallengeAnswers claims this exchange, before the answer is
            // encrypted, signed and published; cleared if that publish fails so the user can retry.
            // Together with challengeAnswer it makes a second publishChallengeAnswers call reject (#349).
            challengeAnswerPublishInFlight?: boolean;
            signer?: Signer; // could be undefined if we're publishing over an RPC
            challengeRequestPublishError?: Error;
            challengeAnswerPublishError?: Error;
            providerUrl: string; // either kubo rpc url or libp2pjsclient key, or RPC url
        }
    > = {};
    // A publication instance runs one challenge exchange. It is spent once publish() gets past pre-flight (the community
    // fetch, signing, the signature hook), which is the point from which a request can leave this instance, or once
    // stop() ends a publish() that was called. From then on publish() rejects with
    // ERR_PUBLICATION_PUBLISH_ALREADY_CALLED whatever came of the exchange, and a retry is a new instance. A second
    // exchange on the same instance crossed with the first one's requests, watchdog, verdict and teardown. A publish()
    // that rejected during pre-flight has no exchange to cross with, so it does not spend the instance
    private _isPublishSpent = false;
    // True while a publish() call is running, pre-flight included, so a second call next to it rejects too
    private _isPublishCallRunning = false;
    // What ended this instance's publish: the community's verdict, a failure (no response, every provider threw, an
    // unreadable verification, a request a local community or the RPC server rejected) or stop(). Whichever is recorded
    // first is the end. The others then change nothing, and the work publish() still has awaiting (the community fetch,
    // the RPC publish call, the publish loop, a message being verified or decrypted) stops changing this instance.
    // stop() is not cancellation: without this, an await that resolved after stop() overwrote the stopped states, and a
    // verdict that arrived while a failure was being torn down was written and then overwritten by that failure
    private _publishEndedBy?: "verification" | "failure" | "stop" = undefined; // initialised so hideClassPrivateProps hides it
    private _publishToDifferentProviderThresholdSeconds: number;
    private _setProviderFailureThresholdSeconds: number;
    private _rpcPublishSubscriptionId?: number = undefined;
    _clientsManager!: PublicationClientsManager;
    _pkc: PKC;
    _log: Logger;

    constructor(pkc: PKC) {
        super();
        this._pkc = pkc;
        // One logger per instance, derived from the pkc root before _initClients copies a child of it. The namespace
        // comes from a prototype hook so a Comment, Vote... gets its own name from the first line (issue #493).
        this._log = pkc.logger.child({ namespace: this._logNamespace() });
        this._updatePublishingStateWithEmission("stopped");
        this._setStateWithEmission("stopped");
        this._initClients();
        this._handleChallengeExchange = this._guardDetachedHandler("_handleChallengeExchange", this._handleChallengeExchange.bind(this));
        this.publish = this.publish.bind(this);
        this.on("error", (...args) => this.listenerCount("error") === 1 && this._pkc.emit("error", ...args)); // only bubble up to pkc if no other listeners are attached

        this._publishToDifferentProviderThresholdSeconds = 10;
        this._setProviderFailureThresholdSeconds = 60 * 2; // Two minutes

        // public method should be bound
        this.publishChallengeAnswers = this.publishChallengeAnswers.bind(this);

        hideClassPrivateProps(this);
    }

    protected _initClients() {
        this._clientsManager = new PublicationClientsManager(this);
        this.clients = this._clientsManager.clients;
    }

    protected _logNamespace(): string {
        return "pkc-js:publication";
    }

    // The tags of this publication's logger, read from the instance's fields (issues #493, #539): the signature once
    // signed or received, the author's key (the local signer's when this instance holds one, otherwise the key that
    // signed the record), and the community it belongs to. Subclasses add their own keys (a comment its cid; a vote,
    // edit or moderation the commentCid it targets). An undefined value leaves the key off the line.
    protected _logTags(): Record<string, string | undefined> {
        return {
            signature: this.signature?.signature,
            authorPublicKey: this.signer?.publicKey ?? this.signature?.publicKey,
            communityPublicKey: this.communityPublicKey,
            communityName: this.communityName
        };
    }

    // Rebuilds this logger's own tags from the instance's fields. Called after every assignment of a field _logTags()
    // reads, so each key stays queryable for the whole lifetime. setTags dedupes an unchanged record. Never spread
    // this._log.tags into it.
    _refreshLogTags() {
        this._log.setTags(omitEmptyLogTags(this._logTags()));
    }

    setCommunityAddress(communityAddress: string) {
        this.communityAddress = communityAddress;
        this.shortCommunityAddress = shortifyAddress(communityAddress);
        this._refreshLogTags();
    }

    _initBaseRemoteProps(props: CommentIpfsType | PublicationFromDecryptedChallengeRequest) {
        const communityFields = buildRuntimeCommunityFields({ publication: props as Record<string, unknown> });
        // Set communityPublicKey/communityName BEFORE setCommunityAddress,
        // because setCommunityAddress propagates these to replies._community
        this.communityPublicKey = communityFields.communityPublicKey;
        this.communityName = communityFields.communityName;
        this.setCommunityAddress(communityFields.communityAddress);
        this.timestamp = props.timestamp;
        this.signature = props.signature;
        this._refreshLogTags();
        const runtimeAuthor = buildRuntimeAuthor({
            author: props.author,
            signaturePublicKey: props.signature.publicKey
        });
        // The author object is signed by whoever published the record: names that mean something to an object
        // (toString, constructor, __proto__, ...) must not become members of comment.author
        const author: Record<string, unknown> = {};
        const { skipped } = mergeAuthorProps({
            target: author,
            props: { ...runtimeAuthor, shortAddress: shortifyAddress(runtimeAuthor.address) }
        });
        if (skipped.length > 0) this._log.error("_initAuthor: Refused author props of a record that collide with an object", skipped);
        this.author = <typeof this.author>author;
        this.protocolVersion = props.protocolVersion;
    }

    _initUnsignedLocalProps<
        T extends {
            signer: SignerType;
            communityAddress: string;
            communityPublicKey?: string;
            communityName?: string;
            timestamp: number;
            protocolVersion: string;
            author?: Record<string, unknown>;
        }
    >(opts: { unsignedOptions: T; challengeRequest?: CreatePublicationOptions["challengeRequest"] }) {
        this.raw.unsignedPublicationOptions = opts.unsignedOptions as CreatePublicationOptions;
        this.challengeRequest = opts.challengeRequest;
        this.signer = opts.unsignedOptions.signer;
        this.communityAddress = opts.unsignedOptions.communityAddress;
        this.shortCommunityAddress = shortifyAddress(opts.unsignedOptions.communityAddress);
        // Derive communityName/communityPublicKey from communityAddress if not explicitly provided
        if (opts.unsignedOptions.communityPublicKey) this.communityPublicKey = opts.unsignedOptions.communityPublicKey;
        else if (!isStringDomain(opts.unsignedOptions.communityAddress)) this.communityPublicKey = opts.unsignedOptions.communityAddress;
        if (opts.unsignedOptions.communityName) this.communityName = opts.unsignedOptions.communityName;
        else if (isStringDomain(opts.unsignedOptions.communityAddress)) this.communityName = opts.unsignedOptions.communityAddress;
        this.timestamp = opts.unsignedOptions.timestamp;
        this.protocolVersion = opts.unsignedOptions.protocolVersion;
        const runtimeAuthor = buildRuntimeAuthor({
            author: opts.unsignedOptions.author,
            signaturePublicKey: opts.unsignedOptions.signer.publicKey!
        });
        this.author = { ...runtimeAuthor, shortAddress: shortifyAddress(runtimeAuthor.address) };
        this._refreshLogTags();
    }

    protected async _signPublicationOptionsToPublish(
        _cleanedPublication: unknown
    ): Promise<PublicationFromDecryptedChallengeRequest["signature"]> {
        throw new Error(`Should be implemented by children of Publication`);
    }

    private async _signPublication({ communityFields }: { communityFields: { communityPublicKey: string; communityName?: string } }) {
        if (!this.raw.unsignedPublicationOptions) throw Error("No unsigned publication options to sign");

        const optionsWithCommunity = {
            ...this.raw.unsignedPublicationOptions,
            ...communityFields
        };
        const cleaned = cleanUpBeforePublishing(optionsWithCommunity) as Record<string, unknown>;
        const signature = await this._signPublicationOptionsToPublish(cleaned);
        const signedPublicationFields = Object.fromEntries(
            signature.signedPropertyNames.map((propertyName) => [propertyName, cleaned[propertyName]])
        );

        const signedPublication = <PublicationFromDecryptedChallengeRequest>{
            ...signedPublicationFields,
            signature
        };
        this.raw.pubsubMessageToPublish = signedPublication;
        delete this.raw.unsignedPublicationOptions;
        this._initBaseRemoteProps(signedPublication);
    }

    async _signPublicationWithCommunityFields() {
        if (!this._community) throw Error("Community must be loaded before signing");
        const communityFields = normalizeCommunityInputFromCommunity({ communityInstance: this._community });

        await this._signPublication({ communityFields });
    }

    async _signPublicationWithKnownCommunityFieldsIfAvailable() {
        if (!this.communityPublicKey || this.raw.pubsubMessageToPublish || !this.raw.unsignedPublicationOptions) return;

        const unsignedOptions = this.raw.unsignedPublicationOptions;
        await this._signPublication({
            communityFields: {
                communityPublicKey: this.communityPublicKey,
                ...(this.communityName ? { communityName: this.communityName } : {})
            }
        });
        if (this.raw.pubsubMessageToPublish)
            this._signedWithKnownCommunityFields = { message: this.raw.pubsubMessageToPublish, unsignedOptions };
    }

    // A community with a name rejects a publication without it (ERR_PUBLICATION_MISSING_COMMUNITY_NAME), so one createX
    // signed knowing only the community's key is signed again once the loaded record shows the community has a name. Only
    // the message createX signed is re-signed: a message set another way, or signed with a name, is published as it is.
    private _isSignedWithoutTheLoadedCommunityName(): boolean {
        const signed = this._signedWithKnownCommunityFields;
        return Boolean(
            signed &&
                this.raw.pubsubMessageToPublish === signed.message &&
                this._community?.name &&
                !getCommunityNameFromWire(signed.message as unknown as Record<string, unknown>)
        );
    }

    protected async _validateSignatureHook(): Promise<void> {
        // Subclasses override to validate signature after signing
    }

    protected async _verifyDecryptedChallengeVerificationAndUpdateCommentProps(decryptedVerification: DecryptedChallengeVerification) {
        throw Error("should be handled in comment, not publication");
    }

    // Only a CommunityQuery gets a verification with `queryResults` (issue #717), and it overrides this
    protected async _decryptQueryResultsAndUpdateProps(args: {
        queryResults: EncryptedEncoded;
        communityMessagePublicKey: Uint8Array;
    }): Promise<void> {
        throw Error("should be handled in communityQuery, not publication");
    }

    protected getType(): PublicationTypeName {
        throw new Error(`Should be implemented by children of Publication`);
    }

    toJSONPubsubRequestToEncrypt(): DecryptedChallengeRequest {
        if (!this.raw.pubsubMessageToPublish)
            throw Error("raw.pubsubMessageToPublish must be defined before calling toJSONPubsubRequestToEncrypt");
        return {
            [this.getType()]: this.raw.pubsubMessageToPublish,
            ...this.challengeRequest
        };
    }

    private async _handleRpcChallengeVerification(
        verification: DecryptedChallengeVerificationMessageType,
        runtimeFields?: Record<string, any>
    ) {
        // The caller recorded this verdict as the end of the publish, so it lands also after a stop() during the await below
        if (verification.comment) {
            try {
                await this._verifyDecryptedChallengeVerificationAndUpdateCommentProps(<DecryptedChallengeVerification>verification);
            } catch (e) {
                this._log.error("_handleRpcChallengeVerification: The comment in a successful challenge verification does not verify", e);
                await this._tearDownThenWriteFailure(e as PKCError | Error);
                return;
            }
        }
        if (verification.queryResults) {
            // The RPC server ran the exchange and could not read these: they are encrypted to the signer this client holds
            try {
                await this._decryptQueryResultsAndUpdateProps({
                    queryResults: verification.queryResults,
                    communityMessagePublicKey: verification.signature.publicKey
                });
            } catch (e) {
                this._log.error("_handleRpcChallengeVerification: Failed to read the query results of a challenge verification", e);
                await this._tearDownThenWriteFailure(e as PKCError | Error);
                return;
            }
        }
        // The exchange is over. End it through the funnel like the pubsub path does: it unsubscribes, unregisters from
        // pkc._publishingPublications and ends the publish run. In a finally, because the emit runs the listeners of the
        // application and one that throws must not skip it (the throw still reaches _guardDetachedHandler)
        try {
            if (this instanceof Comment && runtimeFields) deepMergeRuntimeFields(this, runtimeFields);
            this._setRpcClientState("stopped");
            const newPublishingState = verification.challengeSuccess ? "succeeded" : "failed";
            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState,
                newState: "stopped",
                event: {
                    name: "challengeverification",
                    args: [verification, this instanceof Comment && verification.comment ? this : undefined]
                }
            });
        } finally {
            await this._tearDownWithoutThrowing();
        }
    }

    private async _handleIncomingChallengePubsubMessage(msg: ChallengeMessageType) {
        const log = this._log;
        if (Object.values(this._challengeExchanges).some((exchange) => exchange.challenge)) return; // We only process one challenge
        const challengeMsgValidity = await verifyChallengeMessage({
            challenge: msg,
            communityChallengeSignerAddress: this._communityChallengeMsgSignerAddress(),
            validateTimestampRange: true
        });
        if (this._hasPublishEnded()) return; // ended while the signature was checked
        if (!challengeMsgValidity.valid) {
            const error = new PKCError("ERR_CHALLENGE_SIGNATURE_IS_INVALID", {
                pubsubMsg: msg,
                reason: challengeMsgValidity.reason
            });
            // Anyone on the topic can read our challengeRequestId and send a challenge for it. A message the community
            // did not sign says nothing about this exchange, so it is logged and dropped: emitting it as an "error", or
            // moving publishingState to "failed", would let any peer raise errors on a publication that then succeeds
            log.error("_handleIncomingChallengePubsubMessage: Dropping a challenge message with an invalid signature", error.toString());
            return;
        }

        log(
            `_handleIncomingChallengePubsubMessage: Received encrypted challenges.  Will decrypt and emit them on "challenge" event. User shoud publish solution by calling publishChallengeAnswers`
        );

        const pubsubSigner = this._challengeExchanges[msg.challengeRequestId.toString()].signer;
        if (!pubsubSigner) throw Error("Signer is undefined for this challenge exchange");
        let decryptedRawString: string;

        try {
            decryptedRawString = await decryptEd25519AesGcm(msg.encrypted, pubsubSigner.privateKey, this._community!.encryption.publicKey);
        } catch (e) {
            if (this._hasPublishEnded()) return;
            const pkcError = new PKCError("ERR_PUBLICATION_FAILED_TO_DECRYPT_CHALLENGE", { decryptErr: e });
            log.error("_handleIncomingChallengePubsubMessage: could not decrypt challengemessage.encrypted", pkcError.toString());
            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState: "failed",
                event: { name: "error", args: [pkcError] }
            });
            return;
        }

        let decryptedJson: any;

        try {
            decryptedJson = await parseJsonWithPKCErrorIfFails(decryptedRawString);
        } catch (e) {
            if (this._hasPublishEnded()) return;
            log.error("_handleIncomingChallengePubsubMessage: could not parse decrypted challengemessage.encrypted as a json", String(e));
            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState: "failed",
                event: { name: "error", args: [<PKCError>e] }
            });
            return;
        }

        let decryptedChallenge: DecryptedChallenge;

        try {
            decryptedChallenge = parseDecryptedChallengeWithPKCErrorIfItFails(decryptedJson);
        } catch (e) {
            if (this._hasPublishEnded()) return;
            log.error("_handleIncomingChallengePubsubMessage: could not parse z challengemessage.encrypted as a json", String(e));
            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState: "failed",
                event: { name: "error", args: [<PKCError>e] }
            });
            return;
        }
        const decryptedChallengeMsg = <DecryptedChallengeMessageType>{
            ...msg,
            ...decryptedChallenge
        };
        // The guard at the top of this method ran before the awaits above. A copy of the same CHALLENGE
        // delivered through another pubsub provider can have passed it in the meantime and be the one
        // that recorded the challenge. Nothing can interleave between here and the write below, so
        // re-checking now is enough to drop the copy before it touches the state or emits (#349).
        if (Object.values(this._challengeExchanges).some((exchange) => exchange.challenge)) {
            log.trace("_handleIncomingChallengePubsubMessage: Received a copy of a challenge that was already handled, ignoring it");
            return;
        }
        if (this._hasPublishEnded()) return; // ended while it was decrypted

        this._challengeExchanges[msg.challengeRequestId.toString()].challenge = decryptedChallengeMsg;

        this._updatePublishingStateWithEmission("waiting-challenge-answers");
        const challengeTopic = this._community?.pubsubTopic;
        const subscribedProviders = Object.entries(this._clientsManager.pubsubProviderSubscriptions)
            .filter(([, pubsubTopics]) => typeof challengeTopic === "string" && pubsubTopics.includes(challengeTopic))
            .map(([provider]) => provider);

        subscribedProviders.forEach((provider) => this._updatePubsubState("waiting-challenge-answers", provider));
        this.emit("challenge", decryptedChallengeMsg);
    }

    private async _handleIncomingChallengeVerificationPubsubMessage(msg: ChallengeVerificationMessageType) {
        const log = this._log;
        if (this._challengeExchanges[msg.challengeRequestId.toString()].challengeVerification) return;
        const signatureValidation = await verifyChallengeVerification({
            verification: msg,
            communityChallengeSignerAddress: this._communityChallengeMsgSignerAddress(),
            validateTimestampRange: true
        });
        if (this._hasPublishEnded()) return; // ended while the signature was checked
        if (!signatureValidation.valid) {
            const error = new PKCError("ERR_CHALLENGE_VERIFICATION_SIGNATURE_IS_INVALID", {
                pubsubMsg: msg,
                reason: signatureValidation.reason
            });
            // Like an invalid challenge: anyone on the topic can send one for our challengeRequestId, and it is not the
            // community's verdict, so it is logged and dropped
            log.error(
                "_handleIncomingChallengeVerificationPubsubMessage: Dropping a challenge verification with an invalid signature",
                error
            );
            return;
        }
        let decryptedChallengeVerification: DecryptedChallengeVerification | undefined;
        let decryptedQueryVerification: DecryptedCommunityQueryChallengeVerification | undefined;
        let newPublishingState: Publication["publishingState"];
        if (msg.challengeSuccess) {
            newPublishingState = "succeeded";
            log(
                `_handleIncomingChallengeVerificationPubsubMessage: Received a challengeverification with challengeSuccess=true`,
                "for publication",
                this.getType()
            );
            if (msg.encrypted) {
                let decryptedRawString: string;

                const pubsubSigner = this._challengeExchanges[msg.challengeRequestId.toString()].signer;
                if (!pubsubSigner) throw Error("Signer is undefined for this challenge exchange");
                try {
                    decryptedRawString = await decryptEd25519AesGcm(
                        msg.encrypted,
                        pubsubSigner.privateKey,
                        this._community!.encryption.publicKey
                    );
                } catch (e) {
                    const pkcError = new PKCError("ERR_INVALID_CHALLENGE_VERIFICATION_DECRYPTED_SCHEMA", {
                        decryptErr: e,
                        challenegVerificationMsg: msg
                    });
                    log.error(
                        "_handleIncomingChallengeVerificationPubsubMessage: could not decrypt challengeverification.encrypted",
                        pkcError
                    );
                    await this._endExchangeWithUnreadableChallengeVerification({ verification: msg, error: pkcError });
                    return;
                }

                let decryptedJson: any;

                try {
                    decryptedJson = await parseJsonWithPKCErrorIfFails(decryptedRawString);
                } catch (e) {
                    log.error(
                        "_handleIncomingChallengeVerificationPubsubMessage: could not parse decrypted challengeverification.encrypted as a json",
                        e
                    );
                    await this._endExchangeWithUnreadableChallengeVerification({ verification: msg, error: <PKCError>e });
                    return;
                }

                try {
                    // The verification of a query carries its answers, the verification of anything else a comment
                    if (this.getType() === "communityQuery")
                        decryptedQueryVerification = parseDecryptedCommunityQueryChallengeVerification(decryptedJson);
                    else decryptedChallengeVerification = parseDecryptedChallengeVerification(decryptedJson);
                } catch (e) {
                    log.error(
                        "_handleIncomingChallengeVerificationPubsubMessage: could not parse challengeverification.encrypted due to invalid schema",
                        e
                    );
                    await this._endExchangeWithUnreadableChallengeVerification({ verification: msg, error: <PKCError>e });
                    return;
                }
            }
        } else {
            newPublishingState = "failed";
            log.error(
                `_handleIncomingChallengeVerificationPubsubMessage: Challenge exchange with publication`,
                this.getType(),
                `has failed to pass`,
                "Challenge errors",
                msg.challengeErrors,
                `reason`,
                msg.reason
            );
        }

        const challengeVerificationMsg = { ...msg, ...decryptedChallengeVerification, ...decryptedQueryVerification };

        // Same re-check as in _handleIncomingChallengePubsubMessage: the guard at the top ran before the
        // awaits, and a copy of this CHALLENGEVERIFICATION from another provider may have recorded the
        // verdict since. The verdict is recorded here, synchronously after the last await above and
        // before the comment props are updated from it, so a copy is dropped before it re-verifies the
        // comment or emits "update" with nothing changed; "challengeverification" and the post-publish
        // cleanup run once per exchange as well (#349).
        if (this._challengeExchanges[msg.challengeRequestId.toString()].challengeVerification) {
            log.trace(
                "_handleIncomingChallengeVerificationPubsubMessage: Received a copy of a challenge verification that was already handled, ignoring it"
            );
            return;
        }
        // The verdict is the end of this publish unless a failure or stop() ended it while it was being decrypted. Once
        // recorded it lands, also if stop() runs during the awaits below
        if (!this._claimPublishEnd("verification")) return;
        this._challengeExchanges[msg.challengeRequestId.toString()].challengeVerification = challengeVerificationMsg;

        if (decryptedChallengeVerification?.comment) {
            try {
                await this._verifyDecryptedChallengeVerificationAndUpdateCommentProps(decryptedChallengeVerification);
            } catch (e) {
                log.error(
                    "_handleIncomingChallengeVerificationPubsubMessage: The comment in a successful challenge verification does not verify",
                    e
                );
                await this._tearDownThenWriteFailure(e as PKCError | Error);
                return;
            }
            log(
                "_handleIncomingChallengeVerificationPubsubMessage: Updated the props of this instance with challengeverification.encrypted"
            );
        }
        if (decryptedQueryVerification?.queryResults) {
            try {
                await this._decryptQueryResultsAndUpdateProps({
                    queryResults: decryptedQueryVerification.queryResults,
                    communityMessagePublicKey: msg.signature.publicKey
                });
            } catch (e) {
                log.error(
                    "_handleIncomingChallengeVerificationPubsubMessage: Failed to read the query results of a challenge verification",
                    e
                );
                await this._tearDownThenWriteFailure(e as PKCError | Error);
                return;
            }
        }

        // The emit runs the listeners of the application, and one that throws must not leave the exchange subscribed and
        // the publication registered, so the teardown that ends the publish is in a finally. The throw itself still
        // reaches _guardDetachedHandler, which reports it
        try {
            Object.values(this._challengeExchanges).forEach((exchange) => this._updatePubsubState("stopped", exchange.providerUrl));

            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState,
                newState: "stopped",
                event: {
                    name: "challengeverification",
                    args: [challengeVerificationMsg, this instanceof Comment && decryptedChallengeVerification ? this : undefined]
                }
            });
        } finally {
            await this._tearDownWithoutThrowing();
        }
    }

    // A success verification the community signed but whose encrypted part we cannot read. The exchange is over and the
    // no-response watchdog stopped watching once the challenge arrived, so end it here rather than stay "publishing" and
    // subscribed for good. It ends as failed: we cannot see what the community stored, so there is no result (for a
    // comment, not even its cid) to report as succeeded
    private async _endExchangeWithUnreadableChallengeVerification({
        verification,
        error
    }: {
        verification: ChallengeVerificationMessageType;
        error: PKCError | Error;
    }) {
        const exchange = this._challengeExchanges[verification.challengeRequestId.toString()];
        // A copy delivered by another provider ended it already (#349), or a failure or stop() did while it was decrypted
        if (exchange.challengeVerification || this._hasPublishEnded()) return;
        exchange.challengeVerification = verification;
        await this._endPublishWithFailure(() =>
            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState: "failed",
                event: { name: "error", args: [error] }
            })
        );
    }

    private _claimPublishEnd(endedBy: NonNullable<Publication["_publishEndedBy"]>): boolean {
        if (this._publishEndedBy) return false;
        this._publishEndedBy = endedBy;
        return true;
    }

    // Asked by the work a publish() started, after each of its awaits, and by the handlers of incoming messages
    private _hasPublishEnded(): boolean {
        return this._publishEndedBy !== undefined || this._pkc.destroyed;
    }

    // Ends the publish as a failure, unless a verdict or stop() already ended it: then nothing is written and undefined is
    // returned. The teardown comes first and awaits an unsubscribe, during which the subscription still delivers. The end
    // is recorded before it, so a verdict that arrives in that window is dropped instead of being written and then
    // overwritten by writeFailure, which writes "failed" and emits the error
    private async _endPublishWithFailure<T>(writeFailure: () => T): Promise<T | undefined> {
        if (!this._claimPublishEnd("failure")) return undefined;
        await this._postSucessOrFailurePublishing();
        return writeFailure();
    }

    // For a success verification that was recorded as the end of the publish and then turns out to be unusable: the
    // comment the community returned does not verify. Like a verification that cannot be read, there is no result to
    // report as succeeded, and nothing else would end the publication, which stayed "publishing" and subscribed
    private async _tearDownThenWriteFailure(error: PKCError | Error) {
        await this._tearDownWithoutThrowing();
        this._changePublicationStateEmitEventEmitStateChangeEvent({
            newPublishingState: "failed",
            event: { name: "error", args: [error] }
        });
    }

    private async _handleChallengeExchange(pubsubMsg: IpfsHttpClientPubsubMessage) {
        const log = this._log;

        let decodedJson: string;
        try {
            decodedJson = cborg.decode(pubsubMsg.data);
        } catch (e) {
            log.error("handleChallengeExchange: Failed to decode pubsub message", e);
            return;
        }

        const pubsubSchemas = [
            ChallengeVerificationMessageSchema.loose(),
            ChallengeMessageSchema.loose(),
            ChallengeRequestMessageSchema.loose(),
            ChallengeAnswerMessageSchema.loose()
        ];

        let pubsubMsgParsed:
            | ChallengeRequestMessageType
            | ChallengeMessageType
            | ChallengeAnswerMessageType
            | ChallengeVerificationMessageType
            | undefined;
        for (const pubsubSchema of pubsubSchemas) {
            const parseRes = pubsubSchema.safeParse(decodedJson);
            if (parseRes.success) {
                pubsubMsgParsed = parseRes.data;
                break;
            }
        }

        if (!pubsubMsgParsed) {
            log.error(`handleChallengeExchange: Failed to parse the schema of decoded pubsub message`, decodedJson);
            return;
        }

        if (pubsubMsgParsed.type === "CHALLENGEREQUEST" || pubsubMsgParsed.type === "CHALLENGEANSWER") {
            log.trace("handleChallengeExchange: Received unrelated pubsub message of type", pubsubMsgParsed.type);
        } else if (
            !Object.values(this._challengeExchanges).some((exchange) =>
                isDeepEqual(pubsubMsgParsed.challengeRequestId, exchange.challengeRequest.challengeRequestId)
            )
        ) {
            log.trace(`handleChallengeExchange: Received pubsub message with different challenge request id, ignoring it`);
        } else if (pubsubMsgParsed.type === "CHALLENGE") return this._handleIncomingChallengePubsubMessage(pubsubMsgParsed);
        else if (pubsubMsgParsed.type === "CHALLENGEVERIFICATION")
            return this._handleIncomingChallengeVerificationPubsubMessage(pubsubMsgParsed);
    }

    private _updatePubsubState(pubsubState: Publication["clients"]["pubsubKuboRpcClients"][string]["state"], keyOrUrl: string) {
        if (this._publishingToLocalCommunity) return; // there's no pubsub for local community
        const kuboOrHelia = this._clientsManager.getDefaultPubsubKuboRpcClientOrHelia();
        if ("_helia" in kuboOrHelia) this._clientsManager.updateLibp2pJsClientState(pubsubState, keyOrUrl);
        else this._clientsManager.updateKuboRpcPubsubState(pubsubState, keyOrUrl);
    }

    async publishChallengeAnswers({ challengeAnswers }: { challengeAnswers: DecryptedChallengeAnswerMessageType["challengeAnswers"] }) {
        const log = this._log;

        const toEncryptAnswers = parseDecryptedChallengeAnswerWithPKCErrorIfItFails(<DecryptedChallengeAnswer>{
            challengeAnswers: challengeAnswers
        });

        if (this._pkc._pkcRpcClient) {
            // Route on the RPC client alone: with an RPC client the challenge exchange runs
            // server-side and the local-pubsub branch below can never succeed (RPC-mode
            // _challengeExchanges carry no signer). A missing subscription id means the exchange
            // is over, so say that instead of the misleading errors the local branch would throw
            if (typeof this._rpcPublishSubscriptionId !== "number")
                throw new PKCError("ERR_RPC_CLIENT_NO_ACTIVE_PUBLISH_SUBSCRIPTION", { publishingState: this.publishingState });
            return this._pkc._pkcRpcClient.publishChallengeAnswers({
                subscriptionId: this._rpcPublishSubscriptionId,
                challengeAnswers: toEncryptAnswers.challengeAnswers
            });
        }

        // A verdict, a failure or stop() ended the exchange: an answer published now would reach nobody who is waiting
        // for it, and used to move a stopped publication to "waiting-challenge-verification"
        if (this._publishEndedBy)
            throw new PKCError("ERR_PUBLICATION_CHALLENGE_EXCHANGE_ENDED", {
                publicationType: this.getType(),
                state: this.state,
                publishingState: this.publishingState,
                endedBy: this._publishEndedBy
            });

        const challengeExchangesWithChallenge = Object.values(this._challengeExchanges).filter((exchange) => exchange.challenge);
        if (challengeExchangesWithChallenge.length === 0) throw Error("No challenge exchanges with challenge");
        if (challengeExchangesWithChallenge.length > 1) throw Error("We should only have one challenge exchange with challenge");

        const challengeExchange = challengeExchangesWithChallenge[0];
        const challengeRequestIdString = challengeExchange.challengeRequest.challengeRequestId.toString();

        // Each challenge is answered once. A second call, whether after the first answer was published or
        // while it is still being encrypted and signed, would put a second CHALLENGEANSWER on the topic;
        // the community rejects or errors on it, and for a locally hosted community that error would
        // propagate back here and mark a publication the community accepts as failed (#349). The claim
        // is made before the first await so two calls in the same tick cannot both pass.
        if (challengeExchange.challengeAnswer || challengeExchange.challengeAnswerPublishInFlight)
            throw new PKCError("ERR_CHALLENGE_ANSWER_ALREADY_PUBLISHED", {
                challengeRequestId: challengeRequestIdString,
                publishingState: this.publishingState
            });
        challengeExchange.challengeAnswerPublishInFlight = true;

        assert(this._community, "Local pkc-js needs publication._community to be defined to publish challenge answer");

        if (!challengeExchange.signer) throw Error("Signer is undefined for this challenge exchange");
        let answerMsgToPublish: ChallengeAnswerMessageType;
        try {
            const encryptedChallengeAnswers = await encryptEd25519AesGcm(
                JSON.stringify(toEncryptAnswers),
                challengeExchange.signer.privateKey,
                this._community.encryption.publicKey
            );

            const toSignAnswer: Omit<ChallengeAnswerMessageType, "signature"> = cleanUpBeforePublishing({
                type: "CHALLENGEANSWER",
                challengeRequestId: challengeExchange.challengeRequest.challengeRequestId,
                encrypted: encryptedChallengeAnswers,
                userAgent: this._pkc.userAgent,
                protocolVersion: env.PROTOCOL_VERSION,
                timestamp: timestamp()
            });

            answerMsgToPublish = <ChallengeAnswerMessageType>{
                ...toSignAnswer,
                signature: await signChallengeAnswer({ challengeAnswer: toSignAnswer, signer: challengeExchange.signer, log: this._log })
            };
        } catch (e) {
            challengeExchange.challengeAnswerPublishInFlight = false;
            throw e;
        }
        const throwIfExchangeEnded = () => {
            if (!this._publishEndedBy) return;
            challengeExchange.challengeAnswerPublishInFlight = false;
            throw new PKCError("ERR_PUBLICATION_CHALLENGE_EXCHANGE_ENDED", {
                publicationType: this.getType(),
                state: this.state,
                publishingState: this.publishingState,
                endedBy: this._publishEndedBy
            });
        };
        // The exchange can have ended while the answer was being encrypted and signed
        throwIfExchangeEnded();

        // TODO should be handling multiple providers with publishing challenge answer?
        // For now, let's just publish to the provider that got us the challenge and its request
        this._updatePublishingStateWithEmission("publishing-challenge-answer");
        // A publishingstatechange listener can have called stop() for the state just emitted
        throwIfExchangeEnded();
        this._updatePubsubState("publishing-challenge-answer", challengeExchange.providerUrl);

        if (this._publishingToLocalCommunity) {
            try {
                await this._publishingToLocalCommunity.handleChallengeAnswer(answerMsgToPublish);
            } catch (e) {
                this._challengeExchanges[challengeExchange.challengeRequest.challengeRequestId.toString()].challengeAnswerPublishError =
                    e as Error | PKCError;
                challengeExchange.challengeAnswerPublishInFlight = false;
                // Not when the publish ended while the answer was being published: that end settled the states
                if (!this._publishEndedBy) {
                    this._updatePublishingStateWithEmission("failed");
                    this._updatePubsubState("stopped", challengeExchange.providerUrl);
                }
                throw e;
            }
        } else {
            try {
                await this._clientsManager.pubsubPublishOnProvider(
                    this._communityChallengePubsubExchangeTopic(),
                    answerMsgToPublish,
                    challengeExchange.providerUrl
                );
            } catch (e) {
                this._challengeExchanges[challengeExchange.challengeRequest.challengeRequestId.toString()].challengeAnswerPublishError =
                    e as Error | PKCError;
                challengeExchange.challengeAnswerPublishInFlight = false;
                // Not when the publish ended while the answer was being published: that end settled the states
                if (!this._publishEndedBy) {
                    this._updatePublishingStateWithEmission("failed");
                    this._updatePubsubState("stopped", challengeExchange.providerUrl);
                }
                throw e;
            }
        }

        const decryptedChallengeAnswer = <DecryptedChallengeAnswerMessageType>{
            ...toEncryptAnswers,
            ...answerMsgToPublish
        };

        this._challengeExchanges[challengeExchange.challengeRequest.challengeRequestId.toString()].challengeAnswer =
            decryptedChallengeAnswer;
        this._challengeExchanges[challengeExchange.challengeRequest.challengeRequestId.toString()].challengeAnswerPublishTimestamp =
            timestamp();

        // stop() ran while the answer was being published: the publication is stopped and waits for nothing
        if (this._publishEndedBy === "stop") return;
        // A verdict that was recorded meanwhile already wrote the final states
        if (!this._publishEndedBy) {
            this._updatePublishingStateWithEmission("waiting-challenge-verification");
            const challengeTopic = this._community?.pubsubTopic;
            const providers = Object.entries(this._clientsManager.pubsubProviderSubscriptions)
                .filter(([, pubsubTopics]) => typeof challengeTopic === "string" && pubsubTopics.includes(challengeTopic))
                .map(([provider]) => provider);
            providers.forEach((provider) => this._updatePubsubState("waiting-challenge-verification", provider));
        }

        log(`publishChallengeAnswers: Responded to challenge with ${challengeAnswers.length} answer(s)`); // never the answers themselves (issue #493)
        this.emit("challengeanswer", decryptedChallengeAnswer);
    }

    private _validatePublicationFields() {
        if (typeof this.timestamp !== "number" || this.timestamp < 0)
            throw new PKCError("ERR_PUBLICATION_MISSING_FIELD", { type: this.getType, timestamp: this.timestamp });

        if (typeof this.author?.address !== "string")
            throw new PKCError("ERR_PUBLICATION_MISSING_FIELD", { type: this.getType(), authorAddress: this.author?.address });
        if (typeof this.communityAddress !== "string")
            throw new PKCError("ERR_PUBLICATION_MISSING_FIELD", { type: this.getType(), communityAddress: this.communityAddress });
    }

    // The check a community runs on acceptance, before the exchange starts. createComment() and the other create
    // calls already run it before signing, but an RPC client holds no resolvers and so can not: its server runs it
    // here, on the signed record the client sent. The same goes for an instance built from an already signed record.
    // Issue #673.
    private _validateAuthorNameIsNormalized() {
        const signed = this.raw.pubsubMessageToPublish as { author?: { name?: unknown } } | undefined;
        const authorName = signed?.author?.name;
        if (typeof authorName !== "string") return;
        const problem = findNameNormalizationProblem({ name: authorName, nameResolvers: this._pkc.nameResolvers });
        if (!problem) return;
        // Nothing was sent and the instance is not spent. Leave "publishing" unless stop() already ended the attempt
        if (this.state === "publishing") this._setStateWithEmission("stopped");
        throw new PKCError("ERR_AUTHOR_NAME_NOT_NORMALIZED", { authorName, ...problem });
    }

    // BSIP-22: run the check a community runs on acceptance before the exchange starts, so an author with an
    // invalid wallet entry gets a clear error here instead of a rejection from the community. Reads the signed wire record, not the runtime fields, so it checks exactly what is sent.
    private _validateAuthorWalletProofs() {
        const signed = this.raw.pubsubMessageToPublish as
            | { author?: { wallets?: Record<string, unknown> }; signature?: { publicKey?: string } }
            | undefined;
        const wallets = signed?.author?.wallets;
        if (!wallets || !signed?.signature?.publicKey) return;
        const authorPublicKey = getPKCAddressFromPublicKeySync(signed.signature.publicKey);
        for (const [chainTicker, entry] of Object.entries(wallets)) {
            const result = verifyAuthorWalletEntry({ entry, authorPublicKey, nowSeconds: timestamp() });
            if (result.outcome === "invalid") {
                // Nothing was sent and the instance is not spent. Leave "publishing" unless stop() already ended the attempt
                if (this.state === "publishing") this._setStateWithEmission("stopped");
                throw new PKCError("ERR_AUTHOR_WALLET_PROOF_IS_INVALID", { chainTicker, reason: result.reason, entry });
            }
        }
    }

    private _validateCommunityFields() {
        if (typeof this._community?.encryption?.publicKey !== "string")
            throw new PKCError("ERR_COMMUNITY_MISSING_FIELD", { communityPublicKey: this._community?.encryption?.publicKey });
    }

    _updatePublishingStateNoEmission(newState: Publication["publishingState"]) {
        this.publishingState = newState;
    }

    _updatePublishingStateWithEmission(newState: Publication["publishingState"]) {
        if (this.publishingState === newState) return;
        this.publishingState = newState;
        this.emit("publishingstatechange", this.publishingState);
    }

    private _updateRpcClientStateFromPublishingState(publishingState: Publication["publishingState"]) {
        // We're deriving the the rpc state from publishing state

        const mapper: Record<Publication["publishingState"], Publication["clients"]["pkcRpcClients"][0]["state"][]> = {
            failed: ["stopped"],
            "fetching-community-ipfs": ["fetching-community-ipfs"],
            "fetching-community-ipns": ["fetching-community-ipns"],
            "publishing-challenge-answer": ["publishing-challenge-answer"],
            "publishing-challenge-request": ["subscribing-pubsub", "publishing-challenge-request"],
            "resolving-community-name": ["resolving-community-name"],
            stopped: ["stopped"],
            succeeded: ["stopped"],
            "waiting-challenge": ["waiting-challenge"],
            "waiting-challenge-answers": ["waiting-challenge-answers"],
            "waiting-challenge-verification": ["waiting-challenge-verification"]
        };

        const newRpcClientState = mapper[publishingState] || [publishingState]; // In case RPC server transmitted a state we don't know about

        newRpcClientState.forEach(this._setRpcClientState.bind(this));
    }

    protected _setStateNoEmission(newState: Publication["state"]) {
        if (newState === this.state) return;
        this.state = newState;
    }

    protected _setStateWithEmission(newState: Publication["state"]) {
        if (newState === this.state) return;
        this.state = newState;
        this.emit("statechange", newState);
    }

    protected _setRpcClientState(newState: Publication["clients"]["pkcRpcClients"][""]["state"]) {
        const currentRpcUrl = keys(this.clients.pkcRpcClients)[0];
        if (newState === this.clients.pkcRpcClients[currentRpcUrl].state) return;
        this.clients.pkcRpcClients[currentRpcUrl].state = newState;
        this.clients.pkcRpcClients[currentRpcUrl].emit("statechange", newState);
    }

    // The topic to run the challenge exchange on. Absence of pubsubTopic on the record means the
    // community disabled the exchange (issue #229); there is no fallback to the community address.
    _communityChallengePubsubExchangeTopic(): string {
        const pubsubTopic = this._community?.pubsubTopic;
        if (typeof pubsubTopic !== "string")
            throw new PKCError("ERR_COMMUNITY_CHALLENGE_EXCHANGE_DISABLED", {
                communityAddress: this._community?.address ?? this.communityAddress,
                communityName: this._community?.name ?? this.communityName,
                communityPublicKey: this._community?.publicKey ?? this.communityPublicKey,
                publicationType: this.getType()
            });
        return pubsubTopic;
    }

    // Who must have signed an incoming CHALLENGE/CHALLENGEVERIFICATION. Deliberately NOT the pubsub
    // topic — the topic only happened to equal this address because of the init backfill (issue #229).
    //
    // community.encryption.publicKey is the right key, not signature.publicKey: we already encrypt the
    // challenge request TO it and decrypt the challenge FROM it, so whoever it names is by definition
    // the holder of the private key running the exchange, and therefore the signer of its messages.
    // signature.publicKey answers "who minted the record", a role that merely coincides today. Using
    // encryption makes both halves of the exchange attest to one identity, and it stays correct if a
    // delegated community (#233) ever splits minting from running the exchange. It is covered by
    // CommunitySignedPropertyNames, so it is authenticated by the record signature.
    private _communityChallengeMsgSignerAddress(): string {
        const encryptionPublicKey = this._community?.encryption?.publicKey;
        if (typeof encryptionPublicKey !== "string") throw Error("Failed to load the encryption public key of community");
        return getPKCAddressFromPublicKeySync(encryptionPublicKey);
    }

    // Fires when this publication is stopped, which pkc.destroy() also does: a publication stays in
    // pkc._publishingPublications until its run and any background refresh settle, and destroy() stops
    // every one of them. Not composed with the destroy signal itself: on Node 20/22 each AbortSignal.any()
    // over that never-aborted signal retained memory for the life of the pkc, once per publish (#502). The
    // remaining user, createCommunity() on a comment's update path, combines with destroy on its own.
    _getCommunityFetchAbortSignal(): AbortSignal {
        if (!this._communityFetchAbortSignal) {
            this._communityFetchAbortController = new AbortController();
            this._communityFetchAbortSignal = this._communityFetchAbortController.signal;
        }
        return this._communityFetchAbortSignal;
    }

    // Cancels and drains the stale-cache community refresh a finished publish left behind. For
    // Comment.stop(), which reaches Publication.stop() only while publishing: a comment whose publish
    // already succeeded can still be in pkc._publishingPublications with its refresh in flight, and
    // pkc.destroy() only reaches it through stop(). Resets the signal afterwards, since a comment
    // goes on to use it for update() after being stopped.
    protected async _cancelBackgroundCommunityRefresh() {
        this._communityFetchAbortController?.abort(
            new PKCError("ERR_GET_COMMUNITY_ABORTED", { publicationType: this.getType(), communityAddress: this.communityAddress })
        );
        // Reset before the drain, not after it: the refresh keeps the aborted signal it was given, and a publish() or
        // update() called right after a stop() that was not awaited must not be handed that aborted signal
        const refresh = this._backgroundCommunityRefresh;
        this._resetCommunityFetchAbortSignal();
        if (refresh) await refresh;
    }

    private _resetCommunityFetchAbortSignal() {
        this._communityFetchAbortController = undefined;
        this._communityFetchAbortSignal = undefined;
    }

    // Deliberately not composed with the pkc destroy signal: pkc.destroy() stops every publication in
    // _publishingPublications, which ends its run through _postSucessOrFailurePublishing, and on Node 22
    // each AbortSignal.any() over the never-aborted destroy signal retains ~180 bytes for the life of the pkc
    private _beginPublishRun() {
        this._publishRunAbortController = new AbortController();
        this._publishRunWaitSignal = this._publishRunAbortController.signal;
    }

    // Fires when the current publish run has finished (verification, failure, stop() or pkc.destroy())
    private _getPublishRunWaitSignal(): AbortSignal {
        if (!this._publishRunWaitSignal) this._beginPublishRun();
        return this._publishRunWaitSignal!;
    }

    // Fresh cache entry first, then a community instance this PKC keeps updating or running (its own loop
    // keeps the record current), then a stale cache entry, which _fetchCommunityForPublishing refreshes
    _getCommunityCache(): NonNullable<Publication["_community"]> | undefined {
        const cache = this._pkc._memCaches.communityForPublishing;
        if (cache.has(this.communityAddress)) return cache.get(this.communityAddress);
        return this._getCommunityFromLiveInstance() ?? cache.get(this.communityAddress, { allowStale: true });
    }

    private _getCommunityFromLiveInstance(): NonNullable<Publication["_community"]> | undefined {
        const subInstance =
            findUpdatingCommunity(this._pkc, { publicKey: this.communityPublicKey, name: this.communityName }) ||
            findStartedCommunity(this._pkc, { publicKey: this.communityPublicKey, name: this.communityName });
        const subIpfs = subInstance?.raw.communityIpfs;
        // A by-key instance follows a record that no longer claims the name this publication is addressed to;
        // leave it to the network path, which refuses it
        if (
            subIpfs &&
            findCommunityRecordNameMismatch({
                requestedName: this.communityName,
                record: subIpfs,
                communityPublicKey: subInstance.publicKey
            })
        )
            return undefined;
        if (subIpfs && subInstance.publicKey)
            return {
                address: subInstance.address,
                publicKey: subInstance.publicKey,
                name: subInstance.name,
                encryption: subIpfs.encryption,
                pubsubTopic: subIpfs.pubsubTopic
            };
        return undefined;
    }

    async _fetchCommunityForPublishing(): Promise<NonNullable<Publication["_community"]>> {
        const log = this._log;
        const cachedCommunity = this._getCommunityCache();

        if (cachedCommunity) {
            // We will use the cached community even though it's stale
            // And in the background we will fetch a new one and update the cache
            // cache.has will return false if the item is stale. A record served by a live updating or
            // started instance is current already: its own loop fetches it. Refreshing it anyway fired a
            // pkc.getCommunity() per publish, since over RPC nothing ever made the cache entry fresh (#490)
            const isFresh =
                this._pkc._memCaches.communityForPublishing.has(this.communityAddress) ||
                this._getCommunityFromLiveInstance() !== undefined;
            if (!isFresh) {
                log("_fetchCommunityForPublishing: The cache of community is stale, we will use the cached and update in the background");
                // Held on the publication so stop() can drain it. Without that the refresh outlives
                // the PKC and goes on creating community instances after teardown (issue #270).
                const refresh = this._pkc
                    .getCommunity({
                        publicKey: this.communityPublicKey,
                        name: this.communityName,
                        abortSignal: this._getCommunityFetchAbortSignal()
                    })
                    .then((community) => {
                        // The non-RPC network fetch writes this cache itself; getCommunity over RPC does
                        // not, which left the entry stale and refreshed it again on every publish (#490)
                        const record = community.raw.communityIpfs;
                        if (record && community.publicKey)
                            this._pkc._memCaches.communityForPublishing.set(this.communityAddress, {
                                address: community.address,
                                publicKey: community.publicKey,
                                name: community.name,
                                encryption: record.encryption,
                                pubsubTopic: record.pubsubTopic
                            });
                    })
                    .catch((e) => {
                        // Cancelling the refresh is what stop() asked for, so it is not an error.
                        if (e?.code === "ERR_GET_COMMUNITY_ABORTED")
                            log(
                                "_fetchCommunityForPublishing: Stopped the background refresh of the community cache",
                                this.communityAddress
                            );
                        else {
                            // The community no longer claims this name, so the cached entry must not serve it again
                            if (e?.code === "ERR_COMMUNITY_RECORD_NAME_DOES_NOT_MATCH_REQUESTED_NAME")
                                this._pkc._memCaches.communityForPublishing.delete(this.communityAddress);
                            log.error("_fetchCommunityForPublishing: Failed to update cache of community", this.communityAddress, e);
                        }
                    })
                    .finally(() => {
                        if (this._backgroundCommunityRefresh === refresh) this._backgroundCommunityRefresh = undefined;
                    });
                this._backgroundCommunityRefresh = refresh;
            }
            return cachedCommunity;
        } else return this._clientsManager.fetchCommunityForPublishingWithCacheGuard();
    }

    async stop() {
        // Ends the publish, unless a verdict or a failure already did: that end still lands, with its own final
        // publishingState, which this stop() must not replace with "stopped". An instance that was never published has no
        // publish to end and stays publishable
        const wasPublishCalled = this._isPublishSpent || this._isPublishCallRunning;
        if (wasPublishCalled) this._isPublishSpent = true; // also a publish() that stop() catches in pre-flight
        const endedByThisStop = wasPublishCalled ? this._claimPublishEnd("stop") : true;
        // Abort first, so the drain below unwinds an in-flight fetch instead of waiting it out. Only
        // stop() does this, never the success funnel: a refresh fired to warm a stale cache should
        // still finish after a publish succeeds.
        this._communityFetchAbortController?.abort(
            new PKCError("ERR_GET_COMMUNITY_ABORTED", { publicationType: this.getType(), communityAddress: this.communityAddress })
        );
        // With no publish to end, a publish() may follow this stop() before it resolves, and it needs a live signal
        if (!wasPublishCalled) this._resetCommunityFetchAbortSignal();
        try {
            await this._postSucessOrFailurePublishing();
        } finally {
            // Stopping the publication does not cancel a refresh that is already in flight, so wait
            // it out. On the pkc.destroy() path the destroy abort has already fired, so this unwinds
            // fast. In a finally because pkc.destroy() catches a rejecting stop() and then clears
            // _publishingPublications, so a cleanup failure would otherwise leave the refresh
            // running past teardown, which is the exact thing this is here to prevent.
            // Only a publish this stop() ended has a refresh to drain: one that started since is not this stop()'s to wait for
            if (wasPublishCalled && this._backgroundCommunityRefresh) await this._backgroundCommunityRefresh;
            // A stop() that had no publish to end leaves a publish() that started since alone
            const publishStartedSinceThisStop = !wasPublishCalled && (this._isPublishSpent || this._isPublishCallRunning);
            if (endedByThisStop && !publishStartedSinceThisStop) this._updatePublishingStateWithEmission("stopped");
        }
    }

    _isAllAttemptsExhausted(maxNumOfChallengeExchanges: number): boolean {
        // When all providers failed to publish
        // OR they're done with waiting

        const challengeExchanges = Object.values(this._challengeExchanges);
        if (challengeExchanges.length !== maxNumOfChallengeExchanges) return false;

        return challengeExchanges.every((exchange) => {
            // An exchange that received a challenge or a verification is alive: the community is
            // talking to us on it, however old its request is. Request age only measures silence
            // (issue #340).
            if (exchange.challenge || exchange.challengeVerification) return false;
            if (exchange.challengeRequestPublishError || exchange.challengeAnswerPublishError) return true;
            const doneWaitingForChallenge =
                typeof exchange.challengeRequestPublishTimestamp === "number" &&
                exchange.challengeRequestPublishTimestamp + this._setProviderFailureThresholdSeconds <= timestamp();
            return doneWaitingForChallenge;
        });
    }

    // True when at least one challenge request reached pubsub without the provider throwing. The
    // publish timestamp is only recorded after a successful publish call.
    private _wasAnyChallengeRequestPublished(): boolean {
        return Object.values(this._challengeExchanges).some(
            (exchange) => typeof exchange.challengeRequestPublishTimestamp === "number" && !exchange.challengeRequestPublishError
        );
    }

    // stop() and pkc.destroy() are not cancellation: they unsubscribe and mark us stopped, but a
    // pubsub subscribe that was already in flight still resolves afterwards and the publish loop
    // carries on to publish a challenge request behind a torn-down PKC. Worse, that subscribe
    // re-established a subscription after teardown already ran its unsubscribe, so returning
    // without undoing it leaves it dangling on the provider. Returns true when the caller should
    // abandon this provider (issue #270).
    // The same holds when the publish ended any other way while subscribing (a verdict on an earlier provider's request).
    private async _abandonProviderIfStoppedWhileSubscribing(providerUrl: string): Promise<boolean> {
        if (!this._hasPublishEnded() && (this.state as Publication["state"]) !== "stopped") return false;
        const log = this._log;
        log(
            "_abandonProviderIfStoppedWhileSubscribing: Publication was stopped while subscribing to pubsub, will not publish a challenge request",
            providerUrl
        );
        try {
            await this._clientsManager.pubsubUnsubscribeOnProvider(
                this._communityChallengePubsubExchangeTopic(),
                providerUrl,
                this._handleChallengeExchange
            );
        } catch (e) {
            log.error(
                "_abandonProviderIfStoppedWhileSubscribing: Failed to undo the pubsub subscription that resolved after being stopped",
                providerUrl,
                e
            );
        }
        this._updatePubsubState("stopped", providerUrl);
        return true;
    }

    // A refresh fired at the start of publish can outlive the exchange it was fired from:
    // getCommunity() on a remote community waits for an IPNS update, while a local challenge
    // exchange finishes in milliseconds. Stay registered until it settles, otherwise the publish
    // ends, we unregister, and pkc.destroy() has nothing left to drain the refresh through.
    private _unregisterFromPkcOncePublishWorkSettles() {
        const refresh = this._backgroundCommunityRefresh;
        if (refresh) void refresh.finally(() => this._pkc._publishingPublications.delete(this));
        else this._pkc._publishingPublications.delete(this);
    }

    // Wraps an entry point nothing awaits (a pubsub or RPC subscription handler, a listener on a local community) in the
    // shared guard (src/detached-guard.ts): a throw there is an unhandled rejection, which ends a Node process, and with it
    // every other publication, community and RPC client it serves. The failure becomes the end of this one publication.
    private _guardDetachedHandler<Args extends unknown[], Result>(
        entryPoint: string,
        handler: (...args: Args) => Result
    ): (...args: Args) => Result extends PromiseLike<unknown> ? Promise<void> : void {
        return guardDetached({
            entryPoint: `Publication ${entryPoint}`,
            log: this._log,
            handler,
            onFailure: (cause) => this._endPublicationAfterDetachedFailure(entryPoint, cause)
        });
    }

    // Before an end nothing can recover the exchange, so the publication fails (first end wins, see _claimPublishEnd).
    // After a verdict its outcome stands and the error is only reported. After stop() the caller has left, so it is only
    // logged. The teardown never masks the failure, and runs before the error is emitted. The emit is NOT contained: with no
    // "error" listener on the publication or the pkc, or with one that throws, it throws, which is the documented behaviour
    // for an unlistened error (README, "Error handling") and the same as for every other detached entry point.
    private async _endPublicationAfterDetachedFailure(entryPoint: string, cause: unknown): Promise<void> {
        const log = this._log;
        log.error(`_endPublicationAfterDetachedFailure: Handler ${entryPoint} of a publication threw`, cause);
        const error = new PKCError("ERR_PUBLICATION_INTERNAL_ERROR", { entryPoint, cause });
        const endedBefore = this._publishEndedBy;
        const failsThePublication = this._claimPublishEnd("failure");
        if (failsThePublication) {
            try {
                await this._postSucessOrFailurePublishing();
            } catch (teardownError) {
                log.error(`_endPublicationAfterDetachedFailure: Teardown after the failure of ${entryPoint} threw as well`, teardownError);
            }
            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState: "failed",
                event: { name: "error", args: [error] }
            });
        } else if (endedBefore !== "stop") this.emit("error", error);
    }

    // For the places that end a publish after its verdict: a teardown that rejects must not replace the error the caller is
    // already propagating (a listener of the application that threw), and must not stop the failure from being written
    private async _tearDownWithoutThrowing(): Promise<void> {
        try {
            await this._postSucessOrFailurePublishing();
        } catch (teardownError) {
            this._log.error("_tearDownWithoutThrowing: The teardown that ends the publish threw", teardownError);
        }
    }

    private async _postSucessOrFailurePublishing() {
        const log = this._log;
        this._publishRunAbortController?.abort();
        this._unregisterFromPkcOncePublishWorkSettles();
        // Only a publication that is still publishing. After a verdict the state is "stopped" already, and a listener of
        // that verdict may have started the comment's update loop since ("updating"), which this must not undo
        if (this.state === "publishing") this._setStateWithEmission("stopped");
        if (this._rpcPublishSubscriptionId) {
            // Cleared synchronously before the awaited unsubscribe so the deferred
            // attach-and-replay timer from _publishWithRpc (#314) sees the teardown immediately
            const subscriptionId = this._rpcPublishSubscriptionId;
            this._rpcPublishSubscriptionId = undefined;
            try {
                await this._pkc._pkcRpcClient!.unsubscribe(subscriptionId);
            } catch (e) {
                log.error("_postSucessOrFailurePublishing: Failed to unsubscribe from publication publish", e);
            }
            this._setRpcClientState("stopped");
        } else if (!this._pkc._pkcRpcClient && typeof this._community?.pubsubTopic === "string") {
            // The client is publishing to pubsub without using PKC RPC. Routed on the RPC
            // client's absence, not just the subscription id: with an RPC client the id may
            // already be cleared (the challengeverification handler clears it synchronously
            // before its awaited unsubscribe), and this branch can never succeed in RPC mode -
            // _updatePubsubState needs a default pubsub provider and an RPC-mode PKC has none
            await this._clientsManager.pubsubUnsubscribe(this._community.pubsubTopic, this._handleChallengeExchange);
            Object.values(this._challengeExchanges).forEach((exchange) => this._updatePubsubState("stopped", exchange.providerUrl));
        }
    }

    private _handleIncomingChallengeRequestFromRpc(args: any) {
        const encodedRequest: EncodedDecryptedChallengeRequestMessageType = args.params.result;
        const request = decodeRpcChallengeRequestPubsubMsg(encodedRequest);
        this._challengeExchanges[request.challengeRequestId.toString()] = {
            ...this._challengeExchanges[request.challengeRequestId.toString()],
            challengeRequest: request,
            challengeRequestPublishTimestamp: timestamp(),
            providerUrl: Object.keys(this.clients.pkcRpcClients)[0]
        };
        this.emit("challengerequest", request);
    }

    private _handleIncomingChallengeFromRpc(args: any) {
        const encodedChallenge: EncodedDecryptedChallengeMessageType = args.params.result;
        const challenge = decodeRpcChallengePubsubMsg(encodedChallenge);
        this._challengeExchanges[challenge.challengeRequestId.toString()] = {
            ...this._challengeExchanges[challenge.challengeRequestId.toString()],
            challenge,
            challengeRequestPublishTimestamp: timestamp()
        };

        this.emit("challenge", challenge);
    }

    private _handleIncomingChallengeAnswerFromRpc(args: any) {
        const encodedChallengeAnswer: EncodedDecryptedChallengeAnswerMessageType = args.params.result;

        const challengeAnswerMsg = decodeRpcChallengeAnswerPubsubMsg(encodedChallengeAnswer);
        this._challengeExchanges[challengeAnswerMsg.challengeRequestId.toString()] = {
            ...this._challengeExchanges[challengeAnswerMsg.challengeRequestId.toString()],
            challengeAnswer: challengeAnswerMsg,
            challengeAnswerPublishTimestamp: timestamp()
        };
        this.emit("challengeanswer", challengeAnswerMsg);
    }

    private async _handleIncomingChallengeVerificationFromRpc(args: any) {
        const { challengeVerification: encoded, runtimeFields } = args.params.result;
        const decoded = decodeRpcChallengeVerificationPubsubMsg(encoded);
        // The verdict is the end of this publish, unless a failure the server reported (or stop()) already ended it and is
        // still unsubscribing: this subscription delivers until the server answers that call
        if (!this._claimPublishEnd("verification")) return;
        this._challengeExchanges[decoded.challengeRequestId.toString()] = {
            ...this._challengeExchanges[decoded.challengeRequestId.toString()],
            challengeVerification: decoded
        };
        await this._handleRpcChallengeVerification(decoded, runtimeFields);
    }

    private _handleIncomingPublishingStateFromRpc(args: any) {
        // The server sends its publishing state after challengeverification. The verdict handler here may still
        // be applying the returned comment, or it may have already announced the outcome while unsubscribing.
        if (this._publishEndedBy === "verification") return;
        const publishState: Publication["publishingState"] = args.params.result.state; // we're optimistic that RPC server transmitted a correct string
        if (publishState === this.publishingState) this.emit("publishingstatechange", publishState);
        else this._updatePublishingStateWithEmission(publishState);
        this._updateRpcClientStateFromPublishingState(publishState);
    }

    private _handleIncomingStateFromRpc(args: any) {
        const state: Publication["state"] = args.params.result.state; // optimistic here, we're not validating it via schema
    }

    private async _handleIncomingErrorFromRpc(args: any) {
        const log = this._log;
        const error: PublicationRpcErrorToTransmit = args.params.result;
        // The server's publish() threw, or its publication stopped with this error: either way the publish ended there, so
        // end it here too, or this instance stays publishing, registered and subscribed until stop(). An error that left
        // the server's publication publishing (a challenge answer that could not be published) is one the caller can
        // still act on
        const endedOnServer = error.details?.publishThrowError || error.details?.newState === "stopped";
        if (endedOnServer) {
            if (!this._claimPublishEnd("failure")) {
                // A verdict or stop() already ended it. An error the server only emitted is still the caller's to see
                if (!error.details?.publishThrowError) this.emit("error", error);
                return;
            }
            log.error("_handleIncomingErrorFromRpc: The publication failed on the RPC server, will stop publication", error);
            await this._postSucessOrFailurePublishing();
            // The error first, then the state change, the order a publication emits them in. The server's own state
            // change follows its error and is ignored from here on (see _publishWithRpc)
            this._changePublicationStateEmitEventEmitStateChangeEvent({
                newPublishingState: error.details?.newPublishingState ?? "failed",
                event: { name: "error", args: [error] }
            });
            return;
        }
        if (error.details?.newPublishingState) this._updatePublishingStateNoEmission(error.details.newPublishingState);
        this.emit("error", error);
    }

    async _publishWithRpc() {
        if (!this._pkc._pkcRpcClient) throw Error("Can't publish to RPC without publication.pkc.pkcRpcClient being defined");
        this._setStateWithEmission("publishing");

        const rpcClient = this._pkc._pkcRpcClient;
        const pubNameToPublishFunction = {
            comment: rpcClient.publishComment,
            vote: rpcClient.publishVote,
            commentEdit: rpcClient.publishCommentEdit,
            commentModeration: rpcClient.publishCommentModeration,
            communityEdit: rpcClient.publishCommunityEdit,
            communityQuery: rpcClient.publishCommunityQuery
        } as const;

        // PKCRpcClient will take care of zod parsing for us
        // Each publish method expects its specific type, but toJSONPubsubRequestToEncrypt() returns the correct shape at runtime
        const publishFn = pubNameToPublishFunction[this.getType()] as (args: DecryptedChallengeRequest) => Promise<RpcSubscriptionIdResult>;
        const { subscriptionId } = await publishFn.bind(rpcClient)(this.toJSONPubsubRequestToEncrypt());
        if (this._hasPublishEnded()) {
            // stop() ran while the server was starting this publish and found no subscription id to unsubscribe. The
            // server answers only after its publish() started, so drop the subscription here or its events reach a
            // stopped instance that nothing tracks any more
            try {
                await rpcClient.unsubscribe(subscriptionId);
            } catch (e) {
                this._log.error("_publishWithRpc: Failed to unsubscribe from a publish stopped while starting", e);
            }
            return;
        }
        this._rpcPublishSubscriptionId = subscriptionId;

        // The RPC client removes these handlers only once an unsubscribe call returns, so the subscription still delivers
        // events after stop(), while its unsubscribe is pending. Like the pubsub messages of a stopped publication, they
        // are ignored: a verdict used to land on the stopped publication
        // The same goes for a publish that failed: the server's remaining events, such as the state change that follows
        // its error, would land in the middle of the teardown or after it
        const unlessStopped = (handler: (args: unknown) => unknown) => (args: unknown) => {
            if (this._publishEndedBy !== "stop" && this._publishEndedBy !== "failure") return handler(args);
        };
        // Deferred so a listener attached synchronously after `await publish()` resolves still
        // receives events the server emitted before the publish response (#314); see
        // attachSubscriptionHandlersDeferred for the mechanism
        rpcClient.attachSubscriptionHandlersDeferred({
            subscriptionId,
            isStale: () => this._rpcPublishSubscriptionId !== subscriptionId,
            attach: (subscription) =>
                subscription
                    .on(
                        "challengerequest",
                        unlessStopped(
                            this._guardDetachedHandler(
                                "_handleIncomingChallengeRequestFromRpc",
                                this._handleIncomingChallengeRequestFromRpc.bind(this)
                            )
                        )
                    )
                    .on(
                        "challenge",
                        unlessStopped(
                            this._guardDetachedHandler("_handleIncomingChallengeFromRpc", this._handleIncomingChallengeFromRpc.bind(this))
                        )
                    )
                    .on(
                        "challengeanswer",
                        unlessStopped(
                            this._guardDetachedHandler(
                                "_handleIncomingChallengeAnswerFromRpc",
                                this._handleIncomingChallengeAnswerFromRpc.bind(this)
                            )
                        )
                    )
                    .on(
                        "challengeverification",
                        unlessStopped(
                            this._guardDetachedHandler(
                                "_handleIncomingChallengeVerificationFromRpc",
                                this._handleIncomingChallengeVerificationFromRpc.bind(this)
                            )
                        )
                    )
                    .on(
                        "publishingstatechange",
                        unlessStopped(
                            this._guardDetachedHandler(
                                "_handleIncomingPublishingStateFromRpc",
                                this._handleIncomingPublishingStateFromRpc.bind(this)
                            )
                        )
                    )
                    .on(
                        "statechange",
                        unlessStopped(
                            this._guardDetachedHandler("_handleIncomingStateFromRpc", this._handleIncomingStateFromRpc.bind(this))
                        )
                    )
                    .on(
                        "error",
                        unlessStopped(
                            this._guardDetachedHandler("_handleIncomingErrorFromRpc", this._handleIncomingErrorFromRpc.bind(this))
                        )
                    ),
            // Pre-deferral a replay throw rejected publish(); the helper contains it (log,
            // surface as an "error" event, stop)
            replayErrorContainment: {
                entityName: "publication",
                log: this._log,
                emitError: (error) => this.emit("error", error),
                stop: () => this.stop()
            }
        });
    }

    private _changePublicationStateEmitEventEmitStateChangeEvent<
        T extends keyof Omit<PublicationEvents, "statechange" | "publishingstatechange">
    >(opts: {
        event: { name: T; args: PublicationEventArgs<T> };
        newPublishingState?: Publication["publishingState"];
        newState?: Publication["state"];
    }) {
        // this code block is only called on a community whose update loop is already started
        // never called in a community that is mirroring a community with an update loop
        const shouldEmitStateChange = opts.newState && opts.newState !== this.state;
        const shouldEmitPublishingstatechange = opts.newPublishingState && opts.newPublishingState !== this.publishingState;
        if (opts.newState) this._setStateNoEmission(opts.newState);
        if (opts.newPublishingState) this._updatePublishingStateNoEmission(opts.newPublishingState);

        this.emit(opts.event.name, ...opts.event.args);

        if (shouldEmitStateChange) this.emit("statechange", this.state);
        if (shouldEmitPublishingstatechange) this.emit("publishingstatechange", this.publishingState);
    }

    private async _signAndValidateChallengeRequestBeforePublishing(
        toSignMsg: Omit<ChallengeRequestMessageType, "signature">,
        pubsubSigner: SignerType
    ): Promise<ChallengeRequestMessageType> {
        // No validation for now, we might add in the future
        return {
            ...toSignMsg,
            signature: await signChallengeRequest({ request: toSignMsg, signer: pubsubSigner, log: this._log })
        };
    }

    private _didWeReceiveChallengeOrChallengeVerification() {
        return Object.values(this._challengeExchanges).some((exchange) => exchange.challenge || exchange.challengeVerification);
    }

    private async _generateChallengeRequestToPublish(
        providerUrl: string,
        acceptedChallengeTypes: DecryptedChallengeRequestMessageType["acceptedChallengeTypes"]
    ) {
        const log = this._log;
        const pubsubMessageSigner = await this._pkc.createSigner();

        const pubsubMsgToEncrypt = this.toJSONPubsubRequestToEncrypt();
        const encrypted = await encryptEd25519AesGcm(
            JSON.stringify(pubsubMsgToEncrypt),
            pubsubMessageSigner.privateKey,
            this._community!.encryption.publicKey
        );

        const challengeRequestId = await getBufferedPKCAddressFromPublicKey(pubsubMessageSigner.publicKey);

        const toSignMsg: Omit<ChallengeRequestMessageType, "signature"> = cleanUpBeforePublishing({
            type: "CHALLENGEREQUEST",
            encrypted,
            challengeRequestId,
            acceptedChallengeTypes,
            userAgent: this._pkc.userAgent,
            protocolVersion: env.PROTOCOL_VERSION,
            timestamp: timestamp()
        });

        const challengeRequest = await this._signAndValidateChallengeRequestBeforePublishing(toSignMsg, pubsubMessageSigner);
        log(
            "_generateChallengeRequestToPublish: Attempting to publish",
            this.getType(),
            "to pubsub topic",
            this._community?.pubsubTopic,
            "with provider",
            providerUrl,
            "request.encrypted=",
            pubsubMsgToEncrypt
        );

        const decryptedChallengeRequest = <DecryptedChallengeRequestMessageType>{ ...challengeRequest, ...pubsubMsgToEncrypt };

        this._challengeExchanges[challengeRequestId.toString()] = {
            challengeRequest: decryptedChallengeRequest,
            signer: pubsubMessageSigner,
            providerUrl
        };

        return challengeRequest;
    }

    async _initCommunity() {
        if (this._community) return;
        try {
            this._community = await this._fetchCommunityForPublishing();
            this._validateCommunityFields();
        } catch (e) {
            // A fetch aborted by stop() rejects after stop() settled the states, which must stay "stopped"
            if (!this._hasPublishEnded()) {
                this._setStateWithEmission("stopped");
                this._updatePublishingStateWithEmission("failed");
            }
            throw e;
        }
    }

    private _challengeExchangesFormattedForErrors() {
        const serializeError = (error: Error | PKCError | undefined) => {
            if (!error) return undefined;
            if ("toJSON" in error && typeof error.toJSON === "function") return error.toJSON();
            return { message: error.message, stack: error.stack, code: (error as NodeJS.ErrnoException).code };
        };

        const omitEncrypted = <T extends { encrypted?: unknown }>(msg: T | undefined) => {
            if (!msg) return undefined;
            return omit(msg, ["encrypted"]);
        };

        return Object.values(this._challengeExchanges).map((exchange) => ({
            challengeRequest: omitEncrypted(exchange.challengeRequest),
            challengeAnswer: omitEncrypted(exchange.challengeAnswer),
            challenge: omitEncrypted(exchange.challenge),
            challengeVerification: omitEncrypted(exchange.challengeVerification),
            challengeRequestPublishTimestamp: exchange.challengeRequestPublishTimestamp,
            challengeAnswerPublishTimestamp: exchange.challengeAnswerPublishTimestamp,
            providerUrl: exchange.providerUrl,
            challengeRequestPublishError: serializeError(exchange.challengeRequestPublishError),
            challengeAnswerPublishError: serializeError(exchange.challengeAnswerPublishError),
            timedoutWaitingForChallengeRequestResponse:
                !exchange.challengeVerification &&
                !exchange.challenge &&
                typeof exchange.challengeRequestPublishTimestamp === "number" &&
                exchange.challengeRequestPublishTimestamp + this._setProviderFailureThresholdSeconds <= timestamp()
        }));
    }

    private _libp2pJsClientHeliaContexts(): Record<string, HeliaDebugContext> {
        const contexts: Record<string, HeliaDebugContext> = {};
        for (const [key, client] of Object.entries(this._pkc.clients.libp2pJsClients)) contexts[key] = getHeliaDebugContext(client._helia);
        return contexts;
    }

    private async _handleNotReceivingResponseToChallengeRequest({
        providers,
        currentPubsubProviderIndex,
        acceptedChallengeTypes
    }: {
        providers: string[];
        currentPubsubProviderIndex: number;
        acceptedChallengeTypes: DecryptedChallengeRequestMessageType["acceptedChallengeTypes"];
    }) {
        // Aborted once the publish run is over, so the waits below end with it
        const runSignal = this._getPublishRunWaitSignal();
        await sleepUntilTimeoutOrAbort(this._publishToDifferentProviderThresholdSeconds * 1000, runSignal);

        // pkc.destroy() and the end of the run (verification, failure, stop()) abort the sleep above, so
        // neither teardown nor garbage collection waits it out. Bail before doing any re-publish work:
        // otherwise we'd create a signer on a destroyed pkc (throwing ERR_PKC_IS_DESTROYED), re-publish a
        // stopped publication, or re-subscribe/re-dial peers that nothing is left to tear down.
        if (this._hasPublishEnded()) return;
        if (this._didWeReceiveChallengeOrChallengeVerification()) return;

        // this provider did not get us a challenge or challenge verification
        const currentPubsubProvider = providers[currentPubsubProviderIndex];
        this._pkc._stats.recordGatewayFailure(currentPubsubProvider, "pubsub-publish");
        this._pkc._stats.recordGatewayFailure(currentPubsubProvider, "pubsub-subscribe");
        const log = this._log;

        if (this._isAllAttemptsExhausted(providers.length)) {
            // pkc-js tried all providers and still no response is received
            log.error(`_handleNotReceivingResponseToChallengeRequest: Failed to receive any response for publication`, this.getType());
            await this._endPublishWithFailure(() => {
                const error = new PKCError("ERR_PUBSUB_DID_NOT_RECEIVE_RESPONSE_AFTER_PUBLISHING_CHALLENGE_REQUEST", {
                    challengeExchanges: this._challengeExchangesFormattedForErrors(),
                    publishToDifferentProviderThresholdSeconds: this._publishToDifferentProviderThresholdSeconds,
                    providerHeliaContexts: this._libp2pJsClientHeliaContexts()
                });

                this._changePublicationStateEmitEventEmitStateChangeEvent({
                    newPublishingState: "failed",
                    event: { name: "error", args: [error] }
                });
            });
        } else if (this.state === "stopped") {
            log.error(`_handleNotReceivingResponseToChallengeRequest: Publication is stopped, will not re-publish`);
            await this._postSucessOrFailurePublishing();
        } else {
            if (currentPubsubProviderIndex + 1 < providers.length) {
                // let's publish to the next provider

                log(
                    `_handleNotReceivingResponseToChallengeRequest: Re-publishing publication after ${this._publishToDifferentProviderThresholdSeconds}s of not receiving challenge from provider (${currentPubsubProvider})`
                );

                currentPubsubProviderIndex += 1;
                while (!this._didWeReceiveChallengeOrChallengeVerification() && currentPubsubProviderIndex < providers.length) {
                    const providerUrl = providers[currentPubsubProviderIndex];
                    if (this._hasPublishEnded()) return;
                    const challengeRequest = await this._generateChallengeRequestToPublish(providerUrl, acceptedChallengeTypes);
                    if (this._hasPublishEnded()) return;

                    this._updatePublishingStateWithEmission("publishing-challenge-request");
                    this._updatePubsubState("subscribing-pubsub", providerUrl);
                    try {
                        await this._clientsManager.pubsubSubscribeOnProvider(
                            this._communityChallengePubsubExchangeTopic(),
                            this._handleChallengeExchange,
                            providerUrl
                        );
                        if (await this._abandonProviderIfStoppedWhileSubscribing(providerUrl)) return;
                        this._updatePubsubState("publishing-challenge-request", providerUrl);
                        await this._clientsManager.pubsubPublishOnProvider(
                            this._communityChallengePubsubExchangeTopic(),
                            challengeRequest,
                            providerUrl
                        );
                        this._challengeExchanges[challengeRequest.challengeRequestId.toString()].challengeRequestPublishTimestamp =
                            timestamp();
                    } catch (e) {
                        if (this._hasPublishEnded()) return;
                        log.error(
                            "_handleNotReceivingResponseToChallengeRequest: Failed to publish challenge request using provider ",
                            providerUrl,
                            e
                        );
                        this._challengeExchanges[challengeRequest.challengeRequestId.toString()].challengeRequestPublishError = e as
                            | Error
                            | PKCError;
                        continue;
                    } finally {
                        currentPubsubProviderIndex += 1;
                    }
                    if (this._hasPublishEnded()) return;
                    const decryptedRequest = this._challengeExchanges[challengeRequest.challengeRequestId.toString()].challengeRequest;
                    // The first request's challenge can land while the retry's publish call is still
                    // in flight; the publication is then already waiting for answers (or verified) and
                    // must not be moved back to "waiting-challenge" (issue #340).
                    if (!this._didWeReceiveChallengeOrChallengeVerification()) {
                        this._updatePubsubState("waiting-challenge", providerUrl);
                        this._updatePublishingStateWithEmission("waiting-challenge");
                    }

                    log(
                        `_handleNotReceivingResponseToChallengeRequest: Published a challenge request of publication`,
                        this.getType(),
                        "with provider",
                        providerUrl
                    );
                    this.emit("challengerequest", decryptedRequest);
                    if (currentPubsubProviderIndex !== providers.length)
                        await sleepUntilTimeoutOrAbort(this._publishToDifferentProviderThresholdSeconds * 1000, runSignal);
                    if (this._hasPublishEnded()) return;
                }
            } else {
                // The request is held by the last provider (the ones before it threw), so there is nobody left to
                // retry with. Give it the same failure wait as a retried request below. Stopping here instead left the
                // publication stopped with publishingState "waiting-challenge" and no error
                log(
                    `_handleNotReceivingResponseToChallengeRequest: No response from the last provider (${currentPubsubProvider}), will wait for it until the failure threshold`
                );
            }
            await sleepUntilTimeoutOrAbort(this._setProviderFailureThresholdSeconds * 1000, runSignal);
            if (this._hasPublishEnded()) return;
            // Kept although stop() now ends the wait above through the run signal: a stopped
            // publication must not be treated as a failure and emit ERR_ALL_PUBSUB_PROVIDERS_THROW_ERRORS.
            // The enclosing `else` narrowed `this.state` to exclude "stopped", but stop() during the
            // awaited wait above can have set it since, so widen back to the field's declared type.
            if ((this.state as Publication["state"]) === "stopped") return;
            // A challenge (or the verification itself) can arrive during the wait above. That
            // exchange is live and the no-response watchdog has nothing left to decide: the
            // publication stays subscribed for its verification, exactly like a publication whose
            // challenge arrived before any retry (issue #340).
            if (this._didWeReceiveChallengeOrChallengeVerification()) {
                log(
                    `_handleNotReceivingResponseToChallengeRequest: Received a challenge or challenge verification while waiting for retried providers, will keep the exchange alive`
                );
                return;
            }
            if (this._isAllAttemptsExhausted(providers.length)) {
                // Read before the cleanup below, and say what actually happened. A request that
                // reached pubsub and was met with silence may still be accepted by a community
                // that is slow or busy (issue #362), so that is "no response", never "all
                // providers threw". Only when no request could be published at all is the
                // publication known not to have reached the community.
                const aRequestWasPublished = this._wasAnyChallengeRequestPublished();
                await this._endPublishWithFailure(() => {
                    const allAttemptsFailedError = aRequestWasPublished
                        ? new PKCError("ERR_PUBSUB_DID_NOT_RECEIVE_RESPONSE_AFTER_PUBLISHING_CHALLENGE_REQUEST", {
                              challengeExchanges: this._challengeExchangesFormattedForErrors(),
                              pubsubTopic: this._community?.pubsubTopic,
                              publishToDifferentProviderThresholdSeconds: this._publishToDifferentProviderThresholdSeconds,
                              setProviderFailureThresholdSeconds: this._setProviderFailureThresholdSeconds,
                              providerHeliaContexts: this._libp2pJsClientHeliaContexts()
                          })
                        : new PKCError("ERR_ALL_PUBSUB_PROVIDERS_THROW_ERRORS", {
                              challengeExchanges: this._challengeExchangesFormattedForErrors(),
                              pubsubTopic: this._community?.pubsubTopic,
                              providerHeliaContexts: this._libp2pJsClientHeliaContexts()
                          });
                    log.error(
                        "_handleNotReceivingResponseToChallengeRequest: All attempts to publish",
                        this.getType(),
                        "has failed",
                        allAttemptsFailedError
                    );
                    this._changePublicationStateEmitEventEmitStateChangeEvent({
                        newPublishingState: "failed",
                        event: { name: "error", args: [allAttemptsFailedError] }
                    });
                });
                return;
            }
        }
    }

    private _getPubsubProviders() {
        const providers =
            this.clients.libp2pJsClients && keys(this.clients.libp2pJsClients).length > 0
                ? keys(this.clients.libp2pJsClients)
                : keys(this.clients.pubsubKuboRpcClients);
        if (providers.length === 0) throw new PKCError("ERR_NO_PUBSUB_PROVIDERS_AVAILABLE_TO_PUBLISH_OVER_PUBSUB", { providers });
        if (providers.length === 1) providers.push(providers[0]); // Same provider should be retried twice if publishing fails

        return providers;
    }

    private async _publishWithLocalCommunity(community: LocalCommunity, challengeRequest: ChallengeRequestMessageType) {
        this._publishingToLocalCommunity = community;
        const log = this._log;
        log(
            "_publishWithLocalCommunity: Community is local, will not publish over pubsub, and instead will publish directly to the community by accessing pkc._startedCommunities"
        );

        const communityChallengeListener = this._guardDetachedHandler(
            "communityChallengeListener",
            async (challenge: DecryptedChallengeMessageType) => {
                if (this._hasPublishEnded()) return;
                if (challenge.challengeRequestId.toString() === challengeRequest.challengeRequestId.toString()) {
                    // need to remove encrypted fields from challenge otherwise _handleIncomingChallengePubsubMessage will throw
                    const encryptedFields = ["challenges"] as const;

                    log("_publishWithLocalCommunity: Received a challenge from the local community", challenge);
                    await this._handleIncomingChallengePubsubMessage(omit(challenge, encryptedFields));
                }
            }
        );

        community.on("challenge", communityChallengeListener);

        // The handling of the community's verdict, which records it only after its signature is checked. Set synchronously
        // on the emission, so a rejection that follows the verdict can wait for it
        let verificationHandling: Promise<void> | undefined;
        const communityChallengeVerificationListener = this._guardDetachedHandler(
            "communityChallengeVerificationListener",
            async (decryptedChallengeVerification: DecryptedChallengeVerificationMessageType) => {
                if (this._hasPublishEnded()) return;
                if (decryptedChallengeVerification.challengeRequestId.toString() === challengeRequest.challengeRequestId.toString()) {
                    log(
                        "_publishWithLocalCommunity: Received a challenge verification from the local community",
                        decryptedChallengeVerification
                    );
                    // need to remove publicatioon fields from challenge verification otherwise verifyChallengeVerification will throw
                    const publicationFieldsToRemove = ["comment", "commentUpdate", "queryResults"] as const;
                    verificationHandling = this._handleIncomingChallengeVerificationPubsubMessage(
                        omit(decryptedChallengeVerification, publicationFieldsToRemove)
                    );
                    await verificationHandling;
                }
            }
        );

        community.on("challengeverification", communityChallengeVerificationListener);

        this.emit("challengerequest", challengeRequest);
        community
            .handleChallengeRequest(challengeRequest, true)
            .then(() => {
                this._challengeExchanges[challengeRequest.challengeRequestId.toString()] = {
                    ...this._challengeExchanges[challengeRequest.challengeRequestId.toString()],
                    challengeRequestPublishTimestamp: timestamp()
                };
            })
            .catch(async (e) => {
                log.error("_publishWithLocalCommunity: Failed to handle challenge request with local community", e);
                const challengeRequestId = challengeRequest.challengeRequestId.toString();
                this._challengeExchanges[challengeRequestId].challengeRequestPublishError = e as Error | PKCError;
                // A request the community could not decrypt or parse gets a failed verdict right before this rejection. That
                // verdict ends the publish, so wait for its handling (a rejection of it still rejects the listener above)
                await verificationHandling?.catch(() => {});
                // Without a verdict, nothing else can end the publish: the listeners above are removed once this settles. It
                // used to stay "publishing" and registered until stop(), and the rejection was unhandled. After a verdict or
                // a stop() this writes nothing
                try {
                    await this._endPublishWithFailure(() =>
                        this._changePublicationStateEmitEventEmitStateChangeEvent({
                            newPublishingState: "failed",
                            event: { name: "error", args: [e as Error | PKCError] }
                        })
                    );
                } catch (endError) {
                    log.error("_publishWithLocalCommunity: Failed to end the exchange the local community rejected", endError);
                }
            })
            .finally(() => {
                community.removeListener("challenge", communityChallengeListener);
                community.removeListener("challengeverification", communityChallengeVerificationListener);
            });
    }

    async publish() {
        // One challenge exchange per instance, see _isPublishSpent
        if (this._isPublishSpent || this._isPublishCallRunning) {
            const exchanges = Object.values(this._challengeExchanges);
            throw new PKCError("ERR_PUBLICATION_PUBLISH_ALREADY_CALLED", {
                publicationType: this.getType(),
                state: this.state,
                publishingState: this.publishingState,
                receivedChallenge: exchanges.some((exchange) => exchange.challenge),
                receivedChallengeVerification: exchanges.some((exchange) => exchange.challengeVerification)
            });
        }
        this._validatePublicationFields();
        this._isPublishCallRunning = true;
        // An earlier stop() left the signal aborted, which would cancel this publish's community fetch before it
        // started.
        if (this._getCommunityFetchAbortSignal().aborted) this._resetCommunityFetchAbortSignal();
        this._beginPublishRun();
        // Track before the first await so pkc.destroy() can stop us no matter how far the exchange
        // has progressed. Untracked in _postSucessOrFailurePublishing once the exchange ends, or in
        // the catch below if publish never got that far.
        this._pkc._publishingPublications.add(this);
        try {
            return await this._publishAfterRegistering();
        } catch (e) {
            // Not every throw reaches the funnel: pre-flight failures (_initCommunity, signing, the
            // signature hook, the RPC publish call) reject before a challenge exchange exists, and
            // _initCommunity does its own stopped/failed emission and rethrows. Without this we stay
            // strongly referenced in _publishingPublications for the lifetime of the PKC, and
            // destroy() later stops a publication that never started. Unregistering directly rather
            // than through the funnel keeps the error path free of a redundant state emission and of
            // a pubsub unsubscribe for a topic that was never subscribed. Deleting twice is a no-op,
            // so the throw sites that do funnel are unaffected.
            this._unregisterFromPkcOncePublishWorkSettles();
            // pkc.destroy() can no longer reach an unregistered publication, so end the run's waits here
            this._publishRunAbortController?.abort();
            throw e;
        } finally {
            this._isPublishCallRunning = false;
        }
    }

    private async _publishAfterRegistering() {
        const log = this._log;
        this._setStateWithEmission("publishing");

        // Fetch community for BOTH RPC and non-RPC paths (needed for signing)
        await this._initCommunity();

        // Sign the publication with community fields if not yet signed
        if (this.raw.unsignedPublicationOptions && !this.raw.pubsubMessageToPublish) {
            await this._signPublicationWithCommunityFields();
        } else if (this._isSignedWithoutTheLoadedCommunityName()) {
            log(
                `publish: Re-signing the ${this.getType()} with the name of community ${this._community!.name}; it was created with only the community's key`
            );
            this.raw.unsignedPublicationOptions = this._signedWithKnownCommunityFields!.unsignedOptions;
            this._signedWithKnownCommunityFields = undefined;
            await this._signPublicationWithCommunityFields();
        }

        await this._validateSignatureHook();
        // Before _isPublishSpent, so an invalid wallet entry fails with nothing sent and the instance stays usable
        this._validateAuthorWalletProofs();
        this._validateAuthorNameIsNormalized();
        // Stopped during the steps above: stop() settled the states, so do not start an exchange behind it
        if (this._hasPublishEnded()) return;
        // Pre-flight is over. From here a request can leave this instance, so it cannot publish again
        this._isPublishSpent = true;

        if (this._pkc._pkcRpcClient) return this._publishWithRpc();

        const options = { acceptedChallengeTypes: [] };

        const startedCommunity = findStartedCommunity(this._pkc, { publicKey: this.communityPublicKey, name: this.communityName }) as
            | LocalCommunity
            | undefined;
        if (startedCommunity) {
            const challengeRequest = await this._generateChallengeRequestToPublish(
                LOCAL_COMMUNITY_PROVIDER,
                options.acceptedChallengeTypes
            );
            if (this._hasPublishEnded()) return;
            return this._publishWithLocalCommunity(startedCommunity, challengeRequest);
        }

        // Only the network path needs a challenge topic. Fail fast before touching pubsub so a client
        // can disable its reply UI instead of timing out against a topic nobody runs (issue #229).
        if (typeof this._community?.pubsubTopic !== "string") {
            const disabledError = await this._endPublishWithFailure(() => {
                const error = new PKCError("ERR_COMMUNITY_CHALLENGE_EXCHANGE_DISABLED", {
                    communityAddress: this._community?.address ?? this.communityAddress,
                    communityName: this._community?.name ?? this.communityName,
                    communityPublicKey: this._community?.publicKey ?? this.communityPublicKey,
                    publicationType: this.getType()
                });
                log.error("publish: Community has its challenge exchange disabled, will not publish", this.getType(), error);
                this._changePublicationStateEmitEventEmitStateChangeEvent({
                    newPublishingState: "failed",
                    event: { name: "error", args: [error] }
                });
                return error;
            });
            if (disabledError) throw disabledError;
            return; // stop() ended the publish first
        }

        // Discovered only once the network path is certain: neither the local shortcut above nor the
        // disabled-exchange fast-fail publishes over pubsub, so neither should demand a provider.
        const providers = this._getPubsubProviders();

        let currentPubsubProviderIndex = 0;
        while (!this._didWeReceiveChallengeOrChallengeVerification() && currentPubsubProviderIndex < providers.length) {
            const providerUrl = providers[currentPubsubProviderIndex];
            const challengeRequest = await this._generateChallengeRequestToPublish(providerUrl, options.acceptedChallengeTypes);
            if (this._hasPublishEnded()) return;

            this._updatePublishingStateWithEmission("publishing-challenge-request");
            this._updatePubsubState("subscribing-pubsub", providerUrl);
            try {
                // this will throw if we succeed in subscribing first attempt, but then fail to publish

                await this._clientsManager.pubsubSubscribeOnProvider(
                    this._communityChallengePubsubExchangeTopic(),
                    this._handleChallengeExchange,
                    providerUrl
                );
                if (await this._abandonProviderIfStoppedWhileSubscribing(providerUrl)) return;
                this._updatePubsubState("publishing-challenge-request", providerUrl);
                await this._clientsManager.pubsubPublishOnProvider(
                    this._communityChallengePubsubExchangeTopic(),
                    challengeRequest,
                    providerUrl
                );
                this._challengeExchanges[challengeRequest.challengeRequestId.toString()].challengeRequestPublishTimestamp = timestamp();
            } catch (e) {
                if (this._hasPublishEnded()) return; // stopped meanwhile: a clean exit, not a failure
                this._updatePubsubState("stopped", providerUrl);
                log.error("publish: Failed to publish challenge request using provider ", providerUrl, e);
                currentPubsubProviderIndex += 1;
                this._challengeExchanges[challengeRequest.challengeRequestId.toString()].challengeRequestPublishError = e as
                    | Error
                    | PKCError;
                if (this._isAllAttemptsExhausted(providers.length)) {
                    const failure = await this._endPublishWithFailure(() => {
                        const allAttemptsFailedError = new PKCError("ERR_ALL_PUBSUB_PROVIDERS_THROW_ERRORS", {
                            challengeExchanges: this._challengeExchangesFormattedForErrors(),
                            pubsubTopic: this._community?.pubsubTopic,
                            providerHeliaContexts: this._libp2pJsClientHeliaContexts()
                        });
                        log.error("publish: All attempts to publish", this.getType(), "has failed", allAttemptsFailedError);
                        this._changePublicationStateEmitEventEmitStateChangeEvent({
                            newPublishingState: "failed",
                            event: { name: "error", args: [allAttemptsFailedError] }
                        });
                        return allAttemptsFailedError;
                    });
                    if (failure) throw failure;
                    return; // stop() ended the publish first
                } else continue;
            }
            // stop() landed while the request was being published and already settled the states and unsubscribed, or
            // the community's verdict did: waiting for a challenge, or starting the no-response watchdog, would undo that
            if (this._hasPublishEnded()) return;
            const decryptedRequest = this._challengeExchanges[challengeRequest.challengeRequestId.toString()].challengeRequest;
            this._updatePubsubState("waiting-challenge", providerUrl);

            this._updatePublishingStateWithEmission("waiting-challenge");

            log(`publish: Published a challenge request of publication`, this.getType(), "with provider", providerUrl);
            this.emit("challengerequest", decryptedRequest);
            break;
        }
        // to handle cases where request is published but we didn't receive response within certain timeframe (20s for now)
        // Maybe the community didn't receive the request, or the provider did not relay the challenge from community for some reason
        this._handleNotReceivingResponseToChallengeRequest({
            providers,
            currentPubsubProviderIndex,
            acceptedChallengeTypes: options.acceptedChallengeTypes
        }).catch((err) => {
            log.error("publish: Failed to handle not receiving response to challenge request", err);
            void this._endPublicationAfterDetachedFailure("_handleNotReceivingResponseToChallengeRequest", err);
        });
    }
}

export default Publication;
