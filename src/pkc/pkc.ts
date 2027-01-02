import {
    getDefaultDataPath,
    isLocalCommunityAddress,
    findLocalCommunityAddress,
    registerLocalCommunity,
    markLocalCommunityDbAsBeingWritten,
    createKuboRpcClient,
    monitorCommunitiesDirectory,
    tryToDeleteCommunitiesThatFailedToBeDeletedBefore
} from "../runtime/node/util.js";
import { findCommunitiesEntry } from "../community/communities-entry-util.js";
import type {
    StorageInterface,
    GatewayClient,
    KuboRpcClient,
    PKCEvents,
    PubsubClient,
    ParsedPKCOptions,
    LRUStorageInterface,
    LRUStorageConstructor,
    PubsubSubscriptionHandler,
    InputPKCOptions,
    AuthorPubsubType,
    PKCMemCaches,
    CreatePublicationOptions,
    GetCommunityArgs,
    GetCommentArgs
} from "../types.js";
import { Comment } from "../publications/comment/comment.js";
import {
    waitForUpdateInCommunityInstanceWithErrorAndTimeout,
    deepMergeRuntimeFields,
    hideClassPrivateProps,
    isStringDomain,
    removeUndefinedValuesRecursively,
    timestamp,
    resolveWhenPredicateIsTrue,
    throwIfAbortSignalAborted,
    linkAbortSignals
} from "../util.js";
import Vote from "../publications/vote/vote.js";
import { createSigner, verifyCommentPubsubMessage } from "../signer/index.js";
import { CommentEdit } from "../publications/comment-edit/comment-edit.js";
import { createLogger, InvalidLogQueryError, type Logger as PkcLogger, type LogQueryResult } from "@pkcprotocol/pkc-logger";
import env from "../version.js";
import { verifyCommentEdit, verifyCommentIpfs, verifyCommentUpdate, verifyCommunityEdit } from "../signer/signatures.js";
import Stats from "../stats.js";
import Storage from "../runtime/node/storage.js";
import { PKCClientsManager } from "./pkc-client-manager.js";
import PKCRpcClient from "../clients/rpc-client/pkc-rpc-client.js";
import { PKCError } from "../pkc-error.js";
import { NAME_RESOLVED_FALSE_TTL_MS, NAME_RESOLVED_TRUE_TTL_MS, NAME_RESOLVE_FAILED_RETRY_FLOOR_MS } from "../constants.js";
import { InflightFetchManager } from "../util/inflight-fetch-manager.js";
import { pkcJsChallenges } from "../runtime/node/community/challenges/index.js";
import { pkcJsPageSorts } from "../pages/pkc-js-page-sorts/index.js";
import { createRegistry, registerEntries, unregisterEntries, type Registry } from "./registry.js";
import type {
    ChallengeFileFactoryInput,
    PageSortFileFactoryInput,
    CreateInstanceOfLocalOrRemoteCommunityOptions,
    CreateNewLocalCommunityParsedOptions,
    CreateNewLocalCommunityUserOptions,
    CreateRemoteCommunityOptions,
    CommunityJson,
    CommunityIpfsType,
    RemoteCommunityJson,
    RpcRemoteCommunityJson
} from "../community/types.js";
import LRUStorage from "../runtime/node/lru-storage.js";
import { RemoteCommunity } from "../community/remote-community.js";
import { RpcRemoteCommunity } from "../community/rpc-remote-community.js";
import { RpcLocalCommunity } from "../community/rpc-local-community.js";
// LocalCommunity pulls in the db-handler -> better-sqlite3 graph (issue #120). It is only
// instantiated when a local community is created (_createLocalCommunity), so the class and its
// helper functions are loaded dynamically there; here we keep only the type (erased at build time).
import type { LocalCommunity } from "../runtime/node/community/local-community.js";
import { extractCommunityRuntimeFieldsFromParsedPages } from "../pages/util.js";
import pTimeout, { TimeoutError } from "p-timeout";
import { clone, flat, isEmpty, omit, pick, unique } from "remeda";
import { z } from "zod";
import type { CreateSignerOptions } from "../signer/types.js";
import type {
    CommentEditOptionsToSign,
    CommentEditPubsubMessagePublication,
    CommentEditTypeJson,
    CreateCommentEditOptions
} from "../publications/comment-edit/types.js";
import type { CreateVoteOptions, VoteJson, VoteOptionsToSign, VotePubsubMessagePublication } from "../publications/vote/types.js";
import type {
    CommentIpfsType,
    CommentIpfsWithCidDefined,
    CommentJson,
    CommentOptionsToSign,
    CommentPubsubMessagePublication,
    CommentUpdateType,
    CommentWithinRepliesPostsPageJson,
    CreateCommentOptions,
    MinimumCommentFieldsToFetchPages
} from "../publications/comment/types.js";

import { AuthorAddressSchema, AuthorReservedFields, CidStringSchema, CommunityAddressSchema } from "../schema/schema.js";
import {
    CreateRemoteCommunityFunctionArgumentSchema,
    CreateCommunityFunctionArgumentsSchema,
    CommunityAnchorSchema,
    PubsubTopicSchema,
    CommunityIpfsSchema
} from "../community/schema.js";
import {
    parseCidStringSchemaWithPKCErrorIfItFails,
    parseCommentEditPubsubMessagePublicationSchemaWithPKCErrorIfItFails,
    parseCommentIpfsSchemaWithPKCErrorIfItFails,
    parseCommentModerationPubsubMessagePublicationSchemaWithPKCErrorIfItFails,
    parseCommentPubsubMessagePublicationWithPKCErrorIfItFails,
    parseCreateCommentEditOptionsSchemaWithPKCErrorIfItFails,
    parseCreateCommentModerationOptionsSchemaWithPKCErrorIfItFails,
    parseCreateCommentOptionsSchemaWithPKCErrorIfItFails,
    parseCreateRemoteCommunityFunctionArgumentSchemaWithPKCErrorIfItFails,
    parseCreateCommunityEditPublicationOptionsSchemaWithPKCErrorIfItFails,
    parseCreateVoteOptionsSchemaWithPKCErrorIfItFails,
    parsePKCUserOptionsSchemaWithPKCErrorIfItFails,
    parseCommunityAddressWithPKCErrorIfItFails,
    parseCommunityEditPubsubMessagePublicationSchemaWithPKCErrorIfItFails,
    parseVotePubsubMessagePublicationSchemaWithPKCErrorIfItFails
} from "../schema/schema-util.js";
import { CommentModeration } from "../publications/comment-moderation/comment-moderation.js";
import type {
    CommentModerationOptionsToSign,
    CommentModerationPubsubMessagePublication,
    CommentModerationTypeJson,
    CreateCommentModerationOptions
} from "../publications/comment-moderation/types.js";
import { setupKuboHttpRouters } from "../runtime/node/setup-kubo-http-routers.js";
import CommunityEdit from "../publications/community-edit/community-edit.js";
import type {
    CreateCommunityEditPublicationOptions,
    CommunityEditJson,
    CommunityEditPublicationOptionsToSign,
    CommunityEditPubsubMessagePublication
} from "../publications/community-edit/types.js";
import { LRUCache } from "../lru-cache.js";
import { PKCTypedEmitter } from "../clients/pkc-typed-emitter.js";
import type { PageTypeJson } from "../pages/types.js";
// helia/libp2p is the single heaviest subgraph to import (issue #120). It is only needed when the
// caller actually starts a libp2p-js node, so it is loaded dynamically inside
// _initLibp2pJsClientsIfNeeded() rather than statically here. Libp2pJsClient is used only as a type,
// so it stays a type-only import (erased at build time, no runtime cost).
import type { Libp2pJsClient } from "../helia/libp2pjsClient.js";
import type { AuthorNameRpcParam, CidRpcParam, GetLogsQuery, PKCCommunitiesEntry, RpcFetchCidResult } from "../clients/rpc-client/types.js";
import type { AuthorNameResolveInFlight } from "../clients/base-client-manager.js";
import { parseLogQueryWithPKCErrorIfItFails, parseRpcAuthorNameParam, parseRpcCidParam } from "../clients/rpc-client/rpc-schema-util.js";
import { cleanWireAuthor, getAuthorNameFromWire, normalizeCreatePublicationAuthor } from "../publications/publication-author.js";
import { CommunityList } from "../community-list/community-list.js";
import { CreateCommunityListWithCidOptionsSchema, CreateNewCommunityListOptionsSchema } from "../community-list/schema.js";
import type { CreateCommunityListOptions, CreateCommunityListWithCidOptions } from "../community-list/types.js";
import type Publication from "../publications/publication.js";
import { stripNameResolvedFromCrosspost } from "../publications/comment/crosspost-runtime.js";
import { findNameNormalizationProblem } from "../name-normalization.js";
import { IndexedTrackedInstanceRegistry, TrackedInstanceRegistry } from "./tracked-instance-registry.js";
import {
    findUpdatingCommunity,
    listStartedCommunities,
    listUpdatingComments,
    listUpdatingCommunities
} from "./tracked-instance-registry-util.js";

// For logging the options of createCommunity: a signer is reduced to what identifies it. Its privateKey (and the
// key material a Signer instance derives from it) must never reach the log buffer, which getLogs serves to RPC clients.
export function withoutSignerSecrets<T extends object>(options: T): T | (Omit<T, "signer"> & { signer: Record<string, unknown> }) {
    if (!("signer" in options) || typeof options.signer !== "object" || options.signer === null) return options;
    const signer: Record<string, unknown> = { ...options.signer };
    return { ...options, signer: pick(signer, ["type", "address", "publicKey"]) };
}

// pkc.settings: frozen, as are the two registries in it (registry.ts)
export type PKCRegistries = Readonly<{
    challenges: Registry<ChallengeFileFactoryInput>;
    pageSorts: Registry<PageSortFileFactoryInput>;
}>;

export class PKC extends PKCTypedEmitter<PKCEvents> implements ParsedPKCOptions {
    ipfsGatewayUrls: ParsedPKCOptions["ipfsGatewayUrls"];
    kuboRpcClientsOptions?: ParsedPKCOptions["kuboRpcClientsOptions"];
    pubsubKuboRpcClientsOptions: ParsedPKCOptions["pubsubKuboRpcClientsOptions"];
    pkcRpcClientsOptions?: ParsedPKCOptions["pkcRpcClientsOptions"];
    libp2pJsClientsOptions?: ParsedPKCOptions["libp2pJsClientsOptions"];
    dataPath?: ParsedPKCOptions["dataPath"];
    resolveAuthorNames: ParsedPKCOptions["resolveAuthorNames"];
    nameResolvers?: ParsedPKCOptions["nameResolvers"];
    parsedPKCOptions: ParsedPKCOptions;
    publishInterval: ParsedPKCOptions["publishInterval"];
    updateInterval: ParsedPKCOptions["updateInterval"];
    noData: ParsedPKCOptions["noData"];
    validatePages: ParsedPKCOptions["validatePages"];
    userAgent: ParsedPKCOptions["userAgent"];
    httpRoutersOptions: ParsedPKCOptions["httpRoutersOptions"];

