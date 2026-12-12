import type { PKC } from "../pkc/pkc.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import assert from "assert";
import {
    calculateIpfsCidV0,
    extractNetworkErrorDetails,
    hasTransientNetworkErrorCode,
    hideClassPrivateProps,
    isAbortError,
    isIpns,
    isIpfsPath,
    isIpnsPath,
    isNoFreeLocalPortError,
    isStringDomain,
    raceAgainstAbort,
    throwIfAbortSignalAborted
} from "../util.js";
import { sha256 } from "js-sha256";
import { getPKCAddressFromPublicKey } from "../signer/util.js";
import { nativeFunctions } from "../runtime/node/util.js";
import pLimit from "p-limit";
import pRetry, { AbortError as PRetryAbortError } from "p-retry";
import {
    FailedToFetchCommentIpfsFromGatewaysError,
    FailedToFetchCommentUpdateFromGatewaysError,
    FailedToFetchGenericIpfsFromGatewaysError,
    FailedToFetchPageIpfsFromGatewaysError,
    FailedToFetchCommunityFromGatewaysError,
    PKCError
} from "../pkc-error.js";
import { guardDetached } from "../detached-guard.js";
import type { PubsubMessage } from "../pubsub-messages/types.js";
import type { PubsubSubscriptionHandler, ResultOfFetchingCommunity } from "../types.js";
import * as cborg from "cborg";
import { concat as uint8ArrayConcat } from "uint8arrays/concat";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";
import all from "it-all";
import { keys } from "remeda";
import { calculateIpfsCid as calculateIpfsHash } from "../ipfs-cid.js";
import { CidPathSchema } from "../schema/schema.js";
import { isKeyAddress } from "../key-address.js";
import { CID } from "multiformats/cid"; // re-sourced from kubo-rpc-client (identical class) to keep kubo off the eager import path
import { convertBase58IpnsNameToBase36Cid } from "../signer/util.js";
import pTimeout from "p-timeout";
import { InflightResourceTypes } from "../util/inflight-fetch-manager.js";
import { NameResolutionCache } from "./name-resolution-cache.js";
import { invalidateSharedPubsubTopicList, noteSubscribedPubsubTopic, noteUnsubscribedPubsubTopic } from "./shared-pubsub-topic-list.js";
import type { NameResolveCacheOptions } from "../schema.js";
import { isNameNormalizedForResolver } from "../name-normalization.js";

export type LoadType = "community" | "comment-update" | "comment" | "page-ipfs" | "generic-ipfs";

type GenericGatewayFetch = {
    [gatewayUrl: string]: {
        abortController: AbortController;
        promise: Promise<any>;
        response?: string;
        error?: Error;
        timeoutId: any;
        timedOut?: boolean; // set by this gateway's own timeout, never by an abort of ours
    };
};

export type ResolveType = "community" | "author";

export type PreResolveNameResolverOptions = {
    address: string;
    resolveType: ResolveType;
    resolverKey: string;
};

export type PostResolveNameResolverSuccessOptions = PreResolveNameResolverOptions & {
    resolvedValue: string | undefined;
};

export type PostResolveNameResolverFailureOptions = PreResolveNameResolverOptions & {
    error: Error;
};

export type OptionsToLoadFromGateway = {
    recordIpfsType: "ipfs" | "ipns";
    maxFileSizeBytes: number;
    requestHeaders?: Record<string, string>;
    root: string;
    path?: string;
    recordPKCType: LoadType;
    abortController: AbortController;
    // Whether the abort of `abortController` was this gateway's own timeout. Any other abort is ours (another
    // gateway answered first, the caller stopped) and says nothing about the gateway
    gatewayTimedOut: () => boolean;
    timeoutMs: number;
    abortRequestErrorBeforeLoadingBodyFunc?: (res: Response) => Promise<PKCError | undefined>; // this is called before consuming the body of the gateway response. Can be used to abort and stop the consumption. Should provide an abort error
    validateGatewayResponseFunc: (resObj: { resText: string | undefined; res: Response }) => Promise<void>; // can throw here to trigger a failure in response
    log: Logger;
};

const createUrlFromPathResolution = (gateway: string, opts: OptionsToLoadFromGateway): string => {
    const root = opts.recordIpfsType === "ipfs" ? CID.parse(opts.root).toV1().toString() : convertBase58IpnsNameToBase36Cid(opts.root);
    return `${gateway}/${opts.recordIpfsType}/${root}${opts.path ? "/" + opts.path : ""}`;
};

const createUrlFromSubdomainResolution = (gateway: string, opts: OptionsToLoadFromGateway): string => {
    const gatewayUrl = new URL(gateway);
    const root =
        opts.recordIpfsType === "ipfs"
            ? CID.parse(opts.root).toV1().toString()
            : opts.recordIpfsType === "ipns"
              ? convertBase58IpnsNameToBase36Cid(opts.root)
              : opts.root;

    return `${gatewayUrl.protocol}//${root}.${opts.recordIpfsType}.${gatewayUrl.host}${opts.path ? "/" + opts.path : ""}`;
};

const GATEWAYS_THAT_SUPPORT_SUBDOMAIN_RESOLUTION: Record<string, boolean> = {}; // gateway url -> whether it supports subdomain resolution

// How many author names resolveAuthorNamesInBackground keeps in flight at once. Set high on purpose,
// for two opposing pressures:
//
// Too low fragments a batching resolver. bso-resolver hands every concurrent resolve to one viem
// client configured with batch.multicall, coalescing them into a single Multicall3.aggregate3
// eth_call within a 200ms window, and it only gets that coalescing if the resolves are actually
// concurrent. A limit of 5 would turn one round trip into ceil(n / 5) of them.
//
// Unbounded is wrong too. A crosspost chain is capped at MAX_CROSSPOST_DEPTH (#250), but the page
// producers are not: a preloaded page is bounded by FIRST_PAGE_MAX_FILE_SIZE_BYTES (1mb of json,
// so hundreds of comments) and CommunityClientsManager._resolvePageAuthorNamesInBackground sweeps
// every preloaded posts page across every sort type in one call. On a cold cache that is a burst of
// hundreds, which is fine for a batching resolver and not fine for a resolver configured with
// batch: false, or for any user-supplied nameResolvers entry that issues one request per name.
//
// 100 sits above the realistic batch window, so coalescing survives, and caps the burst for the
// resolvers that do not batch.
const MAX_CONCURRENT_AUTHOR_NAME_RESOLUTIONS = 100;

// Whether a path resolve failed because a directory on the way was read and has no entry of that name. Kubo's RPC
// reports it as an HTTP 500 whose message is `no link named "<name>" under <cid>`, with no code of its own, and helia's
// unixfs throws DoesNotExistError. A directory that could not be loaded fails differently (a timeout, no providers)
function isIpfsPathNotInFolderError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return error.name === "DoesNotExistError" || (error.name === "HTTPError" && /^no link named /.test(error.message));
}

// What one background author name resolve came to: a verdict was cached, it learned nothing because every
// resolver failed (nameResolveFailedCache paces the retry), or its caller stopped before it learned anything
type AuthorNameResolveOutcome = "verdict" | "failed" | "aborted";

// A background author name resolve that is still outstanding, shared by every caller that asks for the same
// name and signer meanwhile (PKC._authorNameResolvesInFlight, issue #353)
export type AuthorNameResolveInFlight = {
    // Stop signals of the callers waiting for it, its owner's included. A Comment or community asks on every
    // one of its updates, so it asks again while it waits; that ask is skipped rather than told twice.
    callers: Set<AbortSignal>;
    // The callers that joined it, each told the outcome once. A joiner that is stopped removes itself.
    joiners: Set<(outcome: AuthorNameResolveOutcome) => void>;
};

// Waits for a resolve another caller started. A resolve is bounded only by its owner's signal, so the wait
// ends as soon as the joiner is stopped and leaves nothing on the resolve: a stopped Comment or community must
// not stay referenced through its onResolved until someone else's resolve settles.
const waitForAuthorNameResolveInFlight = ({
    inFlightResolve,
    abortSignal
}: {
    inFlightResolve: AuthorNameResolveInFlight;
    abortSignal?: AbortSignal;
}): Promise<AuthorNameResolveOutcome> =>
    new Promise((resolve) => {
        if (abortSignal?.aborted) return resolve("aborted");
        const onAbort = () => finish("aborted");
        const finish = (outcome: AuthorNameResolveOutcome) => {
            inFlightResolve.joiners.delete(finish);
            if (abortSignal) {
                inFlightResolve.callers.delete(abortSignal);
                abortSignal.removeEventListener("abort", onAbort);
            }
            resolve(outcome);
        };
        inFlightResolve.joiners.add(finish);
        if (abortSignal) {
            inFlightResolve.callers.add(abortSignal);
            abortSignal.addEventListener("abort", onAbort, { once: true });
        }
    });

export class BaseClientsManager {
    // Class that has all function but without clients field for maximum interopability

    _pkc: PKC;
    // The owner's child logger, copied once here (issue #493): tags resolve live, so a later setTags on the owner
    // (a community learning its publicKey, a publication its cid) reaches every line this manager logs.
    _log: Logger;
    pubsubProviderSubscriptions: Record<string, string[]> = {}; // To keep track of subscriptions of each kubo pubsub provider/helia
    // One child per resolver key (not per resolve call); each resolve() gets a child of it tagged with the name
    // being resolved (issues #493, #625)
    private _nameResolverLogs = new Map<string, Logger>();

    constructor(pkc: PKC, log: Logger) {
        this._pkc = pkc;
        this._log = log;
        for (const provider of keys(pkc.clients.pubsubKuboRpcClients)) this.pubsubProviderSubscriptions[provider] = [];
        for (const provider of keys(pkc.clients.libp2pJsClients)) this.pubsubProviderSubscriptions[provider] = [];

        hideClassPrivateProps(this);
    }

    _nameResolverLog(resolverKey: string): Logger {
        let log = this._nameResolverLogs.get(resolverKey);
        if (!log) {
            log = this._log.child({ namespace: `name-resolver:${resolverKey}` });
            this._nameResolverLogs.set(resolverKey, log);
        }
        return log;
    }

    toJSON() {
        return undefined;
    }

    getDefaultPubsubKuboRpcClientOrHelia() {
        const defaultPubsubProviderUrl = keys(this._pkc.clients.pubsubKuboRpcClients)[0];
        if (defaultPubsubProviderUrl) return this._pkc.clients.pubsubKuboRpcClients[defaultPubsubProviderUrl];
        const defaultLibp2pJsClient = keys(this._pkc.clients.libp2pJsClients)[0];
        if (defaultLibp2pJsClient) return this._pkc.clients.libp2pJsClients[defaultLibp2pJsClient];
        throw new PKCError("ERR_NO_DEFAULT_PUBSUB_PROVIDER", {
            pubsubKuboRpcClients: this._pkc.clients.pubsubKuboRpcClients,
            libp2pJsClients: this._pkc.clients.libp2pJsClients
        });
    }

    getDefaultKuboRpcClientOrHelia(): PKC["clients"]["kuboRpcClients"][string] | PKC["clients"]["libp2pJsClients"][string] {
        const defaultKuboRpcClient = keys(this._pkc.clients.kuboRpcClients)[0];
        if (defaultKuboRpcClient) return this._pkc.clients.kuboRpcClients[defaultKuboRpcClient];
        const defaultLibp2pJsClient = keys(this._pkc.clients.libp2pJsClients)[0];
        if (defaultLibp2pJsClient) return this._pkc.clients.libp2pJsClients[defaultLibp2pJsClient];
        throw new PKCError("ERR_NO_DEFAULT_IPFS_PROVIDER", {
            kuboRpcClients: this._pkc.clients.kuboRpcClients,
            libp2pJsClients: this._pkc.clients.libp2pJsClients
        });
    }

    getDefaultKuboRpcClient() {
        const defaultKuboRpcClient = keys(this._pkc.clients.kuboRpcClients)[0];
        if (defaultKuboRpcClient) return this._pkc.clients.kuboRpcClients[defaultKuboRpcClient];
        throw new PKCError("ERR_NO_DEFAULT_KUBO_RPC_IPFS_PROVIDER", {
            kuboRpcClients: this._pkc.clients.kuboRpcClients,
            libp2pJsClients: this._pkc.clients.libp2pJsClients
        });
    }

    getDefaultKuboPubsubClient() {
        const defaultKuboPubsubClient = this.getDefaultKuboPubsubClientIfAny();
        if (defaultKuboPubsubClient) return defaultKuboPubsubClient;
        throw new PKCError("ERR_NO_DEFAULT_KUBO_RPC_PUBSUB_PROVIDER", {
            pubsubKuboRpcClients: this._pkc.clients.pubsubKuboRpcClients
        });
    }

    // A node that only runs read-only communities (settings.disablePubsubChallengeExchange, issue #229)
    // may be configured with no pubsub provider at all. Use this wherever the client is only needed to
    // label a diagnostic state, so its absence is not turned into a failure.
    getDefaultKuboPubsubClientIfAny() {
        const defaultKuboPubsubClient = keys(this._pkc.clients.pubsubKuboRpcClients)[0];
        return defaultKuboPubsubClient ? this._pkc.clients.pubsubKuboRpcClients[defaultKuboPubsubClient] : undefined;
    }

    getIpfsClientWithKuboRpcClientFunctions() {
        const defaultKuboRpcClient = keys(this._pkc.clients.kuboRpcClients)[0];
        if (defaultKuboRpcClient) return this._pkc.clients.kuboRpcClients[defaultKuboRpcClient]._client;
        const defaultLibp2pJsClient = keys(this._pkc.clients.libp2pJsClients)[0];
        if (defaultLibp2pJsClient) return this._pkc.clients.libp2pJsClients[defaultLibp2pJsClient].heliaWithKuboRpcClientFunctions;
        throw new PKCError("ERR_NO_DEFAULT_IPFS_PROVIDER", {
            kuboRpcClients: this._pkc.clients.kuboRpcClients,
            libp2pJsClients: this._pkc.clients.libp2pJsClients
        });
    }

    // Pubsub methods

    async pubsubSubscribeOnProvider(pubsubTopic: string, handler: PubsubSubscriptionHandler, kuboPubsubRpcUrlOrLibp2pJsKey: string) {
        const log = this._log;

        const pubsubClient =
            this._pkc.clients.libp2pJsClients[kuboPubsubRpcUrlOrLibp2pJsKey]?.heliaWithKuboRpcClientFunctions ||
            this._pkc.clients.pubsubKuboRpcClients[kuboPubsubRpcUrlOrLibp2pJsKey]._client;
        if (!pubsubClient) throw new PKCError("ERR_INVALID_PUBSUB_PROVIDER", { pubsubProviderUrl: kuboPubsubRpcUrlOrLibp2pJsKey });

        const timeBefore = Date.now();

        // The pubsub client calls this from a stream callback and does not await or catch it, so a throw or a rejection
        // here (the provider is gone, so subscribing again fails) is an unhandled rejection that ends the process. The
        // guard reports it as an "error" of the pkc instead: delivered to a listener, and, as documented, thrown when
        // nothing listens.
        const handlePubsubError = guardDetached({
            entryPoint: `pubsub onError (${kuboPubsubRpcUrlOrLibp2pJsKey})`,
            log,
            onFailure: (cause) =>
                this._pkc.emit(
                    "error",
                    new PKCError("ERR_FAILED_TO_RESUBSCRIBE_TO_PUBSUB_TOPIC_AFTER_ERROR", {
                        pubsubTopic,
                        pubsubProviderUrl: kuboPubsubRpcUrlOrLibp2pJsKey,
                        cause
                    })
                ),
            // `fatal` is false when one message failed to parse: the subscription still works, so it is kept, or anyone on
            // the topic could make it be torn down and subscribed again with a message of their choice (issue #679)
            handler: async (err: Error, fatal?: boolean) => {
                if (fatal === false) {
                    log.error(
                        "pubsubSubscribeOnProvider: a pubsub message failed to parse, keeping the subscription, topic",
                        pubsubTopic,
                        "provider url",
                        kuboPubsubRpcUrlOrLibp2pJsKey,
                        "error",
                        err
                    );
                    return;
                }
                // destroy() closes the clients, which ends their subscriptions as lost: no provider failed
                if (this._pkc.destroyed) return;
                error = err;
                log.error(
                    "pubsubSubscribeOnProvider: pubsub callback error, topic",
                    pubsubTopic,
                    "provider url",
                    kuboPubsubRpcUrlOrLibp2pJsKey,
                    "error",
                    err,
                    "Will unsubscribe and re-attempt to subscribe"
                );

                await this._pkc._stats.recordGatewayFailure(kuboPubsubRpcUrlOrLibp2pJsKey, "pubsub-subscribe");
                try {
                    await this.pubsubUnsubscribeOnProvider(pubsubTopic, kuboPubsubRpcUrlOrLibp2pJsKey, handler);
                } catch (e) {
                    log.error(
                        "pubsubSubscribeOnProvider: Failed to unsubscribe after onError, topic",
                        pubsubTopic,
                        "provider url",
                        kuboPubsubRpcUrlOrLibp2pJsKey,
                        e
                    );
                }
                // destroy() may have started, and closed the client, while this waited
                if (this._pkc.destroyed) return;
                await this.pubsubSubscribeOnProvider(pubsubTopic, handler, kuboPubsubRpcUrlOrLibp2pJsKey);
            }
        });

        let error: Error | undefined;
        try {
            await pRetry(
                async () => {
                    try {
                        await pubsubClient.pubsub.subscribe(pubsubTopic, handler, { onError: handlePubsubError });
                    } catch (e) {
                        invalidateSharedPubsubTopicList(pubsubClient);
                        // Only a transient socket-level failure is retried, e.g. kubo's API refusing connections
                        // while saturated (#422). Anything else, including "Already subscribed", stops immediately.
                        const networkErrorDetails = extractNetworkErrorDetails(e);
                        const isTransient = networkErrorDetails !== undefined && hasTransientNetworkErrorCode(networkErrorDetails);
                        if (!isTransient) throw e instanceof Error ? new PRetryAbortError(e) : e;
                        throw e;
                    }
                },
                {
                    // 2 retries + initial attempt = up to 3 attempts. Backoff 250ms, 500ms between retries.
                    retries: 2,
                    factor: 2,
                    minTimeout: 250,
                    maxTimeout: 1000,
                    onFailedAttempt: ({ error: attemptError, attemptNumber, retriesLeft }) => {
                        if (retriesLeft > 0)
                            log.trace(
                                `pubsubSubscribeOnProvider: Transient failure subscribing to pubsub topic (${pubsubTopic}) on (${kuboPubsubRpcUrlOrLibp2pJsKey}), attempt ${attemptNumber}/${attemptNumber + retriesLeft}`,
                                attemptError?.message
                            );
                    }
                }
            );
            if (error) {
                invalidateSharedPubsubTopicList(pubsubClient);
                throw error;
            }
            // the node now has this topic: the shared list learns it here, without a new pubsub.ls() (issue #607)
            noteSubscribedPubsubTopic({ client: pubsubClient, topic: pubsubTopic });
            await this._pkc._stats.recordGatewaySuccess(kuboPubsubRpcUrlOrLibp2pJsKey, "pubsub-subscribe", Date.now() - timeBefore);
            this.pubsubProviderSubscriptions[kuboPubsubRpcUrlOrLibp2pJsKey].push(pubsubTopic);
        } catch (e) {
            //@ts-expect-error
            e.details = { ...e.details, pubsubProviderUrl: kuboPubsubRpcUrlOrLibp2pJsKey, pubsubTopic };
            if ((e as Error).message?.startsWith("Already subscribed to")) {
                this.pubsubProviderSubscriptions[kuboPubsubRpcUrlOrLibp2pJsKey].push(pubsubTopic);
                return;
            }
            await this._pkc._stats.recordGatewayFailure(kuboPubsubRpcUrlOrLibp2pJsKey, "pubsub-subscribe");
            log.error(
                `pubsubSubscribeOnProvider: Failed to subscribe to pubsub topic (${pubsubTopic}) to (${kuboPubsubRpcUrlOrLibp2pJsKey}) due to error`,
                e
            );
            throw e;
        }
    }