    // Only PKC instance has these props
    clients: {
        ipfsGateways: { [ipfsGatewayUrl: NonNullable<ParsedPKCOptions["ipfsGatewayUrls"]>[number]]: GatewayClient };
        kuboRpcClients: { [kuboRpcClientUrl: string]: KuboRpcClient };
        pubsubKuboRpcClients: { [pubsubKuboClientUrl: string]: PubsubClient };
        pkcRpcClients: { [pkcRpcUrl: NonNullable<ParsedPKCOptions["pkcRpcClientsOptions"]>[number]]: PKCRpcClient };
        libp2pJsClients: {
            [libp2pJsClientKey: NonNullable<ParsedPKCOptions["libp2pJsClientsOptions"]>[number]["key"]]: Libp2pJsClient;
        };
    };
    communities!: PKCCommunitiesEntry[]; // default is [], in case of RPC it will be the aggregate of all RPC servers' communities

    // The challenges and page sorts a community of this instance can name in settings.challenges and settings.pages:
    // the built-ins of pkc-js and what was registered on the instance, each entry as { factory, source } (issue #775,
    // registry.ts). Frozen: they change through registerChallenges, unregisterChallenges, registerPageSorts and
    // unregisterPageSorts alone, which emit `challengeschange` / `pagesortschange`.
    get settings(): PKCRegistries {
        return this._settings;
    }
    private _settings!: PKCRegistries;

    // The root logger of this instance (issue #493): every logger in the tree below it is a child, so its buffer holds
    // every captured line this instance and the objects it creates emitted, queryable through pkc.getLogs(). It has
    // no namespace (each first-level child supplies its full `pkc-js:...` prefix, so DEBUG patterns keep working) and
    // destroy() leaves it alone: the buffer and the listeners a host attached outlive the instance on purpose.
    logger: PkcLogger;

    // private props

    _pkcRpcClient?: PKCRpcClient; // default rpc client for now. For now we will default to clients.pkcRpcClients[0]
    _log: PkcLogger; // pkc-js:pkc, the child every object this instance creates derives its own logger from
    private _pubsubSubscriptions: Record<string, PubsubSubscriptionHandler> = {};
    _clientsManager!: PKCClientsManager;
    _userPKCOptions: InputPKCOptions; // this is the raw input from user
    _stats!: Stats;
    _storage!: StorageInterface;
    _updatingCommunities: IndexedTrackedInstanceRegistry<RemoteCommunity | RpcRemoteCommunity | RpcLocalCommunity | LocalCommunity> =
        new TrackedInstanceRegistry() as IndexedTrackedInstanceRegistry<
            RemoteCommunity | RpcRemoteCommunity | RpcLocalCommunity | LocalCommunity
        >; // storing community instances that are getting updated rn
    _updatingComments: IndexedTrackedInstanceRegistry<Comment> = new TrackedInstanceRegistry() as IndexedTrackedInstanceRegistry<Comment>; // storing comment instancse that are getting updated rn
    _startedCommunities: IndexedTrackedInstanceRegistry<LocalCommunity | RpcLocalCommunity> =
        new TrackedInstanceRegistry() as IndexedTrackedInstanceRegistry<LocalCommunity | RpcLocalCommunity>; // storing community instances that are started rn
    // Publications that are mid-publish. A plain Set rather than a TrackedInstanceRegistry because
    // a publication has no stable key to look it up by, and destroy() only ever iterates them.
    _publishingPublications = new Set<Publication>();
    // CommunityList instances mid-update(). Immutable records need no shared-instance registry;
    // destroy() only ever iterates these to stop them.
    _updatingCommunityLists = new Set<CommunityList>();
    // The community exports started through this instance that have not finished, by exportId, with the function that
    // cancels each. Whether their community is started does not matter
    _runningExports = new Map<string, (reason: { code: string; message: string }) => Promise<void>>();
    private _communityFsWatchAbort?: AbortController;
    private _destroyAbortController?: AbortController;

    private _httpRouterSetupPromise?: Promise<void>;
    destroyed = false;
    protected _promiseToWaitForFirstCommunitieschangeEvent: Promise<{ communities: PKCCommunitiesEntry[] }>;

    private _storageLRUs: Record<string, LRUStorageInterface> = {}; // Cache name to storage interface
    _memCaches!: PKCMemCaches;
    _inflightFetchManager: InflightFetchManager;

    // How long a `nameResolved: false` verdict is trusted before it is re-earned, on both the author side
    // (the ttl on that entry in nameResolvedCache) and the community side (the floor on how often a `false`
    // community verdict re-resolves). Per instance rather than read from the constant directly so a test can
    // shorten it without leaking the change into every other suite sharing the worker. See issue #353.
    _nameResolvedFalseTtlMs: number = NAME_RESOLVED_FALSE_TTL_MS;

    // How long a `nameResolved: true` author verdict is trusted before it is re-earned (the ttl on that entry
    // in nameResolvedCache). Per instance for the same reason as above: a test that drives a `true` lapsing
    // cannot wait out the hour. See issue #353.
    _nameResolvedTrueTtlMs: number = NAME_RESOLVED_TRUE_TTL_MS;

    // How long a background name resolve that learned nothing paces the next attempt for the same name, on
    // both sides. Distinct from the verdict ttl above because it holds no verdict: nothing was learned, so
    // this only decides how often we are willing to ask again while the resolvers are down. Per instance for
    // the same reason as above, so a test can shorten it without leaking into the suites sharing the worker.
    // See issue #353.
    _nameResolveFailedRetryFloorMs: number = NAME_RESOLVE_FAILED_RETRY_FLOOR_MS;

    // cacheKeys (the same sha256(name + signer publicKey) nameResolvedCache uses) whose background author
    // name resolve is outstanding right now. On the PKC rather than on a clients manager because the callers
    // that overlap do not share one: a community's page sweep and an updating Comment both resolve the same
    // author on the same community update. Entries are removed when the attempt settles. Issue #353.
    // Each maps to the callers waiting for that resolve, so a caller that finds one in flight can wait for
    // its outcome instead of never hearing about the verdict.
    _authorNameResolvesInFlight = new Map<string, AuthorNameResolveInFlight>();

    _timeouts = {
        "community-ipns": 5 * 60 * 1000, // 5min, for resolving community IPNS, or fetching community from gateways
        "community-ipfs": 60 * 1000, // 1min, for fetching community cid P2P
        "comment-ipfs": 60 * 1000, // 1 min
        "comment-update-ipfs": 2 * 60 * 1000, // 2 min
        "page-ipfs": 30 * 1000, // 30s for pages
        "generic-ipfs": 30 * 1000, // 30s generic ipfs
        "resolve-author-name": 60 * 1000 // 1 min, for resolving author name domains (e.g. .bso)
    }; // timeout in ms for each load type when we're loading from kubo/helia/gateway

    constructor(options: InputPKCOptions) {
        super();
        this._userPKCOptions = options;
        // `logger` never reaches parsedPKCOptions: that record is serialized to RPC clients in `settingschange` and
        // compared by setSettings, and a logger instance is a function object that cannot cross the wire.
        const { logger: loggerOption, ...parsedOptionsWithoutLogger } = parsePKCUserOptionsSchemaWithPKCErrorIfItFails(options);
        this.parsedPKCOptions = parsedOptionsWithoutLogger;
        this.logger = loggerOption?.instance ?? createLogger({ buffer: loggerOption?.buffer });
        this._log = this.logger.child({ namespace: "pkc-js:pkc" });

        // Make nameResolver function props non-enumerable so they're excluded from JSON serialization and spread
        if (this.parsedPKCOptions.nameResolvers) {
            for (const resolver of this.parsedPKCOptions.nameResolvers) {
                Object.defineProperty(resolver, "resolve", {
                    enumerable: false,
                    value: resolver.resolve,
                    writable: true,
                    configurable: true
                });
                Object.defineProperty(resolver, "canResolve", {
                    enumerable: false,
                    value: resolver.canResolve,
                    writable: true,
                    configurable: true
                });
                Object.defineProperty(resolver, "normalize", {
                    enumerable: false,
                    value: resolver.normalize,
                    writable: true,
                    configurable: true
                });
                if (resolver.destroy) {
                    Object.defineProperty(resolver, "destroy", {
                        enumerable: false,
                        value: resolver.destroy,
                        writable: true,
                        configurable: true
                    });
                }
            }
        }

        // initializing fields

        this.pkcRpcClientsOptions = this.parsedPKCOptions.pkcRpcClientsOptions;

        this.ipfsGatewayUrls = this.parsedPKCOptions.ipfsGatewayUrls =
            this.pkcRpcClientsOptions || !this.parsedPKCOptions.ipfsGatewayUrls?.length ? undefined : this.parsedPKCOptions.ipfsGatewayUrls;
        this.kuboRpcClientsOptions = this.parsedPKCOptions.kuboRpcClientsOptions = this.pkcRpcClientsOptions
            ? undefined
            : this.parsedPKCOptions.kuboRpcClientsOptions;

        // We default for ipfsHttpClientsOptions first, but if it's not defined we use the default from schema
        this.pubsubKuboRpcClientsOptions = this.parsedPKCOptions.pubsubKuboRpcClientsOptions = this.pkcRpcClientsOptions
            ? undefined
            : this._userPKCOptions.pubsubKuboRpcClientsOptions // did the user provide their own pubsub options
              ? this.parsedPKCOptions.pubsubKuboRpcClientsOptions // if not, then we use ipfsHttpClientOptions or defaults
              : this.parsedPKCOptions.kuboRpcClientsOptions || this.parsedPKCOptions.pubsubKuboRpcClientsOptions;

        this.libp2pJsClientsOptions = this.parsedPKCOptions.libp2pJsClientsOptions;
        if (this.libp2pJsClientsOptions && (this.kuboRpcClientsOptions?.length || this.pubsubKuboRpcClientsOptions?.length))
            throw new PKCError("ERR_CAN_NOT_HAVE_BOTH_KUBO_AND_LIBP2P_JS_CLIENTS_DEFINED", {
                libp2pJsClientsOptions: this.libp2pJsClientsOptions,
                kuboRpcClientsOptions: this.kuboRpcClientsOptions,
                pubsubKuboRpcClientsOptions: this.pubsubKuboRpcClientsOptions
            });
        this.resolveAuthorNames = this.parsedPKCOptions.resolveAuthorNames;
        this.publishInterval = this.parsedPKCOptions.publishInterval;
        this.updateInterval = this.parsedPKCOptions.updateInterval;
        this.noData = this.parsedPKCOptions.noData;
        this.validatePages = this.parsedPKCOptions.validatePages;
        this.userAgent = this.parsedPKCOptions.userAgent;
        this.httpRoutersOptions = this.parsedPKCOptions.httpRoutersOptions;
        this._settings = Object.freeze({
            challenges: createRegistry({ builtIns: pkcJsChallenges, registered: this.parsedPKCOptions.challenges }),
            pageSorts: createRegistry({ builtIns: pkcJsPageSorts, registered: this.parsedPKCOptions.pageSorts })
        });
        // nameResolvers contains functions that can't be serialized over RPC, so skip for RPC clients
        this.nameResolvers = this.pkcRpcClientsOptions ? undefined : this.parsedPKCOptions.nameResolvers;
        this.on("communitieschange", ({ communities }) => {
            this.communities = communities;
        });

        this._promiseToWaitForFirstCommunitieschangeEvent = new Promise((resolve) => this.once("communitieschange", resolve));

        //@ts-expect-error
        this.clients = {};

        // kubo client construction is async now (kubo-rpc-client is dynamic-imported), so the actual
        // population happens in _init(); set empty maps here so the shape exists during construction.
        this.clients.kuboRpcClients = {};
        this.clients.pubsubKuboRpcClients = {};
        this._initRpcClientsIfNeeded();
        this._initIpfsGatewaysIfNeeded();
        this._initMemCaches();
        this._inflightFetchManager = new InflightFetchManager({ isDestroyed: () => this.destroyed });

        if (!this.noData) {
            if (!this.pkcRpcClientsOptions)
                // Non-RPC client: honor an explicit dataPath (including an explicit undefined), otherwise default.
                this.dataPath = this.parsedPKCOptions.dataPath =
                    "dataPath" in this.parsedPKCOptions ? this.parsedPKCOptions.dataPath : getDefaultDataPath();
            else if (typeof this.parsedPKCOptions.dataPath === "string")
                // RPC client: keep a caller-supplied dataPath so local operations stay available,
                // but never auto-assign the default location to an RPC-only client.
                this.dataPath = this.parsedPKCOptions.dataPath;
        }
    }