    async pubsubSubscribe(pubsubTopic: string, handler: PubsubSubscriptionHandler) {
        const providersSorted = await this._pkc._stats.sortGatewaysAccordingToScore("pubsub-subscribe");
        const providerToError: Record<string, PKCError> = {};

        for (let i = 0; i < providersSorted.length; i++) {
            const pubsubProviderUrl = providersSorted[i];
            try {
                return await this.pubsubSubscribeOnProvider(pubsubTopic, handler, pubsubProviderUrl);
            } catch (e: unknown) {
                providerToError[pubsubProviderUrl] = <PKCError>e;
            }
        }

        // a node out of local ports gets an error that says so, not a generic one with the cause nested in each provider's
        // error (issue #670). Only when every provider failed that way: otherwise the ports are not the whole story.
        const providerErrors = Object.values(providerToError);
        const noFreeLocalPort = providerErrors.length > 0 && providerErrors.every((providerError) => isNoFreeLocalPortError(providerError));
        const combinedError = new PKCError(noFreeLocalPort ? "ERR_PUBSUB_SUBSCRIBE_NO_FREE_LOCAL_PORT" : "ERR_PUBSUB_FAILED_TO_SUBSCRIBE", {
            pubsubTopic,
            providerToError
        });

        this.emitError(combinedError);
        throw combinedError;
    }

    async pubsubUnsubscribeOnProvider(pubsubTopic: string, kuboPubsubRpcUrlOrLibp2pJsKey: string, handler?: PubsubSubscriptionHandler) {
        const pubsubClient =
            this._pkc.clients.libp2pJsClients[kuboPubsubRpcUrlOrLibp2pJsKey]?.heliaWithKuboRpcClientFunctions ||
            this._pkc.clients.pubsubKuboRpcClients[kuboPubsubRpcUrlOrLibp2pJsKey]._client;
        if (!pubsubClient) throw new PKCError("ERR_INVALID_PUBSUB_PROVIDER", { pubsubProviderUrl: kuboPubsubRpcUrlOrLibp2pJsKey });

        try {
            try {
                await pubsubClient.pubsub.unsubscribe(pubsubTopic, handler);
            } catch (e) {
                // what the failed call left on the node is not known: nobody may act on a list read before it
                invalidateSharedPubsubTopicList(pubsubClient);
                throw e;
            }
            // drops the shared list only when it has this topic (issue #607)
            noteUnsubscribedPubsubTopic({ client: pubsubClient, topic: pubsubTopic });
            this.pubsubProviderSubscriptions[kuboPubsubRpcUrlOrLibp2pJsKey] = this.pubsubProviderSubscriptions[
                kuboPubsubRpcUrlOrLibp2pJsKey
            ].filter((subPubsubTopic) => subPubsubTopic !== pubsubTopic);
        } catch (e) {
            //@ts-expect-error
            e.details = { ...e.details, pubsubProviderUrl: kuboPubsubRpcUrlOrLibp2pJsKey, pubsubTopic };
            throw e;
        }
    }

    async pubsubUnsubscribe(pubsubTopic: string, handler?: PubsubSubscriptionHandler) {
        // libp2p-js providers too, but only those this manager subscribed the topic on: their shim
        // throws once helia is stopping, where the kubo path tolerates an unknown topic. Unsubscribing
        // kubo providers only left every libp2p-js publication's challenge handler on the community's
        // topic for the life of the PKC, retaining the publication (#496 leak suite).
        const libp2pJsProvidersWithTopic = keys(this._pkc.clients.libp2pJsClients).filter((key) =>
            this.pubsubProviderSubscriptions[key]?.includes(pubsubTopic)
        );
        for (const pubsubProviderUrl of [...keys(this._pkc.clients.pubsubKuboRpcClients), ...libp2pJsProvidersWithTopic]) {
            try {
                await this.pubsubUnsubscribeOnProvider(pubsubTopic, pubsubProviderUrl, handler);
            } catch (e) {
                await this._pkc._stats.recordGatewayFailure(pubsubProviderUrl, "pubsub-unsubscribe");
                //@ts-expect-error
                e.details = { ...e.details, pubsubProviderUrl, pubsubTopic };
                this.emitError(<PKCError>e);
            }
        }
    }

    async pubsubPublishOnProvider(pubsubTopic: string, data: PubsubMessage, kuboPubsubRpcUrlOrLibp2pJsKey: string) {
        const pubsubClient =
            this._pkc.clients.libp2pJsClients[kuboPubsubRpcUrlOrLibp2pJsKey]?.heliaWithKuboRpcClientFunctions ||
            this._pkc.clients.pubsubKuboRpcClients[kuboPubsubRpcUrlOrLibp2pJsKey]._client;
        if (!pubsubClient) throw new PKCError("ERR_INVALID_PUBSUB_PROVIDER", { pubsubProviderUrl: kuboPubsubRpcUrlOrLibp2pJsKey });

        const dataBinary = cborg.encode(data);
        const timeBefore = Date.now();
        try {
            await pubsubClient.pubsub.publish(pubsubTopic, dataBinary);
            this._pkc._stats.recordGatewaySuccess(kuboPubsubRpcUrlOrLibp2pJsKey, "pubsub-publish", Date.now() - timeBefore); // Awaiting this statement will bug out tests
        } catch (error) {
            //@ts-expect-error
            error.details = { ...error.details, pubsubProviderUrl: kuboPubsubRpcUrlOrLibp2pJsKey, pubsubTopic };
            await this._pkc._stats.recordGatewayFailure(kuboPubsubRpcUrlOrLibp2pJsKey, "pubsub-publish");
            throw error;
        }
    }

    async pubsubPublish(pubsubTopic: string, data: PubsubMessage): Promise<void> {
        const log = this._log;
        const providersSorted = await this._pkc._stats.sortGatewaysAccordingToScore("pubsub-publish");
        if (providersSorted.length === 0)
            throw new PKCError("ERR_NO_PUBSUB_PROVIDERS_AVAILABLE_TO_PUBLISH_OVER_PUBSUB", { pubsubTopic, data });
        const providerToError: Record<string, PKCError> = {};

        for (let i = 0; i < providersSorted.length; i++) {
            const pubsubProviderUrl = providersSorted[i];
            try {
                return await this.pubsubPublishOnProvider(pubsubTopic, data, pubsubProviderUrl);
            } catch (e) {
                log.error(`pubsubPublish: Failed to publish to pubsub topic (${pubsubTopic}) to (${pubsubProviderUrl})`);
                providerToError[pubsubProviderUrl] = <PKCError>e;
            }
        }

        const combinedError = new PKCError("ERR_PUBSUB_FAILED_TO_PUBLISH", { pubsubTopic, data, providerToError });

        this.emitError(combinedError);
        throw combinedError;
    }

    // Gateway methods

    async _fetchWithLimit(
        url: string,
        options: { cache: string; signal: AbortSignal } & Pick<
            OptionsToLoadFromGateway,
            "abortRequestErrorBeforeLoadingBodyFunc" | "maxFileSizeBytes" | "requestHeaders"
        >
    ): Promise<{ resText: string | undefined; res: Response; abortError?: PKCError }> {
        // Node-fetch will take care of size limits through options.size, while browsers will process stream manually

        const handleError = (e: Error | PKCError) => {
            const nodeError = <NodeJS.ErrnoException & { address?: string; port?: number; cause?: unknown }>(<unknown>e);
            if (e instanceof PKCError) throw e;
            else if (e instanceof Error && e.message.includes("over limit"))
                throw new PKCError("ERR_OVER_DOWNLOAD_LIMIT", { url, options });
            else if (options.signal?.aborted) throw new PKCError("ERR_GATEWAY_TIMED_OUT_OR_ABORTED", { url, options });
            else {
                const errorCode =
                    url.includes("/ipfs/") || url.includes(".ipfs.")
                        ? "ERR_FAILED_TO_FETCH_IPFS_VIA_GATEWAY"
                        : url.includes("/ipns/") || url.includes(".ipns.")
                          ? "ERR_FAILED_TO_FETCH_IPNS_VIA_GATEWAY"
                          : "ERR_FAILED_TO_FETCH_GENERIC";
                throw new PKCError(errorCode, {
                    url,
                    status: res?.status,
                    statusText: res?.statusText,
                    // A 304 carries the matched entity-tag and the cache countdown; the community
                    // update loop uses both for conditional-request memory and poll pacing (#328)
                    responseEtag: res?.headers?.get("etag"),
                    responseCacheControl: res?.headers?.get("cache-control"),
                    fetchError: String(e),
                    fetchErrorCode: nodeError?.code,
                    fetchErrorErrno: nodeError?.errno,
                    fetchErrorSyscall: nodeError?.syscall,
                    fetchErrorAddress: nodeError?.address,
                    fetchErrorPort: nodeError?.port,
                    fetchErrorCause: nodeError?.cause,
                    options
                });
            }

            // If error is not related to size limit, then throw it again
        };

        let res: Response;
        // should have a callback after calling fetch, but before streaming the body
        try {
            res = await nativeFunctions.fetch(url, {
                //@ts-expect-error, cache option is for browsers
                cache: options.cache,
                signal: options.signal,
                size: options.maxFileSizeBytes,
                headers: options.requestHeaders
            });

            if (res.status !== 200)
                throw Error(`Failed to fetch due to status code: ${res.status} + ", res.statusText" + (${res.statusText})`);
            if (options.abortRequestErrorBeforeLoadingBodyFunc) {
                const abortError = await options.abortRequestErrorBeforeLoadingBodyFunc(res);
                if (abortError) {
                    return { res, resText: undefined, abortError: abortError };
                }
            }
            const sizeHeader = <string | null>res.headers.get("Content-Length");
            if (sizeHeader && Number(sizeHeader) > options.maxFileSizeBytes)
                throw new PKCError("ERR_OVER_DOWNLOAD_LIMIT", { url, options, res, sizeHeader });

            // A body without getReader comes from a fetch polyfill that enforces options.size itself (node-fetch)
            if (res?.body?.getReader === undefined) return { resText: await res.text(), res };
        } catch (e) {
            handleError(<Error>e);
        }

        //@ts-expect-error
        if (res?.body?.getReader !== undefined) {
            let totalBytesRead = 0;

            try {
                const reader = res.body.getReader();
                const decoder = new TextDecoder("utf-8");

                let resText: string = "";

                while (true) {
                    const { done, value } = await reader.read();
                    // Chunk boundaries fall anywhere, including inside a multi-byte UTF-8 character.
                    // `stream: true` carries the partial character over to the next read instead of
                    // emitting U+FFFD, which would make the text hash to a different CID than the bytes.
                    //@ts-ignore
                    if (value) resText += decoder.decode(value, { stream: true });
                    if (done || !value) break;
                    if (value.length + totalBytesRead > options.maxFileSizeBytes)
                        throw new PKCError("ERR_OVER_DOWNLOAD_LIMIT", { url, options });
                    totalBytesRead += value.length;
                }
                resText += decoder.decode(); // flush a trailing incomplete sequence, if any
                return { resText, res };
            } catch (e) {
                handleError(<Error>e);
            }
        }

        throw Error("should not reach this block in _fetchWithLimit");
    }