    _initMemCaches() {
        this._memCaches = {
            communityVerificationCache: new LRUCache<string, boolean>({ max: 100 }),
            pageVerificationCache: new LRUCache<string, boolean>({ max: 1000 }),
            commentVerificationCache: new LRUCache<string, boolean>({ max: 5000 }),
            commentUpdateVerificationCache: new LRUCache<string, boolean>({ max: 100_000 }),
            commentIpfs: new LRUCache<string, CommentIpfsType>({ max: 10 }),
            communityForPublishing: new LRUCache({
                max: 100,
                ttl: 600000
            }),
            pageCidToSortTypes: new LRUCache<string, string[]>({ max: 5000 }),
            pagesMaxSize: new LRUCache<string, number>({ max: 50000 }),
            // A verdict here is terminal for as long as it lives: resolveAuthorNamesInBackground skips any
            // entry that is already a boolean, so expiry is the only thing that ever causes a re-resolve.
            // Hence the ttl. Both verdicts are written with a per-instance ttl at the call site: `true` with
            // _nameResolvedTrueTtlMs (the persistent cache's window), `false` with the much shorter
            // _nameResolvedFalseTtlMs. See issue #353.
            nameResolvedCache: new LRUCache<string, boolean>({ max: 5000, ttl: NAME_RESOLVED_TRUE_TTL_MS }),
            // Constructed with a ttl so per-entry ttls are honoured at all: lru-cache only tracks them when
            // the cache was built with one, and the call site overrides it with the per-instance floor.
            nameResolveFailedCache: new LRUCache<string, true>({ max: 5000, ttl: NAME_RESOLVE_FAILED_RETRY_FLOOR_MS })
        };
    }

    private async _initKuboRpcClientsIfNeeded() {
        this.clients.kuboRpcClients = {};
        if (!this.kuboRpcClientsOptions) return;
        for (const clientOptions of this.kuboRpcClientsOptions) {
            const kuboRpcClient = await createKuboRpcClient(clientOptions, this._log);
            this.clients.kuboRpcClients[clientOptions.url!.toString()] = {
                _client: kuboRpcClient,
                _clientOptions: clientOptions,
                peers: kuboRpcClient.swarm.peers,
                url: clientOptions.url!.toString(),
                // each client sends through connections of its own, which would stay open after destroy()
                destroy: async () => kuboRpcClient.close()
            };
        }
    }

    private async _initKuboPubsubClientsIfNeeded() {
        this.clients.pubsubKuboRpcClients = {};
        if (!this.pubsubKuboRpcClientsOptions) return;

        for (const clientOptions of this.pubsubKuboRpcClientsOptions) {
            const kuboRpcClient = await createKuboRpcClient(clientOptions, this._log);
            this.clients.pubsubKuboRpcClients[clientOptions.url!.toString()] = {
                _client: kuboRpcClient,
                _clientOptions: clientOptions,
                peers: async () => {
                    const topics = await kuboRpcClient.pubsub.ls();
                    const topicPeers = flat(await Promise.all(topics.map((topic) => kuboRpcClient.pubsub.peers(topic))));
                    const peers = unique(topicPeers.map((topicPeer) => topicPeer.toString()));
                    return peers;
                },
                url: clientOptions.url!.toString(),
                destroy: async () => kuboRpcClient.close()
            };
        }
    }

    private async _initLibp2pJsClientsIfNeeded() {
        this.clients.libp2pJsClients = {};
        if (!this.libp2pJsClientsOptions) return;
        if (!this.httpRoutersOptions) throw Error("httpRoutersOptions is required for libp2pJsClient");
        // Loaded here (not at the top of the file) so the large helia/libp2p graph is only imported
        // when a libp2p-js node is actually started — RPC-only and gateway consumers never pay it.
        const { createLibp2pJsClientOrUseExistingOne } = await import("../helia/helia-for-pkc.js");
        for (const clientOptions of this.libp2pJsClientsOptions) {
            const heliaNode = await createLibp2pJsClientOrUseExistingOne({
                ...clientOptions,
                httpRoutersOptions: this.httpRoutersOptions,
                // where the persistent blockstore lives on node; undefined (noData, or the browser)
                // falls back to an in-memory blockstore
                dataPath: this.dataPath,
                log: this.logger.child({ namespace: "pkc-js:libp2p-js" })
            });
            this.clients.libp2pJsClients[clientOptions.key] = heliaNode;
        }
    }

    private _initRpcClientsIfNeeded() {
        this.clients.pkcRpcClients = {};
        if (!this.pkcRpcClientsOptions) return;
        for (const rpcUrl of this.pkcRpcClientsOptions)
            this.clients.pkcRpcClients[rpcUrl] = new PKCRpcClient(rpcUrl, this._log.child({ namespace: "rpc-client" }));
    }

    private _initIpfsGatewaysIfNeeded() {
        // If user did not provide ipfsGatewayUrls
        this.clients.ipfsGateways = {};
        if (!this.ipfsGatewayUrls) return;
        for (const gatewayUrl of this.ipfsGatewayUrls) this.clients.ipfsGateways[gatewayUrl] = {};
    }

    private async _setupHttpRoutersWithKuboNodeInBackground() {
        const log = this._log;

        if (this.destroyed) return;

        if (this.httpRoutersOptions?.length && this.kuboRpcClientsOptions?.length && this._canCreateNewLocalCommunity()) {
            // only for node
            const setupPromise = setupKuboHttpRouters(this)
                .then(() => {
                    if (this.destroyed) return;
                    log(
                        "_initHttpRoutersWithIpfsInBackground: Set http router options successfully on all connected ipfs",
                        Object.keys(this.clients.kuboRpcClients)
                    );
                })
                .catch((e: Error) => {
                    if (this.destroyed) return;
                    log.error("_initHttpRoutersWithIpfsInBackground: Failed to set http router options on ipfs nodes due to error", e);
                    this.emit("error", e);
                });

            this._httpRouterSetupPromise = setupPromise;
        }
    }

    // Resolves once the background HTTP-router reconcile has finished. On Node with an embedded Kubo
    // this reconcile may POST /shutdown to the node to force a restart (see
    // setup-kubo-http-routers.ts), so callers that need to talk to a stable Kubo immediately after
    // boot (e.g. RPC auto-start) should await this first to avoid racing the restart window. No-op
    // when there is no router setup in flight.
    async _waitForHttpRoutersSetupToSettle(): Promise<void> {
        if (this._httpRouterSetupPromise) await this._httpRouterSetupPromise;
    }

    async _init() {
        const log = this._log;
        // Construct kubo clients before anything that reads them (Stats, HTTP routers). No-op for RPC
        // clients (kuboRpcClientsOptions is undefined). Async because kubo-rpc-client is dynamic-imported.
        await this._initKuboRpcClientsIfNeeded();
        await this._initKuboPubsubClientsIfNeeded();
        // Init storage
        this._storage = new Storage(this);
        await this._storage.init();

        // Init stats
        this._stats = new Stats({ _storage: this._storage, clients: this.clients });
        // Init clients manager

        // pkc-with-rpc-client will subscribe to communitieschange and settingschange for us
        if (this._canCreateNewLocalCommunity() && !this.pkcRpcClientsOptions) {
            await tryToDeleteCommunitiesThatFailedToBeDeletedBefore(this, log);
            this._communityFsWatchAbort = await monitorCommunitiesDirectory(this);
            await this._waitForCommunitiesToBeDefined();
        } else {
            this.communities = []; // communities = [] on browser
        }

        await this._setupHttpRoutersWithKuboNodeInBackground();
        await this._initLibp2pJsClientsIfNeeded();
        this._clientsManager = new PKCClientsManager(this, this._log.child({ namespace: "clients-manager" }));

        hideClassPrivateProps(this);
    }

    // `abortSignal` unwinds the IPNS wait below immediately instead of blocking for
    // `_timeouts["community-ipns"]`, and rejects with ERR_GET_COMMUNITY_ABORTED (issue #275). It has
    // to be split off before the rest reaches createCommunity(), whose schemas are `.strict()`.
    async getCommunity(getCommunityArgs: GetCommunityArgs) {
        const { abortSignal, ...communityIdentifier } = getCommunityArgs;
        if (!communityIdentifier.address && !communityIdentifier.name && !communityIdentifier.publicKey) {
            throw new Error("At least one of address, name, or publicKey must be provided");
        }
        // Same code as an abort mid-fetch, so callers have one thing to check regardless of when the
        // signal fired, and we skip creating an instance we would only stop again.
        if (abortSignal?.aborted) throw new PKCError("ERR_GET_COMMUNITY_ABORTED", { communityIdentifier, abortReason: abortSignal.reason });
        const community = await this.createCommunity(communityIdentifier, { abortSignal });

        if (typeof community.createdAt === "number") return <RpcLocalCommunity | LocalCommunity>community; // It's a local community, and already has been loaded, no need to wait
        const timeoutMs = this._timeouts["community-ipns"];
        await waitForUpdateInCommunityInstanceWithErrorAndTimeout({ community, timeoutMs, abortSignal });

        return community;
    }