    preFetchGateway(gatewayUrl: string, loadOpts: OptionsToLoadFromGateway) {}

    postFetchGatewaySuccess(gatewayUrl: string, loadOpts: OptionsToLoadFromGateway) {}

    postFetchGatewayFailure(gatewayUrl: string, loadOpts: OptionsToLoadFromGateway, error: PKCError) {}

    postFetchGatewayAborted(gatewayUrl: string, loadOpts: OptionsToLoadFromGateway) {}

    async _fetchFromGatewayAndVerifyIfBodyCorrespondsToProvidedCid(
        url: string,
        loadOpts: Omit<OptionsToLoadFromGateway, "validateGatewayResponses">
    ) {
        loadOpts.log.trace(`Fetching url (${url})`);

        const resObj = await this._fetchWithLimit(url, {
            cache: loadOpts.recordIpfsType === "ipfs" ? "force-cache" : "no-store",
            signal: loadOpts.abortController.signal,
            ...loadOpts
        });
        const shouldVerifyBodyAgainstCid = loadOpts.recordIpfsType === "ipfs" && !loadOpts.path;
        if (shouldVerifyBodyAgainstCid && !resObj.resText) throw Error("Can't verify body against cid when there's no body");
        if (shouldVerifyBodyAgainstCid && resObj.resText)
            await this._verifyGatewayResponseMatchesCid(resObj.resText, loadOpts.root, loadOpts);
        return resObj;
    }

    private _handleIfGatewayRedirectsToSubdomainResolution(
        gateway: string,
        loadOpts: OptionsToLoadFromGateway,
        res: Response | undefined,
        log: Logger
    ) {
        if (GATEWAYS_THAT_SUPPORT_SUBDOMAIN_RESOLUTION[gateway]) return; // already handled, no need to do anything
        if (!res?.redirected) return; // if it doesn't redirect to subdomain gateway then the gateway doesn't support subdomain resolution
        const resUrl = new URL(res.url);
        if (resUrl.hostname.includes(`.${loadOpts.recordIpfsType}.`)) {
            log(`pubsubPublish: Gateway`, gateway, "supports subdomain resolution. Switching url formulation to subdomain resolution");
            GATEWAYS_THAT_SUPPORT_SUBDOMAIN_RESOLUTION[gateway] = true;
        }
    }

    protected async _fetchWithGateway(
        gateway: string,
        loadOpts: OptionsToLoadFromGateway
    ): Promise<{ res: Response; resText: string | undefined } | { error: PKCError }> {
        const log = this._log;

        const url = GATEWAYS_THAT_SUPPORT_SUBDOMAIN_RESOLUTION[gateway]
            ? createUrlFromSubdomainResolution(gateway, loadOpts)
            : createUrlFromPathResolution(gateway, loadOpts);

        this.preFetchGateway(gateway, loadOpts);
        const timeBefore = Date.now();
        try {
            const resObj = await this._fetchFromGatewayAndVerifyIfBodyCorrespondsToProvidedCid(url, loadOpts);

            if (resObj.abortError) {
                if (!loadOpts.abortController.signal.aborted) loadOpts.abortController.abort(resObj.abortError.message);
                throw resObj.abortError;
            }

            await loadOpts.validateGatewayResponseFunc(resObj); // should throw if there's an issue
            this.postFetchGatewaySuccess(gateway, loadOpts);

            this._pkc._stats
                .recordGatewaySuccess(gateway, loadOpts.recordIpfsType, Date.now() - timeBefore)
                .catch((err) => log.error("fetchWithGateway: Failed to report gateway success", err));
            this._handleIfGatewayRedirectsToSubdomainResolution(gateway, loadOpts, resObj.res, log);
            return resObj;
        } catch (e) {
            //@ts-expect-error
            e.details = { ...e.details, url, loadOpts, wasRequestAborted: loadOpts.abortController.signal.aborted };

            this.postFetchGatewayFailure(gateway, loadOpts, <PKCError>e);
            // A 304 or an "already loaded this record" abort is the gateway HEALTHILY confirming
            // the record we hold — recording it as a failure made every idle poll poison the
            // gateway's score in the sorting stats (issue #328). Everything else stays a failure.
            const gatewayConfirmedCurrentRecord =
                (<PKCError>e).details?.status === 304 || String((<PKCError>e).code).startsWith("ERR_GATEWAY_ABORTING_LOADING");
            // A request we aborted ourselves is no verdict on the gateway, so it is not recorded at all:
            // counted as a failure, the two gateways that lose every race of three would sink in the sort.
            // The abort reaches us as ERR_GATEWAY_TIMED_OUT_OR_ABORTED from the gateway request itself, and as
            // the plain AbortError from a fetch made while validating the response (the delegated IPNS chain)
            const isAbort = (<PKCError>e).code === "ERR_GATEWAY_TIMED_OUT_OR_ABORTED" || isAbortError(e);
            const abortedByUs = isAbort && !loadOpts.gatewayTimedOut();
            if (gatewayConfirmedCurrentRecord)
                this._pkc._stats
                    .recordGatewaySuccess(gateway, loadOpts.recordIpfsType, Date.now() - timeBefore)
                    .catch((err) => log.error("fetchWithGateway: Failed to report gateway success", err));
            else if (!abortedByUs)
                this._pkc._stats
                    .recordGatewayFailure(gateway, loadOpts.recordIpfsType)
                    .catch((err) => log.error("fetchWithGateway: failed to report gateway error", err));
            return { error: <PKCError>e };
        }
    }

    protected _firstResolve(promises: Promise<{ res: Response; resText: string } | { error: PKCError }>[]) {
        if (promises.length === 0) throw Error("No promises to find the first resolve");
        return new Promise<{ res: { res: Response; resText: string }; i: number }>((resolve) =>
            promises.forEach((promise, i) =>
                promise.then(
                    (res) => {
                        if ("resText" in res) resolve({ res, i });
                    },
                    () => {} // a gateway cleared from the queue; the caller's allSettled accounts for it
                )
            )
        );
    }