    // `abortSignal` unwinds the CommentIpfs wait below immediately instead of blocking for
    // `_timeouts["comment-ipfs"]`, and rejects with ERR_GET_COMMENT_ABORTED (issue #278). It has to
    // be split off before the rest reaches createComment(), which would otherwise carry the signal
    // onto the instance — the same reason `abortSignal` is a reserved comment field.
    async getComment(getCommentArgs: GetCommentArgs): Promise<Comment> {
        const { abortSignal, ...cidArgs } = getCommentArgs;
        const parsedGetCommentArgs = parseRpcCidParam(cidArgs);
        // Same code as an abort mid-fetch, so callers have one thing to check regardless of when the
        // signal fired, and we skip creating an instance we would only stop again.
        if (abortSignal?.aborted)
            throw new PKCError("ERR_GET_COMMENT_ABORTED", { getCommentArgs: parsedGetCommentArgs, abortReason: abortSignal.reason });
        // getComment is interested in loading CommentIpfs only
        const comment = await this.createComment(parsedGetCommentArgs);

        let lastUpdateError: Error | undefined;

        const errorListener = (err: Error) => (lastUpdateError = err);
        comment.on("error", errorListener);

        // Rejects the race below on abort. Reported as ERR_GET_COMMENT_ABORTED rather than as the
        // timeout, so callers can tell a slow network from a cancellation.
        let abortError: PKCError | undefined;
        let abortReject: ((err: PKCError) => void) | undefined;
        const abortListener = () => {
            abortError = new PKCError("ERR_GET_COMMENT_ABORTED", {
                getCommentArgs: parsedGetCommentArgs,
                abortReason: abortSignal?.reason,
                lastUpdateError
            });
            abortReject?.(abortError);
        };
        const abortPromise = new Promise<never>((_, reject) => {
            abortReject = reject;
        });
        // pTimeout attaches its own handler, but only once we hand it the race below. Give it one up
        // front so an abort landing before that never surfaces as an unhandled rejection.
        void abortPromise.catch(() => {});
        // The signal outlives this call (a caller's long-lived stop signal), so the listener is
        // removed in the `finally` on every outcome. `{ once: true }` alone only detaches it when
        // abort fires, which leaks one listener per call (issues #145, #146).
        abortSignal?.addEventListener("abort", abortListener);

        // The load runs under the comment's stop signal, which the comment.stop() below aborts. So when this call
        // ends without the comment (abort, timeout, failure), its own fetch is cancelled, and a fetch it joined
        // is not fetched again on its behalf once that fetch's owner is stopped.
        comment._createStopAbortController();
        // Look for the community's peers at the same moment as the comment CID (issue #562). The
        // community load is only a way to reach those peers, so it is cancelled on every outcome, and
        // its failure never decides this call's result: it is only reported next to the real error.
        const communityConnectAbortController = new AbortController();
        let communityLoadError: Error | undefined;
        void comment
            ._startParallelCommunityConnect({ abortSignal: communityConnectAbortController.signal })
            .then((error) => (communityLoadError = error));

        const commentTimeout = this._timeouts["comment-ipfs"];
        try {
            await pTimeout(Promise.race([comment._attemptInfintelyToLoadCommentIpfs(), abortPromise]), {
                milliseconds: commentTimeout,
                message:
                    lastUpdateError ||
                    new TimeoutError(`pkc.getComment({cid: ${parsedGetCommentArgs}}) timed out after ${commentTimeout}ms`)
            });
            if (!comment.signature) throw Error("Failed to load CommentIpfs");
            // The loaded comment started resolving its author's name under that signal. That resolve outlives this
            // call: its verdict lands on the comment and in the pkc-wide cache. Detach the signal so the
            // comment.stop() below does not cancel it.
            comment._clearStopAbortController();
            return comment;
        } catch (e) {
            // Abort wins over whatever else the comment happened to emit: the caller cancelled on
            // purpose, so reporting a stale retriable error instead would be misleading.
            const errorToThrow = abortError ?? lastUpdateError ?? e;
            if (communityLoadError) {
                // A PKCError already has details; the plain TimeoutError gets the same shape, so a
                // caller reads error.details.communityLoadError either way.
                if (errorToThrow instanceof PKCError) errorToThrow.details = { ...errorToThrow.details, communityLoadError };
                else if (errorToThrow instanceof Error) Object.assign(errorToThrow, { details: { communityLoadError } });
            }
            throw errorToThrow;
        } finally {
            communityConnectAbortController.abort();
            abortSignal?.removeEventListener("abort", abortListener);
            comment.removeListener("error", errorListener);
            await comment.stop();
        }
    }

    // CommunityList: an immutable, signed IPFS file addressed by CID (docs/protocol/community-lists.md).
    // {signer, ...props} creates a publishable list; {cid} creates one that can update()
    // ---- the challenge and page sort registries (issue #775) ----
    //
    // Each call changes several entries and emits one event with the names that changed, or none when nothing did.
    // The started communities of this instance that use one of those names run their registry sync on the event, and
    // an RPC server tells its clients. Nothing asks the registries between publish cycles: to change what an entry
    // does, register it again (registry-sync.ts says what is noticed without that).

    // Adds challenges, or replaces the ones registered under the same names. A name pkc-js ships a challenge under
    // is taken over for as long as the entry is registered.
    registerChallenges({ challenges }: { challenges: Record<string, ChallengeFileFactoryInput> }): void {
        this._throwIfRegistriesAreNotOfThisInstance();
        this._throwIfNotFactories(challenges);
        const { registry, names } = registerEntries({ registry: this.settings.challenges, entries: challenges });
        this._setRegistry({ kind: "challenges", registry, names });
    }

    // Removes registered challenges. A built-in of the same name is listed again. A name that is not registered, or
    // that is a built-in alone, is left as it is.
    unregisterChallenges({ names }: { names: string[] }): void {
        this._throwIfRegistriesAreNotOfThisInstance();
        const removed = unregisterEntries({ registry: this.settings.challenges, builtIns: pkcJsChallenges, names });
        this._setRegistry({ kind: "challenges", ...removed });
    }

    registerPageSorts({ pageSorts }: { pageSorts: Record<string, PageSortFileFactoryInput> }): void {
        this._throwIfRegistriesAreNotOfThisInstance();
        this._throwIfNotFactories(pageSorts);
        const { registry, names } = registerEntries({ registry: this.settings.pageSorts, entries: pageSorts });
        this._setRegistry({ kind: "pageSorts", registry, names });
    }

    unregisterPageSorts({ names }: { names: string[] }): void {
        this._throwIfRegistriesAreNotOfThisInstance();
        const removed = unregisterEntries({ registry: this.settings.pageSorts, builtIns: pkcJsPageSorts, names });
        this._setRegistry({ kind: "pageSorts", ...removed });
    }

    // The communities of an RPC client run on its server, with the server's registries, and a factory is a function:
    // it cannot be sent there
    private _throwIfRegistriesAreNotOfThisInstance() {
        if (this.pkcRpcClientsOptions) throw new PKCError("ERR_CAN_NOT_CHANGE_REGISTRIES_OF_RPC_CLIENT");
    }

    // An entry is the function a package exports. Anything else (a registry entry passed back in, a module object)
    // would only fail later, wherever the entry is first called: in a community, or in the settings an RPC server
    // sends, which no client would then receive
    //
    // "__proto__" is refused as a name: assigned on a plain object it sets the prototype instead of adding an entry, so
    // it would never be listed, every repeated call would emit a change and unregistering it would do nothing
    private _throwIfNotFactories(entries: Record<string, unknown>) {
        if (Object.keys(entries).includes("__proto__")) throw new PKCError("ERR_REGISTRY_NAME_IS_RESERVED", { names: ["__proto__"] });
        const names = Object.keys(entries).filter((name) => typeof entries[name] !== "function");
        if (names.length > 0) throw new PKCError("ERR_REGISTRY_ENTRY_IS_NOT_A_FACTORY", { names });
    }

    private _setRegistry(
        change:
            | { kind: "challenges"; registry: Registry<ChallengeFileFactoryInput>; names: string[] }
            | { kind: "pageSorts"; registry: Registry<PageSortFileFactoryInput>; names: string[] }
    ) {
        if (change.names.length === 0) return;
        this._settings = Object.freeze(
            change.kind === "challenges"
                ? { ...this._settings, challenges: change.registry }
                : { ...this._settings, pageSorts: change.registry }
        );
        this.emit(change.kind === "challenges" ? "challengeschange" : "pagesortschange", { names: change.names });
    }

    async createCommunityList(options: CreateCommunityListOptions): Promise<CommunityList> {
        if (options && typeof options === "object" && "cid" in options) {
            const parseRes = CreateCommunityListWithCidOptionsSchema.safeParse(options);
            if (!parseRes.success)
                throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_LIST_OPTIONS_SCHEMA", { zodError: parseRes.error, options });
            const communityList = new CommunityList(this);
            communityList._initWithCidOnly(parseRes.data.cid);
            return communityList;
        }
        const parseRes = CreateNewCommunityListOptionsSchema.safeParse(options);
        if (!parseRes.success)
            throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_LIST_OPTIONS_SCHEMA", { zodError: parseRes.error, options });
        const parsedOptions = parseRes.data;
        const signer = await this.createSigner(parsedOptions.signer);
        const cleanedAuthor = cleanWireAuthor(normalizeCreatePublicationAuthor(parsedOptions.author));
        const communityList = new CommunityList(this);
        communityList._initUnsignedProps({
            signer,
            title: parsedOptions.title,
            description: parsedOptions.description,
            author: cleanedAuthor,
            communities: parsedOptions.communities,
            timestamp: typeof parsedOptions.timestamp === "number" ? parsedOptions.timestamp : timestamp(),
            protocolVersion: parsedOptions.protocolVersion || env.PROTOCOL_VERSION
        });
        return communityList;
    }

    // One-shot fetch + verify. Does not wait for the author.nameResolved verdict (same as getComment);
    // the verdict lands in the pkc-wide cache so evented instances pick it up
    async getCommunityList(
        getCommunityListArgs: CreateCommunityListWithCidOptions & { abortSignal?: AbortSignal }
    ): Promise<CommunityList> {
        const { abortSignal, ...cidArgs } = getCommunityListArgs;
        const parseRes = CreateCommunityListWithCidOptionsSchema.safeParse(cidArgs);
        if (!parseRes.success)
            throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_LIST_OPTIONS_SCHEMA", { zodError: parseRes.error, getCommunityListArgs });
        const cid = parseRes.data.cid;
        if (abortSignal?.aborted) throw new PKCError("ERR_GET_COMMUNITY_LIST_ABORTED", { cid, abortReason: abortSignal.reason });
        const communityList = await this.createCommunityList(parseRes.data);

        let lastUpdateError: Error | undefined;
        const errorListener = (err: Error) => (lastUpdateError = err);
        communityList.on("error", errorListener);

        let abortError: PKCError | undefined;
        let abortReject: ((err: PKCError) => void) | undefined;
        const abortListener = () => {
            abortError = new PKCError("ERR_GET_COMMUNITY_LIST_ABORTED", { cid, abortReason: abortSignal?.reason, lastUpdateError });
            abortReject?.(abortError);
        };
        const abortPromise = new Promise<never>((_, reject) => {
            abortReject = reject;
        });
        // pTimeout attaches its own handler, but only once we hand it the race below. Give it one up
        // front so an abort landing before that never surfaces as an unhandled rejection.
        void abortPromise.catch(() => {});
        // The signal outlives this call, so the listener is removed in the `finally` on every outcome
        abortSignal?.addEventListener("abort", abortListener);

        const timeoutMs = this._timeouts["generic-ipfs"];
        const timeoutError = new TimeoutError(`pkc.getCommunityList({cid: ${cid}}) timed out after ${timeoutMs}ms`);
        try {
            await pTimeout(Promise.race([communityList._loadCommunityListIpfsWithRetries(abortSignal), abortPromise]), {
                milliseconds: timeoutMs,
                message: timeoutError
            });
            if (!communityList.signature) throw Error("Failed to load CommunityList");
            communityList._kickOffBackgroundAuthorNameResolution();
            return communityList;
        } catch (e) {
            // Abort wins over whatever the list happened to emit: the caller cancelled on purpose
            if (abortError) throw abortError;
            // A load that rejected did so with its final error (a record error), which beats an earlier
            // transient one. Only a timeout has nothing better to say than the last transient error
            if (e === timeoutError && lastUpdateError) throw lastUpdateError;
            throw e;
        } finally {
            abortSignal?.removeEventListener("abort", abortListener);
            communityList.removeListener("error", errorListener);
            await communityList.stop();
        }
    }

    private async _initMissingFieldsOfPublicationBeforeSigning(
        pubOptions:
            | CreateCommentOptions
            | CreateCommentEditOptions
            | CreateVoteOptions
            | CreateCommentModerationOptions
            | CreateCommunityEditPublicationOptions
    ): Promise<CommentOptionsToSign | VoteOptionsToSign | CommentEditOptionsToSign | CommunityEditPublicationOptionsToSign> {
        throwIfOptionsUseSubplebbitAddress(pubOptions);
        const finalOptions = clone(pubOptions);
        if (!finalOptions.signer) throw Error("User did not provide a signer to create a local publication");
        const normalizedAuthor = normalizeCreatePublicationAuthor(finalOptions.author);
        // Communities reject an author.name that is not in normalized form, the same rule as a community name. Fail
        // here, before signing, rather than at the community after the challenge exchange. Issues #447, #673.
        const authorName = getAuthorNameFromWire(normalizedAuthor);
        const authorNameProblem = authorName && findNameNormalizationProblem({ name: authorName, nameResolvers: this.nameResolvers });
        if (authorNameProblem) throw new PKCError("ERR_AUTHOR_NAME_NOT_NORMALIZED", { authorName, ...authorNameProblem });
        let cleanedAuthor = cleanWireAuthor(normalizedAuthor);
        // Strip empty objects from author — empty {} should not be signed
        if (cleanedAuthor) {
            for (const key of Object.keys(cleanedAuthor)) {
                const val = (cleanedAuthor as Record<string, unknown>)[key];
                if (typeof val === "object" && val !== null && !Array.isArray(val) && Object.keys(val).length === 0)
                    delete (cleanedAuthor as Record<string, unknown>)[key];
            }
            if (isEmpty(cleanedAuthor)) cleanedAuthor = undefined;
        }
        // A client re-crossposting what it read passes comment.crosspost straight back in, and that is
        // the runtime copy, which may carry author.nameResolved. It is about to be signed and hashed
        // into crosspost.cid, so strip it. finalOptions is already a deep clone, so this cannot reach
        // back into the caller's object. Nothing else in the embedded record is normalized: it is a
        // record somebody else signed and its bytes have to survive verbatim.
        if ("crosspost" in finalOptions && finalOptions.crosspost) stripNameResolvedFromCrosspost(finalOptions.crosspost);
        const filledTimestamp = typeof finalOptions.timestamp !== "number" ? timestamp() : finalOptions.timestamp;
        const filledSigner = await this.createSigner(finalOptions.signer);
        const filledProtocolVersion = finalOptions.protocolVersion || env.PROTOCOL_VERSION;

        // Derive communityAddress from communityName or communityPublicKey if not explicitly provided
        // The refinement schema guarantees at least one of these is present
        const communityAddress = (finalOptions.communityAddress || finalOptions.communityName || finalOptions.communityPublicKey)!;

        return {
            ...finalOptions,
            communityAddress,
            timestamp: filledTimestamp,
            signer: filledSigner,
            author: cleanedAuthor,
            protocolVersion: filledProtocolVersion
        };
    }

    private async _createCommentInstanceFromAnotherCommentInstance(options: Comment | CommentWithinRepliesPostsPageJson | CommentJson) {
        const commentInstance = new Comment(this);

        if (options.cid) commentInstance.setCid(options.cid);
        if (options.communityAddress) commentInstance.setCommunityAddress(options.communityAddress);
        if (options.communityPublicKey) commentInstance.communityPublicKey = options.communityPublicKey;
        if (options.communityName) commentInstance.communityName = options.communityName;
        commentInstance._refreshLogTags();
        // Derive communityAddress from communityName/communityPublicKey when not explicitly provided
        if (!commentInstance.communityAddress) {
            const derived = options.communityName || options.communityPublicKey;
            if (derived) commentInstance.setCommunityAddress(derived);
        }
        if (options.raw?.commentUpdate?.cid) commentInstance.setCid(options.raw?.commentUpdate?.cid);
        if ("pubsubMessageToPublish" in options.raw && options.raw.pubsubMessageToPublish && "signer" in options && options.signer)
            commentInstance._initLocalProps({
                comment: options.raw.pubsubMessageToPublish,
                signer: options.signer,
                challengeRequest: options.challengeRequest
            });
        else if ("signer" in options && options.signer) {
            const unsignedOpts = (options.raw as { unsignedPublicationOptions?: CreatePublicationOptions }).unsignedPublicationOptions;
            if (unsignedOpts) {
                const finalOptions = <CommentOptionsToSign>(
                    await this._initMissingFieldsOfPublicationBeforeSigning({ ...unsignedOpts, signer: options.signer })
                );
                commentInstance._initUnsignedLocalProps({
                    unsignedOptions: finalOptions,
                    challengeRequest: options.challengeRequest
                });
                await commentInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
            }
        }
        if (options.raw.comment) commentInstance._initIpfsProps(options.raw.comment);
        // can only get one CommentUpdate
        if ("commentUpdateFromChallengeVerification" in options.raw && options.raw.commentUpdateFromChallengeVerification)
            commentInstance._initCommentUpdateFromChallengeVerificationProps(options.raw.commentUpdateFromChallengeVerification);
        if (options.raw.commentUpdate) commentInstance._initCommentUpdate(options.raw.commentUpdate);
        // nameResolved is strictly runtime — never carry it over when cloning
        if (commentInstance.author?.nameResolved !== undefined) delete commentInstance.author.nameResolved;
        if (commentInstance.crosspost) stripNameResolvedFromCrosspost(commentInstance.crosspost);
        return commentInstance;
    }

    async createComment(
        options:
            | CommentIpfsType
            | CommentPubsubMessagePublication
            | {
                  cid: CommentUpdateType["cid"];
                  communityAddress?: string;
                  communityPublicKey?: string;
                  communityName?: string;
              }
            | MinimumCommentFieldsToFetchPages
            | CreateCommentOptions
            | CommentJson
            | Comment
            | CommentWithinRepliesPostsPageJson
            | CommentIpfsWithCidDefined
    ): Promise<Comment> {
        throwIfOptionsUseSubplebbitAddress(options);
        if ("clients" in options || "raw" in options || "original" in options || options instanceof Comment)
            return this._createCommentInstanceFromAnotherCommentInstance(
                options as Comment | CommentWithinRepliesPostsPageJson | CommentJson
            ); // CommentJson

        const commentInstance = new Comment(this);

        // Derive communityAddress from the various input forms
        const derivedCommunityAddress =
            ("communityAddress" in options && options.communityAddress
                ? parseCommunityAddressWithPKCErrorIfItFails(options.communityAddress as string)
                : undefined) ||
            ("communityName" in options && typeof options.communityName === "string" ? options.communityName : undefined) ||
            ("communityPublicKey" in options && typeof options.communityPublicKey === "string" ? options.communityPublicKey : undefined);

        // Set communityPublicKey and communityName BEFORE setCommunityAddress,
        // because setCommunityAddress propagates these to replies._community
        if ("communityPublicKey" in options && typeof options.communityPublicKey === "string")
            commentInstance.communityPublicKey = options.communityPublicKey;
        else if (derivedCommunityAddress && !isStringDomain(derivedCommunityAddress))
            commentInstance.communityPublicKey = derivedCommunityAddress;

        if ("communityName" in options && typeof options.communityName === "string") commentInstance.communityName = options.communityName;
        else if (derivedCommunityAddress && isStringDomain(derivedCommunityAddress))
            commentInstance.communityName = derivedCommunityAddress;

        if (derivedCommunityAddress) commentInstance.setCommunityAddress(derivedCommunityAddress);

        if ("depth" in options) {
            // Options is CommentIpfs | CommentIpfsWithCidDefined | MinimumCommentFieldsToFetchPages
            if ("cid" in options) commentInstance.setCid(parseCidStringSchemaWithPKCErrorIfItFails(options.cid));
            //@ts-expect-error
            const commentIpfs: CommentIpfsType = omit(options, ["cid"]); // remove cid to make sure if options:CommentIpfsWithCidDefined that cid doesn't become part of comment.raw.comment

            // if it has signature it means it's a full CommentIpfs
            if (!("signature" in options)) Object.assign(commentInstance, options);
            else commentInstance._initIpfsProps(parseCommentIpfsSchemaWithPKCErrorIfItFails(commentIpfs));
            // nameResolved is strictly runtime — never carry it over
            if (commentInstance.author?.nameResolved !== undefined) delete commentInstance.author.nameResolved;
            if (commentInstance.crosspost) stripNameResolvedFromCrosspost(commentInstance.crosspost);
        } else if ("signature" in options) {
            // parsedOptions is CommentPubsubMessage
            const parsedOptions = parseCommentPubsubMessagePublicationWithPKCErrorIfItFails(options);
            commentInstance._initPubsubMessageProps(parsedOptions);
        } else if ("signer" in options) {
            // options is CreateCommentOptions
            const parsedOptions = parseCreateCommentOptionsSchemaWithPKCErrorIfItFails(options);
            // Defer signing to publish() — just fill missing fields and store unsigned options
            const fieldsFilled = <CommentOptionsToSign>await this._initMissingFieldsOfPublicationBeforeSigning(parsedOptions);
            commentInstance._initUnsignedLocalProps({
                unsignedOptions: fieldsFilled,
                challengeRequest: parsedOptions.challengeRequest
            });
            await commentInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        } else if ("cid" in options) {
            // {cid: string, communityAddress?: string}
            commentInstance.setCid(parseCidStringSchemaWithPKCErrorIfItFails(options.cid));
        } else {
            throw Error("Make sure you provided a remote comment props or signer to create a new local comment");
        }
        if (commentInstance.cid) {
            commentInstance._useUpdatePropsFromUpdatingStartedCommunityIfPossible();
            commentInstance._useUpdatePropsFromUpdatingCommentIfPossible();
        }

        return commentInstance;
    }