    async fetchFromMultipleGateways(
        loadOpts: Omit<OptionsToLoadFromGateway, "abortController" | "gatewayTimedOut"> & { abortSignal?: AbortSignal }
    ): Promise<{ resText: string; res: Response }> {
        const timeoutMs = loadOpts.timeoutMs;
        const concurrencyLimit = 3;

        // rejectOnClear: cleanUp clears the queue, and a cleared gateway must still settle or allSettled below never does
        const queueLimit = pLimit({ concurrency: concurrencyLimit, rejectOnClear: true });

        // Only sort if we have more than 3 gateways
        const gatewaysSorted =
            keys(this._pkc.clients.ipfsGateways).length <= concurrencyLimit
                ? keys(this._pkc.clients.ipfsGateways)
                : await this._pkc._stats.sortGatewaysAccordingToScore(loadOpts.recordIpfsType);

        const gatewayFetches: GenericGatewayFetch = {};

        const cleanUp = () => {
            queueLimit.clearQueue();
            Object.values(gatewayFetches).map((gateway) => {
                if (!gateway.response && !gateway.error) gateway.abortController.abort();
                clearTimeout(gateway.timeoutId);
            });
            if (loadOpts.abortSignal) loadOpts.abortSignal.removeEventListener("abort", onParentAbort);
        };

        const onParentAbort = () => cleanUp();
        if (loadOpts.abortSignal) {
            throwIfAbortSignalAborted(loadOpts.abortSignal);
            loadOpts.abortSignal.addEventListener("abort", onParentAbort, { once: true });
        }

        for (const [i, gateway] of gatewaysSorted.entries()) {
            const abortController = new AbortController();
            const gatewayFetch = { abortController, timeoutId: undefined } as GenericGatewayFetch[string];
            gatewayFetches[gateway] = gatewayFetch;
            const armTimeout = () =>
                (gatewayFetch.timeoutId = setTimeout(() => {
                    gatewayFetch.timedOut = true;
                    abortController.abort("Gateway request timed out");
                }, timeoutMs));
            // The timeout is this gateway's own, so it runs from when the gateway can send its request. The first
            // `concurrencyLimit` gateways get a slot at once, so theirs is armed now, before the caller arms a deadline of
            // the same length (getComment's is the comment-ipfs timeout too): when the gateways hang, their errors reach the
            // caller first. A gateway that waits for a slot gets its timeout when its request starts. Armed at enqueue, it
            // would run down in the queue, and a gateway queued behind 3 hanging ones would start aborted. A gateway that
            // cleanUp() reached first starts aborted anyway, and gets no timer cleanUp() can't clear
            const startsAtOnce = i < concurrencyLimit;
            if (startsAtOnce) armTimeout();
            gatewayFetch.promise = queueLimit(() => {
                if (!startsAtOnce && !abortController.signal.aborted) armTimeout();
                return this._fetchWithGateway(gateway, {
                    ...loadOpts,
                    abortController,
                    gatewayTimedOut: () => gatewayFetch.timedOut === true
                });
            });
        }

        const gatewayPromises = Object.values(gatewayFetches).map((fetching) => fetching.promise);

        //@ts-expect-error
        const res: { res: { resText: string; res: Response }; i: number } | { value: { error: PKCError } }[] = await Promise.race([
            this._firstResolve(gatewayPromises),
            Promise.allSettled(gatewayPromises)
        ]);
        if (Array.isArray(res)) {
            cleanUp();
            throwIfAbortSignalAborted(loadOpts.abortSignal);
            const gatewayToError: Record<string, PKCError> = {};
            for (let i = 0; i < res.length; i++) if (res[i]["value"]) gatewayToError[gatewaysSorted[i]] = res[i]["value"].error;

            const combinedError =
                loadOpts.recordPKCType === "comment"
                    ? new FailedToFetchCommentIpfsFromGatewaysError({ commentCid: loadOpts.root, gatewayToError, loadOpts })
                    : loadOpts.recordPKCType === "comment-update"
                      ? new FailedToFetchCommentUpdateFromGatewaysError({ gatewayToError, loadOpts })
                      : loadOpts.recordPKCType === "page-ipfs"
                        ? new FailedToFetchPageIpfsFromGatewaysError({ pageCid: loadOpts.root, gatewayToError, loadOpts })
                        : loadOpts.recordPKCType === "community"
                          ? new FailedToFetchCommunityFromGatewaysError({ ipnsName: loadOpts.root, gatewayToError, loadOpts })
                          : new FailedToFetchGenericIpfsFromGatewaysError({ cid: loadOpts.root, gatewayToError, loadOpts });

            throw combinedError;
        } else {
            cleanUp();
            return res.res;
        }
    }

    // IPFS P2P methods

    // Maximum number of /ipns/ -> /ipns/ delegation hops we follow before giving up. For now this
    // is capped at 1, so only a single anchor -> minter delegation is supported (see
    // docs/protocol/delegated-ipns.md). A normal (non-delegated) community resolves in zero hops
    // (its record points straight at /ipfs/); a delegated community resolves in exactly one
    // (anchor -> minter -> /ipfs/). Longer chains are rejected with ERR_IPNS_MAX_HOPS_EXCEEDED.
    static readonly MAX_IPNS_HOPS = 1;

    // Called with every name resolveIpnsToCidP2P asks its client for, before the request, whether or not the
    // resolve goes on to succeed, together with the name that walk started from. For subclasses that have to know
    // which names a client was asked about.
    protected _onIpnsNameAboutToBeResolvedP2P(_ipnsName: string, _firstNameOfWalk: string) {}

    // Resolves an IPNS name to its terminal /ipfs/ CID, following any /ipns/ -> /ipns/
    // delegation hops along the way. Returns the resolved CID together with the ordered
    // chain of IPNS names traversed: ipnsHops[0] is the anchor (the name we were asked to
    // resolve) and ipnsHops.at(-1) is the terminal name (the name whose record points
    // directly at the /ipfs/ CID, i.e. the key that signs the content).
    async resolveIpnsToCidP2P(
        ipnsName: string,
        // `nocache: true` forces a network revalidation even on the libp2p-js resolver (whose
        // default below is to let its gossip-fed routing-layer cache serve, issue #301). The
        // community update loop sets it on safety-net ticks, which exist precisely for pushed
        // records the cache never received. It is spread AFTER the per-client default, so the
        // caller's value wins.
        loadOpts: { timeoutMs: number; abortSignal?: AbortSignal; nocache?: boolean }
    ): Promise<{ cid: string; ipnsHops: string[] }> {
        const log = this._log;
        throwIfAbortSignalAborted(loadOpts.abortSignal);
        // recursive: false so the resolver returns the IMMEDIATE value of each record (so we can
        // walk /ipns/ -> /ipns/ hops ourselves); see performIpnsResolve below.
        // nocache differs by client (issue #301). The libp2p-js resolver keeps its routing-layer
        // cache fresh from gossipsub pushes and honors the record's ttl, so letting it serve from
        // cache is what turns the update loop's 1s cadence into pushes plus one revalidation per
        // ttl instead of a multi-peer fetch race per community per second. Kubo keeps
        // nocache: true (pre-existing behavior): its namesys cache is not fed by pkc's pubsub
        // subscriptions, so serving from it could hand back records up to a full record ttl stale.
        // Mirrors getIpfsClientWithKuboRpcClientFunctions' precedence: kubo wins when present.
        const resolvingViaLibp2pJsClient =
            keys(this._pkc.clients.kuboRpcClients).length === 0 && keys(this._pkc.clients.libp2pJsClients).length > 0;
        const ipnsResolveOpts = { nocache: !resolvingViaLibp2pJsClient, recursive: false, ...loadOpts };
        const ipfsClient = this.getIpfsClientWithKuboRpcClientFunctions();
        // Ends kubo's request once we stop waiting for it (stop(), timeout, or a failed hop). kubo-rpc-client reads
        // `signal`, not loadOpts.abortSignal, so without this the resolve kept running inside kubo after a stop(),
        // for up to a minute on a name with no record, and kubo refuses `name pubsub cancel` for a name with a
        // resolve in progress (issue #602). Kubo only: the libp2p-js resolver hands its options to a pubsub warmup
        // that is meant to outlive the resolve, and this signal is aborted on success too.
        const kuboResolveAbortController = new AbortController();
        const clientResolveOpts = resolvingViaLibp2pJsClient
            ? ipnsResolveOpts
            : { ...ipnsResolveOpts, signal: kuboResolveAbortController.signal };

        const performIpnsResolve = async () => {
            // We resolve ONE hop at a time (recursive: false) rather than letting the resolver
            // collapse the whole chain to its final /ipfs/ CID. Kubo's recursive resolve only
            // yields the final value and hides intermediate names, so resolving hop-by-hop is the
            // only way to learn the terminal name (the key that signs the content) and to keep
            // per-record signature verification at each hop. A normal (non-delegated) community
            // resolves in a single hop, so this costs exactly one lookup in the common case.
            const ipnsHops: string[] = [ipnsName];
            let currentName = ipnsName;
            // Follow at most MAX_IPNS_HOPS delegation hops. The loop exits only via a return (we hit
            // a terminal /ipfs/ value) or a throw (undefined/unsupported value, or too many hops).
            while (true) {
                // Label the record we're about to resolve so any failure names WHICH record was at
                // fault. hop 0 is the anchor; with MAX_IPNS_HOPS === 1 the only other hop fetched is
                // the minter (the cap below throws before a 3rd hop is fetched), so the role is
                // unambiguous — "anchor" or "minter". Mirrors the gateway chain walker's labelling so
                // both resolution paths report failures identically. See docs/protocol/delegated-ipns.md.
                const hopIndex = ipnsHops.length - 1;
                const hopRole = hopIndex === 0 ? "anchor" : "minter";
                this._onIpnsNameAboutToBeResolvedP2P(currentName, ipnsName);
                const yieldedValues: string[] = await all(ipfsClient.name.resolve(currentName, clientResolveOpts));
                // The single-hop value (kubo may yield it more than once; helia yields it once).
                const value: string | undefined = yieldedValues[yieldedValues.length - 1];
                if (!value)
                    throw new PKCError("ERR_RESOLVED_IPNS_P2P_TO_UNDEFINED", {
                        hopRole,
                        hopIndex,
                        resolvedValue: value,
                        yieldedValues,
                        currentName,
                        ipnsName,
                        ipnsHops,
                        ipnsResolveOpts
                    });

                if (isIpfsPath(value)) return { cid: CidPathSchema.parse(value), ipnsHops };

                if (isIpnsPath(value)) {
                    currentName = value.split("/")[2];
                    ipnsHops.push(currentName);
                    // ipnsHops.length - 1 is the number of /ipns/ -> /ipns/ hops followed so far.
                    if (ipnsHops.length - 1 > BaseClientsManager.MAX_IPNS_HOPS)
                        throw new PKCError("ERR_IPNS_MAX_HOPS_EXCEEDED", {
                            // hopRole/hopIndex describe the record that delegated one hop too far.
                            hopRole,
                            hopIndex,
                            ipnsHops,
                            maxHops: BaseClientsManager.MAX_IPNS_HOPS,
                            ipnsName,
                            ipnsResolveOpts
                        });
                    continue;
                }

                throw new PKCError("ERR_RESOLVED_IPNS_TO_UNSUPPORTED_VALUE", {
                    hopRole,
                    hopIndex,
                    unsupportedValue: value,
                    currentName,
                    ipnsName,
                    ipnsHops,
                    ipnsResolveOpts
                });
            }
        };
        try {
            // Wrap the resolution function with pTimeout because kubo-rpc-client doesn't support timeout for IPNS
            const result = await pTimeout(performIpnsResolve(), {
                milliseconds: loadOpts.timeoutMs,
                message: new PKCError("ERR_IPNS_RESOLUTION_P2P_TIMEOUT", {
                    ipnsName,
                    ipnsResolveOpts
                }),
                signal: loadOpts.abortSignal
            });

            return result;
        } catch (error) {
            if (isAbortError(error)) throw error;
            // Over P2P, per-record IPNS signature validation — and therefore forgery/tamper detection —
            // is performed inside the resolver (kubo/helia), not by us. So a forged, tampered, or
            // otherwise unverifiable record surfaces here as an opaque resolution failure rather than an
            // explicit forgery error like the gateway path's ERR_GATEWAY_IPNS_RECORD_CHAIN_INVALID. We
            // attach this note to resolver-level failures (not to our own structured chain errors, which
            // already explain themselves) so the surfaced error documents that asymmetry.
            const isOpaqueResolverError = !(error instanceof PKCError);
            const p2pValidationNote = isOpaqueResolverError
                ? "Resolution failed inside the IPNS resolver (kubo/helia). Over P2P the resolver performs per-record signature validation, so a forged/tampered/unverifiable record appears here as a resolution failure, not an explicit forgery error (cf. the gateway path's ERR_GATEWAY_IPNS_RECORD_CHAIN_INVALID). See docs/protocol/delegated-ipns.md."
                : undefined;
            //@ts-expect-error attaching extra context to whatever propagated (PKCError or raw resolver error)
            error.details = { ...error.details, ipnsName, ipnsResolveOpts, ...(p2pValidationNote ? { note: p2pValidationNote } : {}) };
            // A transient socket-level failure (the daemon could not be reached right now) must surface
            // as ERR_FAILED_TO_RESOLVE_IPNS_VIA_IPFS_P2P so _isRetriableErrorWhenLoading recognizes it as
            // retriable; a raw TypeError("fetch failed") is classified non-retriable and permanently stops
            // the community update loop and every comment updating under it. undici buries the real code
            // at varying depths of the cause chain: ETIMEDOUT/ECONNREFUSED directly on an AggregateError
            // cause, but a connect timeout is a ConnectTimeoutError (UND_ERR_CONNECT_TIMEOUT) whose OWN
            // cause carries ETIMEDOUT, so checking only error.cause.code missed it (#384, triggered by the
            // kubo API saturation in #265). Walk the whole chain instead.
            const networkErrorDetails = isOpaqueResolverError ? extractNetworkErrorDetails(error) : undefined;
            if (error instanceof Error && networkErrorDetails && hasTransientNetworkErrorCode(networkErrorDetails)) {
                log.error(`resolveIpnsToCidP2P: Failed to resolve IPNS ${ipnsName}: ${error.message} (${error.name})`, networkErrorDetails);
                throw new PKCError("ERR_FAILED_TO_RESOLVE_IPNS_VIA_IPFS_P2P", {
                    ipnsName,
                    ipnsResolveOpts,
                    error,
                    errorMessage: error.message,
                    errorName: error.name,
                    networkErrorDetails,
                    note: p2pValidationNote
                });
            }
            throw error;
        } finally {
            kuboResolveAbortController.abort();
        }

        throw Error("Should not reach this block in resolveIpnsToCidP2P");
    }