    _canCreateNewLocalCommunity(): boolean {
        // TODO check if we have a connection to kubo rpc node for IPFS and pubsub
        const isNode = typeof process?.versions?.node !== "undefined";
        return isNode && Boolean(this.dataPath);
    }

    protected async _setCommunityIpfsOnInstanceIfPossible(
        community: RpcRemoteCommunity | RemoteCommunity,
        options: CreateRemoteCommunityOptions | CommunityIpfsType | RemoteCommunityJson | RpcRemoteCommunityJson
    ) {
        await community.initRemoteCommunityPropsNoMerge(options);
        const preservedRuntimeFields = extractCommunityRuntimeFieldsFromParsedPages({
            postsPages: community.posts.pages,
            modQueuePages: community.modQueue.pages
        });
        const reapplyPreservedRuntimeFields = () => {
            if (preservedRuntimeFields) deepMergeRuntimeFields(community, preservedRuntimeFields);
        };

        if ("raw" in options && options.raw.communityIpfs) {
            await community.initCommunityIpfsPropsNoMerge(options.raw.communityIpfs); // we're setting CommunityIpfs
            reapplyPreservedRuntimeFields();
        }

        if ("updateCid" in options && options.updateCid) community.updateCid = options.updateCid;
        if (!community.raw.communityIpfs) {
            // we didn't receive options that we can parse into CommunityIpfs
            // let's try using _updatingCommunities
            await community._setCommunityIpfsPropsFromUpdatingCommunitiesIfPossible();
            if (community.raw.communityIpfs) reapplyPreservedRuntimeFields();
        }

        // last resort to set community ipfs props
        if (!community.raw.communityIpfs) {
            if (options.signature) {
                const resParseCommunityIpfs = CommunityIpfsSchema.loose().safeParse(
                    pick(options, <(keyof CommunityIpfsType)[]>[...options.signature.signedPropertyNames, "signature"])
                );
                if (resParseCommunityIpfs.success) {
                    const cleanedRecord = removeUndefinedValuesRecursively(resParseCommunityIpfs.data); // safe way to replicate JSON.stringify() which is done before adding record to ipfs
                    await community.initCommunityIpfsPropsNoMerge(cleanedRecord);
                    reapplyPreservedRuntimeFields();
                }
            }
        }
    }

    protected async _waitForCommunitiesToBeDefined() {
        // we're just wait until this.communities is either defined, or communitieschange is emitted

        await this._promiseToWaitForFirstCommunitieschangeEvent;
        if (!Array.isArray(this.communities)) throw Error("pkc.communities should be defined after communitieschange event");
    }

    async _awaitCommunitiesToIncludeCommunity(communityAddress: string): Promise<void> {
        const isListed = () => Boolean(findCommunitiesEntry(this.communities, { address: communityAddress }));
        if (isListed()) return;
        else
            await resolveWhenPredicateIsTrue({
                toUpdate: this,
                predicate: isListed,
                eventName: "communitieschange"
            });
    }

    private async _createRemoteCommunityInstance(options: z.infer<typeof CreateRemoteCommunityFunctionArgumentSchema>) {
        const log = this._log;

        log.trace("createRemoteCommunity: Received community options to create a remote community instance:", options);
        const community = new RemoteCommunity(this);
        await this._setCommunityIpfsOnInstanceIfPossible(community, options);

        log.trace(`createRemoteCommunity: Created remote community instance (${community.address})`);
        return community;
    }

    private async _createLocalCommunity(
        options: CreateNewLocalCommunityParsedOptions | CreateInstanceOfLocalOrRemoteCommunityOptions
    ): Promise<LocalCommunity> {
        const log = this._log;
        log.trace("createLocalCommunity: Received community options to create a local community instance:", withoutSignerSecrets(options));

        const canCreateLocalCommunity = this._canCreateNewLocalCommunity();
        if (!canCreateLocalCommunity) throw new PKCError("ERR_CAN_NOT_CREATE_A_LOCAL_COMMUNITY", { pkcOptions: this._userPKCOptions });

        // Loaded here (not at the top of the file) so the local-community -> better-sqlite3 graph is
        // only imported when a local community is actually created — see issue #120.
        const { LocalCommunity, createNewLocalCommunityDb, updateInstancePropsWithStartedCommunityOrDb } = await import(
            "../runtime/node/community/local-community.js"
        );

        const isLocalCommunity = isLocalCommunityAddress(this, options.address); // Community exists already, only pass address so we don't override other props
        const community = new LocalCommunity(this);
        if (isLocalCommunity) {
            // If the community is already created before, then load it with address only. We don't care about other props
            community.setAddress(options.address);
            await updateInstancePropsWithStartedCommunityOrDb(community);
            log.trace(`createLocalCommunity: Created instance of existing local community (${community.address}) with props:`);
            community.emit("update", community);
            return community;
        } else if ("signer" in options) {
            // This is a new community
            const parsedOptions = <CreateNewLocalCommunityParsedOptions>options;
            await community.initNewLocalCommunityPropsNoMerge(parsedOptions); // We're initializing a new local community props here
            // The DB file is the community and its row in the communities registry is written from it, so the file
            // comes first. Its creator lists it, as soon as it is complete: the filesystem events of its writes are
            // not acted on meanwhile (issue #585)
            const doneWritingDbFile = markLocalCommunityDbAsBeingWritten(this, community.address);
            try {
                await createNewLocalCommunityDb(community);
            } finally {
                doneWritingDbFile();
            }
            registerLocalCommunity(this, community.address);
            log.trace(`createLocalCommunity: Created a new local community (${community.address}) with props:`);
            community.emit("update", community);
            await this._awaitCommunitiesToIncludeCommunity(community.address);
            return community;
        } else throw Error("Are you trying to create a local community with no address or signer? This is a critical error");
    }

    private async _createCommunityInstanceFromJsonifiedCommunity(jsonfied: CommunityJson): ReturnType<PKC["createCommunity"]> {
        // jsonfied = JSON.parse(JSON.stringify(communityInstance))
        // should probably exclude internal and instance-exclusive props like states

        if (findCommunitiesEntry(this.communities, { address: jsonfied.address })) return this._createLocalCommunity(jsonfied);
        else return this._createRemoteCommunityInstance(jsonfied);
    }

    // `opts.abortSignal` is a second parameter rather than a key on `options`, because `options` is
    // zod-parsed by `.strict()` schemas that would reject the extra key. It only has teeth on the
    // RPC path, whose local-community branch parks on waits with no timeout (issue #277); here it
    // just refuses to start work the caller has already given up on.
    async createCommunity(
        options: z.infer<typeof CreateCommunityFunctionArgumentsSchema> | CommunityJson = {},
        opts?: { abortSignal?: AbortSignal }
    ): Promise<RemoteCommunity | RpcRemoteCommunity | RpcLocalCommunity | LocalCommunity> {
        const log = this._log;
        throwIfAbortSignalAborted(opts?.abortSignal);
        throwIfOptionsUseRawSubplebbitIpfs(options);
        if ("clients" in options) return this._createCommunityInstanceFromJsonifiedCommunity(<CommunityJson>options);
        const parsedOptions = <z.infer<typeof CreateCommunityFunctionArgumentsSchema>>options;
        log.trace("createCommunity: Received options: ", withoutSignerSecrets(parsedOptions));

        const hasAddress = "address" in parsedOptions && typeof parsedOptions.address === "string";
        const hasName = "name" in parsedOptions && typeof parsedOptions.name === "string";
        const hasPublicKey = "publicKey" in parsedOptions && typeof parsedOptions.publicKey === "string";
        const hasSigner = "signer" in parsedOptions && parsedOptions.signer !== undefined;
        // Delegated community (#234): the caller supplies the anchor's public key and keeps its private
        // half. Which key the caller supplies is the discriminator — a full signer means the node holds
        // the identity key (today's behavior), an anchor public key means the owner does.
        const anchor = (parsedOptions as CreateNewLocalCommunityUserOptions).anchor ?? undefined;
        const hasAnchor = anchor !== undefined;
        // createCommunity casts its options rather than parsing them, so the anchor has to be checked
        // here or an invalid publicKey becomes the community's address and surfaces later as a generic
        // bad-address error, or later still inside peerIdFromString during publishAnchorRecord.
        if (hasAnchor) {
            const parsedAnchor = CommunityAnchorSchema.safeParse(anchor);
            if (!parsedAnchor.success) throw new PKCError("ERR_ANCHOR_PUBLIC_KEY_IS_INVALID", { anchor, zodError: parsedAnchor.error });
        }
        if (hasAnchor && hasSigner) throw new PKCError("ERR_CAN_NOT_CREATE_A_COMMUNITY_WITH_BOTH_SIGNER_AND_ANCHOR", { ...parsedOptions });
        const hasIdentifier = hasAddress || hasName || hasPublicKey; // can identify an existing community
        // A delegated community is keyed by its anchor, so any identifier passed alongside would be
        // silently dropped — {anchor, name: "x.bso"} would create a community addressed by the anchor
        // with the name nowhere. Reject rather than ignore, same as the signer case above.
        if (hasAnchor && hasIdentifier)
            throw new PKCError("ERR_CAN_NOT_CREATE_A_COMMUNITY_WITH_BOTH_ANCHOR_AND_IDENTIFIER", { ...parsedOptions });

        // Derive effective address for local-vs-remote checks
        const effectiveAddress =
            ((parsedOptions as Record<string, unknown>).address as string | undefined) ||
            ((parsedOptions as Record<string, unknown>).name as string | undefined) ||
            ((parsedOptions as Record<string, unknown>).publicKey as string | undefined);

        const communityNameProblem =
            effectiveAddress && findNameNormalizationProblem({ name: effectiveAddress, nameResolvers: this.nameResolvers });
        if (communityNameProblem) throw new PKCError("ERR_COMMUNITY_NAME_NOT_NORMALIZED", { ...parsedOptions, ...communityNameProblem });

        // Creating a community when we're connected to RPC will be handled in pkc-with-rpc-client
        // Code below is for NodeJS and browser using IPFS-P2P/gateway

        const canCreateLocalCommunity = this._canCreateNewLocalCommunity(); // this is true if we're on NodeJS and have a dataPath

        if ((hasSigner || hasAnchor) && !canCreateLocalCommunity)
            throw new PKCError("ERR_CAN_NOT_CREATE_A_LOCAL_COMMUNITY", {
                pkcOptions: this._userPKCOptions,
                isEnvNode: Boolean(process),
                hasDataPath: Boolean(this.dataPath)
            });

        if (!canCreateLocalCommunity) {
            // we're either on browser or on NodeJS with no dataPath
            const parsedRemoteOptions = parseCreateRemoteCommunityFunctionArgumentSchemaWithPKCErrorIfItFails(options);
            return this._createRemoteCommunityInstance(parsedRemoteOptions);
        }

        if (hasAnchor) {
            // Delegated community: generate the minter (Mn/Ms) here and key the community by the anchor,
            // which is the identity every reader resolves. The community is not resolvable until the
            // owner signs the An -> Mn record with As and hands it back (#234).
            // See docs/protocol/delegated-ipns.md.
            const minterSigner = await this.createSigner();
            const localOptions = <CreateNewLocalCommunityParsedOptions>{
                ...parsedOptions,
                signer: minterSigner,
                address: anchor.publicKey
            };
            log(
                `createCommunity: Creating a delegated local community with anchor (${anchor.publicKey}) and minter (${minterSigner.address})`
            );
            return this._createLocalCommunity(localOptions);
        } else if (hasIdentifier && !hasSigner) {
            // community is already created, need to check if it's local or remote
            // Matches the address or the identity key of a community listed under its name
            const localCommunityAddress = findLocalCommunityAddress(this, {
                address: (parsedOptions as Record<string, unknown>).address as string | undefined,
                name: (parsedOptions as Record<string, unknown>).name as string | undefined,
                publicKey: (parsedOptions as Record<string, unknown>).publicKey as string | undefined
            });
            if (localCommunityAddress) return this._createLocalCommunity({ address: localCommunityAddress });
            else {
                const parsedRemoteOptions = parseCreateRemoteCommunityFunctionArgumentSchemaWithPKCErrorIfItFails(options);
                return this._createRemoteCommunityInstance(parsedRemoteOptions);
            }
        } else if (!hasIdentifier && !hasSigner) {
            // no identifier, no signer, create signer and assign address to signer.address
            const signer = await this.createSigner();
            const localOptions = <CreateNewLocalCommunityParsedOptions>{ ...parsedOptions, signer, address: signer.address };
            log(
                `createCommunity: Did not provide CreateCommunityOptions.signer, generated random signer with address (${localOptions.address})`
            );

            return this._createLocalCommunity(localOptions);
        } else if (!hasIdentifier && hasSigner) {
            const signerInput = parsedOptions.signer as { type: "ed25519"; privateKey: string } | undefined;
            const signer = await this.createSigner(signerInput);
            const localOptions = <CreateNewLocalCommunityParsedOptions>{
                ...parsedOptions,
                address: signer.address,
                signer
            };
            return this._createLocalCommunity(localOptions);
        } else if (hasIdentifier && hasSigner)
            return this._createLocalCommunity(parsedOptions as unknown as CreateNewLocalCommunityParsedOptions);
        else throw new PKCError("ERR_CAN_NOT_CREATE_A_LOCAL_COMMUNITY", { parsedOptions });
    }