    // TODO rename this to _fetchPathP2P

    // The cid an /ipfs/ path names, as CIDv1, or undefined when it cannot be told. Files are content-addressed, so a
    // caller comparing it with the cid it last fetched can skip an unchanged file without reading it (issue #312).
    // Kubo and helia walk only the directory blocks on the way, which an unchanged path already has locally. Undefined
    // with only gateways. Throws ERR_FETCH_CID_P2P_TIMEOUT when the walk could not reach the path's blocks in time: a
    // fetch of the path would walk the same blocks. Throws ERR_IPFS_PATH_NOT_IN_FOLDER when the walk read the folder and
    // it has no such entry: the folder is named by its cid, so that answer does not change and a fetch would only
    // repeat it. Any other failure is undefined, and the caller fetches anyway.
    async _resolveIpfsPathToCid({
        root,
        path,
        timeoutMs,
        abortSignal,
        log,
        bitswapSessionSeedScopeIpnsPubsubTopic
    }: {
        root: string;
        path: string;
        timeoutMs: number;
        abortSignal?: AbortSignal;
        log: Logger;
        // See _fetchCidP2P: scopes the helia walk's session seeds, never forwarded to kubo-rpc-client
        bitswapSessionSeedScopeIpnsPubsubTopic?: string;
    }): Promise<string | undefined> {
        try {
            if (keys(this._pkc.clients.kuboRpcClients).length > 0 || keys(this._pkc.clients.libp2pJsClients).length > 0) {
                const kuboRpcOrHelia = this.getDefaultKuboRpcClientOrHelia();
                const seedScopeOptions =
                    "_helia" in kuboRpcOrHelia && bitswapSessionSeedScopeIpnsPubsubTopic
                        ? { bitswapSessionSeedScopeIpnsPubsubTopic }
                        : undefined;
                const resolved = await this.getIpfsClientWithKuboRpcClientFunctions().resolve(`/ipfs/${root}/${path}`, {
                    timeout: timeoutMs,
                    signal: abortSignal,
                    ...seedScopeOptions
                });
                const [, namespace, cid, ...remainder] = resolved.split("/");
                if (namespace !== "ipfs" || remainder.length > 0) return undefined;
                return CID.parse(cid).toV1().toString();
            }
            // A gateway is not asked: its answer is not checked against the folder, so a gateway could keep a changed
            // file looking unchanged and the caller would never fetch it
            return undefined;
        } catch (e) {
            if (e instanceof PKCError && e.code === "ERR_FETCH_CID_P2P_TIMEOUT") throw e; // helia's own timeout
            if (e instanceof Error && e.name === "TimeoutError" && !abortSignal?.aborted)
                throw new PKCError("ERR_FETCH_CID_P2P_TIMEOUT", { ipfsPath: `/ipfs/${root}/${path}`, timeoutMs, error: e });
            if (isIpfsPathNotInFolderError(e))
                throw new PKCError("ERR_IPFS_PATH_NOT_IN_FOLDER", { ipfsPath: `/ipfs/${root}/${path}`, error: e });
            log.trace("resolveIpnsToCidP2P: Could not resolve", `${root}/${path}`, "to a cid, the caller will fetch it", e);
            return undefined;
        }
    }

    async _fetchCidP2P(
        cidV0: string,
        loadOpts: {
            maxFileSizeBytes: number;
            timeoutMs: number;
            abortSignal?: AbortSignal;
            // IPNS-over-pubsub record topic of the community the CID belongs to, used to scope
            // bitswap session seed peers when fetching through helia (issue #202). Ignored (and
            // never forwarded) when the fetch goes through kubo-rpc-client.
            bitswapSessionSeedScopeIpnsPubsubTopic?: string;
        }
    ): Promise<string> {
        const log = this._log;
        throwIfAbortSignalAborted(loadOpts.abortSignal);
        const kuboRpcOrHelia = this.getDefaultKuboRpcClientOrHelia();

        const ipfsClient = this.getIpfsClientWithKuboRpcClientFunctions();

        const fetchPromise = async () => {
            const seedScopeOptions =
                "_helia" in kuboRpcOrHelia && loadOpts.bitswapSessionSeedScopeIpnsPubsubTopic
                    ? { bitswapSessionSeedScopeIpnsPubsubTopic: loadOpts.bitswapSessionSeedScopeIpnsPubsubTopic }
                    : undefined;
            // The caller's signal goes to cat() as well as to the pTimeout below: pTimeout only
            // abandons the promise on abort, and a helia cat left running would keep opening bitswap
            // sessions and retrying "no providers" until its own timeout fired, long after the
            // comment/community/pkc that asked for it was stopped (issue #345).
            const rawData = await all(
                ipfsClient.cat(cidV0, {
                    length: loadOpts.maxFileSizeBytes,
                    timeout: `${loadOpts.timeoutMs}ms`,
                    signal: loadOpts.abortSignal,
                    ...seedScopeOptions
                })
            );
            const data = uint8ArrayConcat(rawData);
            const fileContent = uint8ArrayToString(data);

            if (typeof fileContent !== "string") {
                log.error(`_fetchCidP2P: Failed to fetch CID ${cidV0}: fileContent is not a string`);
                throw new PKCError("ERR_FAILED_TO_FETCH_IPFS_CID_VIA_IPFS_P2P", { cid: cidV0, loadOpts });
            }
            if (data.byteLength === loadOpts.maxFileSizeBytes) {
                const calculatedCid: string = await calculateIpfsHash(fileContent);
                if (calculatedCid !== cidV0)
                    throw new PKCError("ERR_OVER_DOWNLOAD_LIMIT", {
                        cid: cidV0,
                        loadOpts,
                        endedDownloadAtFileContentLength: data.byteLength
                    });
            }
            return fileContent;
        };

        try {
            // Wrap the fetch function with pTimeout to ensure it times out properly
            const result = <string>await pTimeout(fetchPromise(), {
                milliseconds: loadOpts.timeoutMs,
                message: new PKCError("ERR_FETCH_CID_P2P_TIMEOUT", { cid: cidV0, loadOpts }),
                signal: loadOpts.abortSignal
            });
            return result;
        } catch (e) {
            if (isAbortError(e)) throw e;
            if (e instanceof PKCError) throw e;
            else if (e instanceof Error && e.name === "TimeoutError")
                throw new PKCError("ERR_FETCH_CID_P2P_TIMEOUT", { cid: cidV0, error: e, loadOpts });
            else {
                const networkErrorDetails = extractNetworkErrorDetails(e);
                log.error(
                    `_fetchCidP2P: Failed to fetch CID ${cidV0}: ${(e as Error)?.message} (${(e as Error)?.name})`,
                    networkErrorDetails
                );
                throw new PKCError("ERR_FAILED_TO_FETCH_IPFS_CID_VIA_IPFS_P2P", {
                    cid: cidV0,
                    error: e,
                    errorMessage: (e as Error)?.message,
                    errorName: (e as Error)?.name,
                    errorCode: (e as { code?: string })?.code,
                    networkErrorDetails,
                    loadOpts
                });
            }
        }
    }

    // Retry helper for callers of `_fetchCidP2P`. Retries only on transient socket-level errors
    // (undici TypeError("fetch failed") with an AggregateError of ECONNREFUSED/ECONNRESET/UND_ERR_SOCKET,
    // surfaced through _fetchCidP2P as ERR_FAILED_TO_FETCH_IPFS_CID_VIA_IPFS_P2P). Content-level errors
    // (CID mismatch, schema, over-download, invalid signature) and timeouts/aborts are NOT retried —
    // they either indicate a real problem or should be respected. The abortSignal is passed to p-retry
    // so callers can cancel a stale retry chain when fresher parent state arrives.
    protected async _retryTransientP2PFetch<T>(
        fetcher: () => Promise<T>,
        opts: { abortSignal?: AbortSignal; retries?: number; log?: Logger; context?: string }
    ): Promise<T> {
        return pRetry(
            async () => {
                try {
                    return await fetcher();
                } catch (e) {
                    // Only transient socket-level fetch failures are retriable. For anything else we
                    // throw an AbortError which p-retry treats as a non-retriable stop.
                    const isTransient = e instanceof PKCError && e.code === "ERR_FAILED_TO_FETCH_IPFS_CID_VIA_IPFS_P2P";
                    if (!isTransient) throw e instanceof Error ? new PRetryAbortError(e) : e;
                    throw e;
                }
            },
            {
                // 3 retries + initial attempt = up to 4 attempts. Backoff 1s, 2s, 4s between retries.
                retries: opts.retries ?? 3,
                factor: 2,
                minTimeout: 1000,
                maxTimeout: 4000,
                signal: opts.abortSignal,
                onFailedAttempt: ({ error, attemptNumber, retriesLeft }) => {
                    opts.log?.trace(
                        `Transient fetch failure on attempt ${attemptNumber}/${attemptNumber + retriesLeft}${opts.context ? ` (${opts.context})` : ""}`,
                        error?.message
                    );
                }
            }
        );
    }

    private async _verifyGatewayResponseMatchesCid(
        gatewayResponseBody: string,
        cid: string,
        loadOpts: Pick<OptionsToLoadFromGateway, "maxFileSizeBytes">
    ) {
        const calculatedCid: string = await calculateIpfsHash(gatewayResponseBody);
        if (gatewayResponseBody.length === loadOpts.maxFileSizeBytes && calculatedCid !== cid)
            throw new PKCError("ERR_OVER_DOWNLOAD_LIMIT", { cid, loadOpts, gatewayResponseBody });
        if (calculatedCid !== cid)
            throw new PKCError("ERR_CALCULATED_CID_DOES_NOT_MATCH", { calculatedCid, cid, gatewayResponseBody, loadOpts });
    }

    // Resolver methods here

    // Name resolver hooks — overridden by PKCClientsManager and subclass client managers
    preResolveNameResolver(opts: PreResolveNameResolverOptions) {}
    postResolveNameResolverSuccess(opts: PostResolveNameResolverSuccessOptions) {}
    postResolveNameResolverFailure(opts: PostResolveNameResolverFailureOptions) {}

    private _nameResolutionCache?: NameResolutionCache;
    private _getNameResolutionCache(): NameResolutionCache {
        if (!this._nameResolutionCache) this._nameResolutionCache = new NameResolutionCache(this._pkc);
        return this._nameResolutionCache;
    }

    private async _resolveViaNameResolvers({
        name,
        resolveType,
        abortSignal,
        cache
    }: {
        name: string;
        resolveType: ResolveType;
        abortSignal?: AbortSignal;
        cache?: NameResolveCacheOptions;
    }): Promise<string | null> {
        const log = this._log;
        const nameResolvers = this._pkc.nameResolvers;
        if (!nameResolvers || nameResolvers.length === 0) {
            throw new PKCError("ERR_NO_RESOLVER_FOR_NAME", { address: name });
        }

        throwIfAbortSignalAborted(abortSignal);

        // A resolver answers for the normalized spelling of a name only, and throws when asked for any other (asking
        // would also be pointless: names are compared as exact strings, so the record of the normalized name is not
        // this name's record). The spelling is tested once, with every resolver that can resolve the name, before
        // any lookup: one that rejects it decides it, so two resolvers built on different Unicode tables can not
        // make the answer depend on their order. That is a definitive "no record", not a failure to retry, and this
        // is the one place every resolve goes through. Issue #673, BSIP-10.
        const applicableResolvers = nameResolvers.filter((nameResolver) => nameResolver.canResolve({ name }));
        if (applicableResolvers.length === 0) throw new PKCError("ERR_NO_RESOLVER_FOR_NAME", { address: name });
        if (applicableResolvers.some((nameResolver) => !isNameNormalizedForResolver({ name, nameResolver }))) return null;

        const persistentCache = this._getNameResolutionCache();
        let value: string | undefined;
        // Whether any resolver that could handle the name actually produced an answer (a record, or a
        // definitive "no record"). Distinguishes "the resolvers agree there is nothing here" from "we never
        // got an answer because every one of them errored". See issue #353.
        let anyResolverAnswered = false;
        const resolverErrors: Record<string, { provider: string; error: Error }> = {};

        for (const nameResolver of applicableResolvers) {
            // Persistent cache lookup (skipped when cache.maxAge === 0; obeys cache.maxAge threshold)
            const cached = await persistentCache.get({
                name,
                resolverKey: nameResolver.key,
                provider: nameResolver.provider,
                cache
            });
            if (cached) {
                value = cached.publicKey;
                anyResolverAnswered = true;
                break;
            }

            this.preResolveNameResolver({ address: name, resolveType, resolverKey: nameResolver.key });
            // built outside the try so a logger error is never charged to the resolver as its own failure
            const resolverLog = this._nameResolverLog(nameResolver.key).child({ tags: { name } });
            try {
                throwIfAbortSignalAborted(abortSignal);
                // Race resolve() against the abort signal so resolvers that ignore the signal still get
                // interrupted. raceAgainstAbort detaches its abort listener once the race settles regardless
                // of who wins, so it never leaks on the long-lived stop signal (see issue #144).
                const result = await raceAgainstAbort(nameResolver.resolve({ name, abortSignal, log: resolverLog }), abortSignal);
                throwIfAbortSignalAborted(abortSignal);
                value = result?.publicKey;
            } catch (e) {
                const error = isAbortError(e) ? e : (e as Error);
                this.postResolveNameResolverFailure({ address: name, resolveType, resolverKey: nameResolver.key, error });
                if (abortSignal?.aborted) throwIfAbortSignalAborted(abortSignal);
                if (isAbortError(error)) throw error;
                log.trace(`_resolveViaNameResolvers: Resolver ${nameResolver.key} failed for ${name}`, error);
                resolverErrors[nameResolver.key] = { provider: nameResolver.provider, error };
                continue;
            }
            anyResolverAnswered = true;
            this.postResolveNameResolverSuccess({ address: name, resolveType, resolverKey: nameResolver.key, resolvedValue: value });

            if (value) {
                // Persist successful network resolution. Failures are not persisted (callers retry).
                try {
                    await persistentCache.set({
                        name,
                        entry: {
                            publicKey: value,
                            resolverKey: nameResolver.key,
                            provider: nameResolver.provider,
                            resolvedAtMs: Date.now()
                        }
                    });
                } catch (e) {
                    log.error("_resolveViaNameResolvers: Failed to write name resolution to persistent cache", name, e);
                }
                break;
            }
        }

        // Every resolver that could handle this name errored, so we never learned anything about it. This is
        // NOT the same as null (the resolvers answered and there is no record), and callers act on it
        // differently: null is a definitive verdict, this is "ask again later". Issue #353.
        if (!value && !anyResolverAnswered) {
            throw new PKCError("ERR_ALL_NAME_RESOLVERS_FAILED", { address: name, resolverErrors });
        }

        return value || null;
    }

    // Can any configured resolver handle this name? Pure and synchronous (canResolve is a pure predicate), so
    // callers that only want to populate a verdict can skip names they know cannot be resolved instead of
    // attempting them and caching the failure. Issue #353.
    canResolveName(name: string): boolean {
        const nameResolvers = this._pkc.nameResolvers;
        if (!nameResolvers || nameResolvers.length === 0) return false;
        return nameResolvers.some((nameResolver) => nameResolver.canResolve({ name }));
    }

    async resolveCommunityNameIfNeeded({
        communityName,
        abortSignal,
        cache
    }: {
        communityName: string;
        abortSignal?: AbortSignal;
        cache?: NameResolveCacheOptions;
    }): Promise<string | null> {
        assert(typeof communityName === "string", "communityName needs to be a string to be resolved");
        if (!isStringDomain(communityName)) return communityName;
        const result = await this._resolveViaNameResolvers({ name: communityName, resolveType: "community", abortSignal, cache });
        if (typeof result === "string" && !isKeyAddress(result))
            throw new PKCError("ERR_RESOLVED_TEXT_RECORD_TO_NON_IPNS", { resolvedTextRecord: result, address: communityName });
        return result;
    }