    async _createVoteInstanceFromJsonfiedVote(jsonfied: VoteJson) {
        const voteInstance = new Vote(this);
        const unsignedOpts = (jsonfied.raw as { unsignedPublicationOptions?: CreatePublicationOptions }).unsignedPublicationOptions;
        if (jsonfied.raw.pubsubMessageToPublish)
            voteInstance._initLocalProps({
                vote: jsonfied.raw.pubsubMessageToPublish,
                signer: jsonfied.signer,
                challengeRequest: jsonfied.challengeRequest
            });
        else if (unsignedOpts && jsonfied.signer) {
            const finalOptions = <VoteOptionsToSign>(
                await this._initMissingFieldsOfPublicationBeforeSigning({ ...unsignedOpts, signer: jsonfied.signer })
            );
            voteInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: jsonfied.challengeRequest
            });
            await voteInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return voteInstance;
    }

    async createVote(options: CreateVoteOptions | VotePubsubMessagePublication | VoteJson): Promise<Vote> {
        throwIfOptionsUseSubplebbitAddress(options);
        if ("clients" in options) return this._createVoteInstanceFromJsonfiedVote(options);
        const voteInstance = new Vote(this);

        if ("signature" in options) {
            const parsedOptions = parseVotePubsubMessagePublicationSchemaWithPKCErrorIfItFails(options);
            voteInstance._initRemoteProps(parsedOptions);
        } else {
            const parsedOptions = parseCreateVoteOptionsSchemaWithPKCErrorIfItFails(options);
            const finalOptions = <VoteOptionsToSign>await this._initMissingFieldsOfPublicationBeforeSigning(parsedOptions);
            voteInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: parsedOptions.challengeRequest
            });
            await voteInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return voteInstance;
    }

    async _createCommentEditInstanceFromJsonfiedCommentEdit(jsonfied: CommentEditTypeJson) {
        const editInstance = new CommentEdit(this);
        const unsignedOpts = (jsonfied.raw as { unsignedPublicationOptions?: CreatePublicationOptions }).unsignedPublicationOptions;
        if (jsonfied.raw.pubsubMessageToPublish)
            editInstance._initLocalProps({
                commentEdit: jsonfied.raw.pubsubMessageToPublish,
                signer: jsonfied.signer,
                challengeRequest: jsonfied.challengeRequest
            });
        else if (unsignedOpts && jsonfied.signer) {
            const finalOptions = <CommentEditOptionsToSign>(
                await this._initMissingFieldsOfPublicationBeforeSigning({ ...unsignedOpts, signer: jsonfied.signer })
            );
            editInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: jsonfied.challengeRequest
            });
            await editInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return editInstance;
    }

    async createCommentEdit(
        options: CreateCommentEditOptions | CommentEditPubsubMessagePublication | CommentEditTypeJson
    ): Promise<CommentEdit> {
        throwIfOptionsUseSubplebbitAddress(options);
        if ("clients" in options) return this._createCommentEditInstanceFromJsonfiedCommentEdit(options);
        const editInstance = new CommentEdit(this);

        if ("signature" in options) {
            const parsedOptions = parseCommentEditPubsubMessagePublicationSchemaWithPKCErrorIfItFails(options);
            editInstance._initPubsubPublicationProps(parsedOptions); // User just wants to instantiate a CommentEdit object, not publish
        } else {
            const parsedOptions = parseCreateCommentEditOptionsSchemaWithPKCErrorIfItFails(options);
            const finalOptions = <CommentEditOptionsToSign>await this._initMissingFieldsOfPublicationBeforeSigning(options);
            editInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: parsedOptions.challengeRequest
            });
            await editInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return editInstance;
    }

    async _createCommentModerationInstanceFromJsonfiedCommentModeration(jsonfied: CommentModerationTypeJson) {
        const modInstance = new CommentModeration(this);
        const unsignedOpts = (jsonfied.raw as { unsignedPublicationOptions?: CreatePublicationOptions }).unsignedPublicationOptions;
        if (jsonfied.raw.pubsubMessageToPublish)
            modInstance._initLocalProps({
                commentModeration: jsonfied.raw.pubsubMessageToPublish,
                signer: jsonfied.signer,
                challengeRequest: jsonfied.challengeRequest
            });
        else if (unsignedOpts && jsonfied.signer) {
            const finalOptions = <CommentModerationOptionsToSign>(
                await this._initMissingFieldsOfPublicationBeforeSigning({ ...unsignedOpts, signer: jsonfied.signer })
            );
            modInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: jsonfied.challengeRequest
            });
            await modInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return modInstance;
    }

    async createCommentModeration(
        options: CreateCommentModerationOptions | CommentModerationPubsubMessagePublication | CommentModerationTypeJson
    ): Promise<CommentModeration> {
        throwIfOptionsUseSubplebbitAddress(options);
        if ("clients" in options) return this._createCommentModerationInstanceFromJsonfiedCommentModeration(options);
        const modInstance = new CommentModeration(this);

        if ("signature" in options) {
            const parsedOptions = parseCommentModerationPubsubMessagePublicationSchemaWithPKCErrorIfItFails(options);
            modInstance._initPubsubPublication(parsedOptions); // User just wants to instantiate a CommentEdit object, not publish
        } else {
            const parsedOptions = parseCreateCommentModerationOptionsSchemaWithPKCErrorIfItFails(options);
            const finalOptions = <CommentModerationOptionsToSign>await this._initMissingFieldsOfPublicationBeforeSigning(parsedOptions);
            modInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: parsedOptions.challengeRequest
            });
            await modInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return modInstance;
    }

    async _createCommunityEditInstanceFromJsonfiedCommunityEdit(jsonfied: CommunityEditJson) {
        const communityEditInstance = new CommunityEdit(this);
        const unsignedOpts = (jsonfied.raw as { unsignedPublicationOptions?: CreatePublicationOptions }).unsignedPublicationOptions;
        if (jsonfied.raw.pubsubMessageToPublish)
            communityEditInstance._initLocalProps({
                communityEdit: jsonfied.raw.pubsubMessageToPublish,
                signer: jsonfied.signer,
                challengeRequest: jsonfied.challengeRequest
            });
        else if (unsignedOpts && jsonfied.signer) {
            const finalOptions = <CommunityEditPublicationOptionsToSign>(
                await this._initMissingFieldsOfPublicationBeforeSigning({ ...unsignedOpts, signer: jsonfied.signer })
            );
            communityEditInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: jsonfied.challengeRequest
            });
            await communityEditInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return communityEditInstance;
    }

    async createCommunityEdit(
        options: CreateCommunityEditPublicationOptions | CommunityEditPubsubMessagePublication | CommunityEditJson
    ): Promise<CommunityEdit> {
        throwIfOptionsUseSubplebbitAddress(options);
        if ("clients" in options) return this._createCommunityEditInstanceFromJsonfiedCommunityEdit(options);
        const communityEditInstance = new CommunityEdit(this);

        if ("signature" in options) {
            const parsedOptions = parseCommunityEditPubsubMessagePublicationSchemaWithPKCErrorIfItFails(options);
            communityEditInstance._initRemoteProps(parsedOptions);
        } else {
            const parsedOptions = parseCreateCommunityEditPublicationOptionsSchemaWithPKCErrorIfItFails(options);
            const finalOptions = <CommunityEditPublicationOptionsToSign>(
                await this._initMissingFieldsOfPublicationBeforeSigning(parsedOptions)
            );
            communityEditInstance._initUnsignedLocalProps({
                unsignedOptions: finalOptions,
                challengeRequest: parsedOptions.challengeRequest
            });
            await communityEditInstance._signPublicationWithKnownCommunityFieldsIfAvailable();
        }
        return communityEditInstance;
    }

    createSigner(createSignerOptions?: CreateSignerOptions) {
        return createSigner(createSignerOptions);
    }

    async fetchCid(fetchCidArgs: CidRpcParam): Promise<RpcFetchCidResult> {
        // pkc-with-rpc-client will handle if user is connected to rpc client

        const parsedArgs = parseRpcCidParam(fetchCidArgs);
        const content = await this._clientsManager.fetchCid(parsedArgs.cid);
        return { content };
    }

    // Used to pre-subscribe so publishing on pubsub would be faster
    // The captured log entries of this instance's root (pkc.logger), filtered by the query, or, with `rpcUrl`, of that
    // RPC server's root through its getLogs method (issue #493; README "Logs"). `rpcUrl` must be one of this
    // instance's pkcRpcClientsOptions, compared as an exact string, so a URL is never normalized into a server the
    // caller did not configure. The query is parsed with the same schema the server uses, so an invalid regex throws
    // ERR_INVALID_LOG_QUERY here before anything is sent or scanned.
    async getLogs(args: GetLogsQuery & { rpcUrl?: string } = {}): Promise<LogQueryResult> {
        const { rpcUrl, ...query } = args;
        if (rpcUrl !== undefined) {
            const rpcClient = this.pkcRpcClientsOptions?.includes(rpcUrl) ? this.clients.pkcRpcClients[rpcUrl] : undefined;
            if (!rpcClient)
                throw new PKCError("ERR_PKC_NOT_CONNECTED_TO_RPC", { rpcUrl, pkcRpcClientsOptions: this.pkcRpcClientsOptions ?? [] });
            return rpcClient.getLogs(query);
        }
        const parsedQuery = parseLogQueryWithPKCErrorIfItFails(query);
        try {
            return this.logger.getLogs(parsedQuery);
        } catch (e) {
            if (e instanceof InvalidLogQueryError) throw new PKCError("ERR_INVALID_LOG_QUERY", { query: parsedQuery, error: e });
            throw e;
        }
    }

    async pubsubSubscribe(pubsubTopic: string) {
        const parsedTopic = PubsubTopicSchema.parse(pubsubTopic);
        if (this._pubsubSubscriptions[parsedTopic]) return;
        const handler = () => {};
        await this._clientsManager.pubsubSubscribe(parsedTopic, handler);
        this._pubsubSubscriptions[parsedTopic] = handler;
    }

    async pubsubUnsubscribe(pubsubTopic: string) {
        const parsedTopic = PubsubTopicSchema.parse(pubsubTopic);
        if (!this._pubsubSubscriptions[parsedTopic]) return;
        await this._clientsManager.pubsubUnsubscribe(parsedTopic, this._pubsubSubscriptions[parsedTopic]);
        delete this._pubsubSubscriptions[parsedTopic];
    }

    async resolveAuthorName(resolveAuthorNameArgs: AuthorNameRpcParam) {
        const parsedArgs = parseRpcAuthorNameParam(resolveAuthorNameArgs);
        const res = await this._clientsManager.resolveAuthorNameIfNeeded({
            authorName: parsedArgs.name,
            cache: parsedArgs.cache,
            abortSignal: AbortSignal.timeout(this._timeouts["resolve-author-name"])
        });
        return res;
    }

    async validateComment(comment: Comment | PageTypeJson["comments"][number], opts?: { validateReplies?: boolean }) {
        const commentIpfs = comment.raw.comment;
        const commentUpdate = comment.raw.commentUpdate;
        const commentCid = comment.cid;
        const postCid: string | undefined = comment.postCid;
        if (!commentCid) throw new PKCError("ERR_COMMENT_MISSING_CID", { comment, commentCid });
        if (!commentIpfs) throw new PKCError("ERR_COMMENT_MISSING_IPFS", { comment, commentIpfs });
        if (!commentUpdate) throw new PKCError("ERR_COMMENT_MISSING_UPDATE", { comment, commentUpdate });
        if (!postCid) throw new PKCError("ERR_COMMENT_MISSING_POST_CID", { comment, postCid }); // postCid should always be defined if you have CommentIpfs

        const commentIpfsVerificationOpts = {
            comment: commentIpfs,
            resolveAuthorNames: this.resolveAuthorNames,
            clientsManager: this._clientsManager,
            calculatedCommentCid: commentCid
        };
        const commentIpfsValidity = await verifyCommentIpfs(commentIpfsVerificationOpts);
        if (!commentIpfsValidity.valid)
            throw new PKCError("ERR_INVALID_COMMENT_IPFS", {
                commentIpfsVerificationOpts,
                commentIpfsValidity
            });

        const updatingCommunity = findUpdatingCommunity(this, { name: comment.communityName, publicKey: comment.communityPublicKey });
        const communityIpfs = updatingCommunity?.raw?.communityIpfs;
        const community = communityIpfs
            ? { publicKey: updatingCommunity!.publicKey, name: updatingCommunity!.name, signature: communityIpfs.signature }
            : { publicKey: comment.communityPublicKey, name: comment.communityName };
        const commentUpdateVerificationOpts = {
            update: commentUpdate,
            resolveAuthorNames: this.resolveAuthorNames,
            clientsManager: this._clientsManager,
            community,
            validatePages: typeof opts?.validateReplies === "boolean" ? opts.validateReplies : this.validatePages,
            comment: { ...commentIpfs, cid: commentCid, postCid },
            validateUpdateSignature: true,
            log: this._log
        };
        const commentUpdateValidity = await verifyCommentUpdate(commentUpdateVerificationOpts);
        if (!commentUpdateValidity.valid)
            throw new PKCError("ERR_INVALID_COMMENT_UPDATE", {
                commentUpdateVerificationOpts,
                commentUpdateValidity
            });
    }

    async _createStorageLRU(opts: Omit<LRUStorageConstructor, "pkc">) {
        // should add the storage LRU to an array, so we can destroy all of them on pkc.destroy
        if (!this._storageLRUs[opts.cacheName]) {
            this._storageLRUs[opts.cacheName] = new LRUStorage({ ...opts, pkc: this });
            await this._storageLRUs[opts.cacheName].init();
        }
        return this._storageLRUs[opts.cacheName];
    }

    _getDestroyAbortSignal(): AbortSignal {
        if (!this._destroyAbortController) {
            this._destroyAbortController = new AbortController();
            // destroy() aborts with `?.`, so nothing happens there if no caller had asked for the
            // signal yet. Without this, the first caller to ask afterwards is handed a live signal
            // for a pkc that is already torn down, and waits on it forever (issue #277).
            if (this.destroyed) this._destroyAbortController.abort(new PKCError("ERR_PKC_IS_DESTROYED"));
        }
        return this._destroyAbortController.signal;
    }

    // Folds teardown into a caller's signal, so work nobody explicitly cancelled still stops when the
    // pkc is destroyed. Returns the destroy signal untouched when there is nothing to combine. Linked with
    // listeners rather than AbortSignal.any(), which on Node 20/22 retains memory per call for as long as
    // the destroy signal lives (#502), so the caller must dispose() once its operation settles.
    _combineWithDestroyAbortSignal(abortSignal?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
        const linked = linkAbortSignals([abortSignal, this._getDestroyAbortSignal()]);
        return { signal: linked.signal!, dispose: linked.dispose };
    }

    async _cancelExports(reason: { code: string; message: string }): Promise<void> {
        await Promise.all([...this._runningExports.values()].map((cancel) => cancel(reason)));
    }

    async destroy() {
        const log = this._log;
        if (this.destroyed) return;
        this.destroyed = true;
        // Fire destroy signal first so any in-flight fetches (e.g. getPage) reject immediately
        // and don't block the sequential stop() awaits below.
        this._destroyAbortController?.abort(new PKCError("ERR_PKC_IS_DESTROYED"));
        // Clean up connections

        // Abort in-flight community exports before stopping — leaving them running would race
        // the dbHandler / RPC teardown and leak .partial files. See EXPORT_COMMUNITY_SPEC.md.
        await this._cancelExports({
            code: "ERR_EXPORT_CANCELLED",
            message: "Export was cancelled because the PKC instance it ran on was destroyed"
        });

        // Stop publications before comments and communities: a publication left mid-exchange keeps
        // the challenge running and fires background community refreshes, which would re-create the
        // very instances we are about to stop (issue #270).
        await Promise.all(
            [...this._publishingPublications].map((publication) =>
                publication.stop().catch((e) => log.error("destroy: Error stopping publication during destroy", e))
            )
        );
        this._publishingPublications.clear();

        // One comment or community failing to stop must not leave the rest running (#695)
        for (const comment of listUpdatingComments(this))
            await comment.stop().catch((e) => log.error("destroy: Error stopping updating comment during destroy", e));

        for (const communityList of [...this._updatingCommunityLists])
            await communityList.stop().catch((e) => log.error("destroy: Error stopping CommunityList during destroy", e));
        this._updatingCommunityLists.clear();

        for (const community of listUpdatingCommunities(this))
            await community.stop().catch((e) => log.error("destroy: Error stopping updating community during destroy", e));

        await Promise.all(listStartedCommunities(this).map((community) => community.stop()));

        if (this._communityFsWatchAbort) this._communityFsWatchAbort.abort();

        if (this._httpRouterSetupPromise) {
            await this._httpRouterSetupPromise;
            this._httpRouterSetupPromise = undefined;
        }
        await this._storage.destroy();
        for (const storage of Object.values(this._storageLRUs)) await storage.destroy();
        Object.values(this._memCaches).forEach((cache) => cache.clear());

        if (Object.keys(this._pubsubSubscriptions).length > 0) {
            for (const client of Object.values(this.clients.pubsubKuboRpcClients)) {
                try {
                    const subscribedPubsubTopics = await client._client.pubsub.ls();
                    for (const topic of subscribedPubsubTopics) {
                        await client._client.pubsub.unsubscribe(topic);
                    }
                } catch (e) {
                    log.error("destroy: Error unsubscribing from pubsub topics", e);
                }
            }
        }

        const kuboClients = [...Object.values(this.clients.kuboRpcClients), ...Object.values(this.clients.pubsubKuboRpcClients)];

        await Promise.all(kuboClients.map(async (client) => client.destroy()));

        await Promise.all(Object.values(this.clients.libp2pJsClients).map((client) => client.heliaWithKuboRpcClientFunctions.stop()));

        await Promise.all(Object.values(this.clients.pkcRpcClients).map((client) => client.destroy()));

        if (this.nameResolvers) {
            // a resolver logs its teardown under the same name-resolver:<key> logger its resolve() calls are children of
            // (issue #625), so one DEBUG pattern catches both
            await Promise.all(
                this.nameResolvers.map((resolver) => resolver.destroy?.({ log: this._clientsManager._nameResolverLog(resolver.key) }))
            );
        }

        // Get all methods on the instance and override them to throw errors if used after destruction
        Object.getOwnPropertyNames(Object.getPrototypeOf(this))
            .filter((prop) => typeof (this as any)[prop] === "function")
            .forEach((method) => {
                (this as any)[method] = () => {
                    throw new PKCError("ERR_PKC_IS_DESTROYED");
                };
            });
        log("destroy: Destroyed pkc instance");
    }
}

// A community instance serialized before the rename kept its record under raw.subplebbitIpfs. Refused before
// createCommunity picks the local or the remote path, so every serialized instance is checked (issue #669)
export function throwIfOptionsUseRawSubplebbitIpfs(options: object) {
    const raw = "raw" in options ? options.raw : undefined;
    if (raw && typeof raw === "object" && "subplebbitIpfs" in raw)
        throw new PKCError("ERR_CREATE_COMMUNITY_OPTIONS_USE_REMOVED_RAW_SUBPLEBBIT_IPFS", { useInstead: "raw.communityIpfs" });
}

// `subplebbitAddress` named a publication's community before the rename. It is refused by name, so the caller is told
// what to pass instead of getting a publication with no community (issue #669)
function throwIfOptionsUseSubplebbitAddress(options: object) {
    if ("subplebbitAddress" in options)
        throw new PKCError("ERR_CREATE_OPTIONS_USE_REMOVED_SUBPLEBBIT_ADDRESS", {
            subplebbitAddress: options.subplebbitAddress,
            useInstead: ["communityAddress", "communityPublicKey", "communityName"]
        });
}