    async resolveAuthorNameIfNeeded({
        authorName,
        abortSignal,
        cache
    }: {
        authorName: string;
        abortSignal?: AbortSignal;
        cache?: NameResolveCacheOptions;
    }): Promise<{ resolvedAuthorName: string | null }> {
        if (!isStringDomain(authorName)) throw new PKCError("ERR_AUTHOR_ADDRESS_IS_NOT_A_DOMAIN_OR_B58", { authorAddress: authorName });
        const result = await this._resolveViaNameResolvers({ name: authorName, resolveType: "author", abortSignal, cache });
        if (typeof result === "string" && !isKeyAddress(result))
            throw new PKCError("ERR_RESOLVED_TEXT_RECORD_TO_NON_IPNS", { resolvedTextRecord: result, address: authorName });
        return { resolvedAuthorName: result };
    }

    // Background author name resolution — fire-and-forget, populates nameResolvedCache
    resolveAuthorNamesInBackground({
        authors,
        onResolved,
        abortSignal
    }: {
        authors: Array<{ authorName: string; signaturePublicKey: string }>;
        onResolved: () => void;
        abortSignal?: AbortSignal;
    }): void {
        const log = this._log;
        const verificationCache = this._pkc._memCaches.nameResolvedCache;
        // The two bounds the community side already has, for the same reasons. Both live on the PKC rather
        // than here, because the callers that overlap do not share a clients manager: a community's page
        // sweep and an updating Comment resolve the same author on the same community update. Issue #353.
        const inFlight = this._pkc._authorNameResolvesInFlight;
        const failedRecently = this._pkc._memCaches.nameResolveFailedCache;

        // Deduplicate and skip already-cached entries
        const seen = new Set<string>();
        const toResolve: Array<{ authorName: string; signaturePublicKey: string; cacheKey: string }> = [];
        // Authors another caller is already resolving, with that caller's resolve
        const joined: Array<{ author: { authorName: string; signaturePublicKey: string }; inFlightResolve: AuthorNameResolveInFlight }> =
            [];
        for (const { authorName, signaturePublicKey } of authors) {
            if (!isStringDomain(authorName)) continue;
            // No resolver here can handle this TLD, so we can never find out. Skip rather than attempt and
            // cache a verdict: attempting would re-run (and re-log) on every update cycle forever, and the
            // honest verdict for "we never asked" is undefined, not false. Issue #353.
            if (!this.canResolveName(authorName)) continue;
            const cacheKey = sha256(authorName + signaturePublicKey);
            if (seen.has(cacheKey)) continue;
            seen.add(cacheKey);
            if (typeof verificationCache.get(cacheKey) === "boolean") continue;
            // An attempt for this exact name and signer is already outstanding. A resolve is bounded only by
            // the caller's abort signal, so a reachable-but-slow resolver would otherwise collect one attempt
            // per caller per update: the floor below is measured from when an attempt finished, and one that
            // has not answered yet has finished nothing. Join it rather than skip it: its verdict is this
            // caller's too, and onResolved is the only way this caller gets a verdict applied to its objects.
            // Unless this caller already waits for it (it started it, or joined it on an earlier ask): that ask
            // tells it. Callers without a stop signal cannot be told apart, so each of their asks waits.
            const inFlightResolve = inFlight.get(cacheKey);
            if (inFlightResolve) {
                if (!abortSignal || !inFlightResolve.callers.has(abortSignal))
                    joined.push({ author: { authorName, signaturePublicKey }, inFlightResolve });
                continue;
            }
            // The last attempt learned nothing. The verdict is still undefined, which is also the marker that
            // allows a retry, so without this every caller would reach the network for as long as the
            // resolvers stayed down. The entry expires on its own, which is what ends the pacing.
            if (failedRecently.get(cacheKey)) continue;
            toResolve.push({ authorName, signaturePublicKey, cacheKey });
        }

        if (toResolve.length === 0 && joined.length === 0) return;

        // A `false` verdict is an accusation resting on evidence nothing persists, and the states that
        // produce one (no record yet, a record that is not a key) are exactly what a domain looks like while
        // its owner is still configuring it. It therefore expires quickly and is re-earned; a `true` rides the
        // cache's own ttl, which matches the persistent name cache's window above. Issue #353.
        const setVerdict = (cacheKey: string, verdict: boolean) =>
            verdict
                ? verificationCache.set(cacheKey, true, { ttl: this._pkc._nameResolvedTrueTtlMs })
                : verificationCache.set(cacheKey, false, { ttl: this._pkc._nameResolvedFalseTtlMs });

        const limit = pLimit(MAX_CONCURRENT_AUTHOR_NAME_RESOLUTIONS);
        const resolveOne = async (entry: (typeof toResolve)[0]): Promise<AuthorNameResolveOutcome> => {
            try {
                if (abortSignal?.aborted) return "aborted";
                const { resolvedAuthorName: resolved } = await this.resolveAuthorNameIfNeeded({
                    authorName: entry.authorName,
                    abortSignal,
                    cache: { maxAge: 3600 }
                });
                if (typeof resolved !== "string") {
                    // The resolvers answered and there is no record. Definitive: the name does not belong to
                    // this signer, so cache false. An all-resolvers-errored outcome no longer arrives here, it
                    // throws ERR_ALL_NAME_RESOLVERS_FAILED and is left undefined for retry below. Issue #353.
                    setVerdict(entry.cacheKey, false);
                    return "verdict"; // newly set
                }
                const signerAddress = await getPKCAddressFromPublicKey(entry.signaturePublicKey);
                setVerdict(entry.cacheKey, resolved === signerAddress);
                return "verdict"; // newly set
            } catch (e) {
                if (isAbortError(e)) return "aborted";
                if (e instanceof PKCError && e.code === "ERR_RESOLVED_TEXT_RECORD_TO_NON_IPNS") {
                    // The resolvers answered: the record exists and is not a key. Definitive non-match.
                    setVerdict(entry.cacheKey, false);
                    return "verdict"; // newly set
                }
                log.error("resolveAuthorNamesInBackground: Failed to resolve author name in background", entry.authorName, e);
                // We never got an answer (every resolver errored, or the resolve timed out). "We could not find
                // out" is undefined, never false — a brief outage must not brand an author as an impostor.
                // Recorded so the next caller does not ask again immediately: nothing was learned, so there is
                // no verdict to pace the retry, and undefined is what invites one. An abort is deliberately
                // not recorded here, since the caller going away is not the resolvers failing. Issue #353.
                failedRecently.set(entry.cacheKey, true, { ttl: this._pkc._nameResolveFailedRetryFloorMs });
                return "failed";
            }
        };

        const ownAttempts = toResolve.map((entry) => {
            const inFlightResolve: AuthorNameResolveInFlight = { callers: new Set(abortSignal ? [abortSignal] : []), joiners: new Set() };
            inFlight.set(entry.cacheKey, inFlightResolve);
            const settle = (outcome: AuthorNameResolveOutcome) => {
                // Released before the joiners hear, so one that has to ask again finds the name free
                if (inFlight.get(entry.cacheKey) === inFlightResolve) inFlight.delete(entry.cacheKey);
                for (const joiner of inFlightResolve.joiners) joiner(outcome);
                return outcome;
            };
            return limit(() => resolveOne(entry)).then(settle, () => settle("failed"));
        });

        // The caller hears about the resolves it started once they have all settled, as before joining existed, and
        // about each resolve it joined as that one lands. A background resolve has no timeout of its own: it is
        // bounded only by its owner's signal. So a verdict must not wait for a resolve another caller owns, neither
        // the caller's own verdicts nor the verdict of another resolve it joined.
        //
        // A caller that was stopped in the meantime is not notified. Its stop aborts what is still outstanding,
        // which settles the batch, and a verdict that landed before the stop would otherwise reach a stopped
        // Comment, whose onResolved changes what it renders and emits "update".
        for (const { author, inFlightResolve } of joined)
            waitForAuthorNameResolveInFlight({ inFlightResolve, abortSignal })
                .then((outcome) => {
                    // This caller was stopped while it waited, so it gets nothing, as if its own attempt had been aborted
                    if (abortSignal?.aborted) return;
                    if (outcome === "verdict") onResolved();
                    // Its owner was stopped before it learned anything, which says nothing about the name: ask on this
                    // caller's behalf, and that call runs onResolved itself on a verdict. A failed attempt is not retried
                    // here, nameResolveFailedCache paces that for joiners as for owners. Not once the pkc is destroyed:
                    // destroy() is what stopped the owner, and it closes the storage and caches a new resolve would use.
                    else if (outcome === "aborted" && !this._pkc.destroyed)
                        this.resolveAuthorNamesInBackground({ authors: [author], onResolved, abortSignal });
                })
                .catch((e) => log.error("resolveAuthorNamesInBackground: Unexpected error in resolveAuthorNamesInBackground", e));

        if (ownAttempts.length > 0)
            Promise.allSettled(ownAttempts)
                .then((results) => {
                    const anyNewlySet = results.some((r) => r.status === "fulfilled" && r.value === "verdict");
                    if (anyNewlySet && !abortSignal?.aborted) onResolved();
                })
                .catch((e) => log.error("resolveAuthorNamesInBackground: Unexpected error in resolveAuthorNamesInBackground", e));
    }

    // Misc functions
    emitError(e: PKCError) {
        this._pkc.emit("error", e);
    }

    calculateIpfsCid(content: string) {
        return calculateIpfsCidV0(content);
    }

    // abortSignal is the caller's own cancellation: a caller that joined another community's fetch fetches again
    // when that community is stopped, unless it was stopped too
    protected async _withInflightCommunityFetch(
        communityAddress: string,
        fetcher: () => Promise<ResultOfFetchingCommunity>,
        abortSignal?: AbortSignal
    ): Promise<ResultOfFetchingCommunity> {
        return this._pkc._inflightFetchManager.withResource(InflightResourceTypes.COMMUNITY_IPNS, communityAddress, fetcher, abortSignal);
    }
}
