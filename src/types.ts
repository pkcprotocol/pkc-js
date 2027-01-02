import type { create as CreateIpfsClient, Options as IpfsHttpClientOptions } from "@pkcprotocol/kubo-rpc-client";
import type Publication from "./publications/publication.js";
import type { PKCError } from "./pkc-error.js";
import type { PKC } from "./pkc/pkc.js";
import {
    AuthorAvatarNftSchema,
    AuthorPubsubSchema,
    AuthorWithOptionalCommentUpdateSchema,
    CreatePublicationUserOptionsSchema,
    ProtocolVersionSchema
} from "./schema/schema.js";
import { z } from "zod";

import type { DecryptedChallengeRequestPublication } from "./pubsub-messages/types.js";
import { ChainTickerSchema, NameResolverSchema, PKCParsedOptionsSchema, PKCUserOptionsSchema } from "./schema.js";
import PKCRpcClient from "./clients/rpc-client/pkc-rpc-client.js";
import type { PKCWsServerSettingsSerialized } from "./rpc/src/types.js";
import { LRUCache } from "./lru-cache.js";
import type { CommunityIpfsType } from "./community/types.js";
import type { PageIpfs } from "./pages/types.js";
import type { CommentIpfsType } from "./publications/comment/types.js";
import type { CidRpcParam, PKCCommunitiesEntry } from "./clients/rpc-client/types.js";

export type ProtocolVersion = z.infer<typeof ProtocolVersionSchema>;
export type ChainTicker = z.infer<typeof ChainTickerSchema>;
export type NameResolver = z.infer<typeof NameResolverSchema>;

export type InputPKCOptions = z.input<typeof PKCUserOptionsSchema>;
export type ParsedPKCOptions = z.output<typeof PKCParsedOptionsSchema>;

export type GetCommunityArgs = {
    address?: string;
    name?: CommunityIpfsType["name"];
    publicKey?: string;
    // Cancels the IPNS wait instead of blocking for _timeouts["community-ipns"]. Stripped before the
    // rest is forwarded to createCommunity(), whose schemas are .strict() (issue #275).
    abortSignal?: AbortSignal;
};

// `abortSignal` cancels the CommentIpfs wait instead of blocking for _timeouts["comment-ipfs"].
// Stripped before the rest reaches createComment(), whose schemas would otherwise carry it onto the
// instance (issue #278). The rest of the shape is CidRpcParam, which is `.loose()`.
export type GetCommentArgs = CidRpcParam & {
    abortSignal?: AbortSignal;
};

export type AuthorPubsubType = z.infer<typeof AuthorPubsubSchema>;

export type AuthorTypeWithCommentUpdate = z.infer<typeof AuthorWithOptionalCommentUpdateSchema>;

export type RuntimeAuthorType = AuthorPubsubType & { address: string; publicKey: string };

export type RuntimeAuthorWithCommentUpdateType = AuthorTypeWithCommentUpdate & {
    address: string;
    publicKey: string;
    nameResolved?: boolean;
};

// creating a new local publication
export type CreatePublicationOptions = z.infer<typeof CreatePublicationUserOptionsSchema>;

//*********************
//* "Edit" publications
//*********************

export type Nft = z.infer<typeof AuthorAvatarNftSchema>;

export type AuthorPubsubJsonType = RuntimeAuthorType & { shortAddress: string };

export type AuthorWithOptionalCommentUpdateJson = RuntimeAuthorWithCommentUpdateType & { shortAddress: string };

export type PublicationTypeName = keyof DecryptedChallengeRequestPublication; // Publications published by authors over pubsub, not communities

export type NativeFunctions = {
    fetch: typeof fetch;
};

// Event emitter declaration

export interface PKCEvents {
    error: (error: PKCError | Error) => void;
    communitieschange: (event: { communities: PKCCommunitiesEntry[] }) => void;
    settingschange: (newSettings: ParsedPKCOptions) => void;
    // The keys of pkc.settings.challenges / pkc.settings.pageSorts whose entry was added, replaced or removed
    // (issue #775). On an RPC client: the registries of its server
    challengeschange: (event: { names: string[] }) => void;
    pagesortschange: (event: { names: string[] }) => void;
}

export interface PKCRpcClientEvents {
    statechange: (state: PKCRpcClient["state"]) => void;
    error: (error: PKCError | Error) => void;
    communitieschange: (event: { communities: PKCCommunitiesEntry[] }) => void;
    settingschange: (newSettings: PKCWsServerSettingsSerialized) => void;
    challengeschange: (event: { names: string[] }) => void;
    pagesortschange: (event: { names: string[] }) => void;
}

export interface GenericClientEvents<T extends string> {
    statechange: (state: T) => void;
}

// PKC types here

export interface IpfsStats {
    totalIn: number; // IPFS stats https://docs.ipfs.tech/reference/kubo/rpc/#api-v0-stats-bw
    totalOut: number;
    rateIn: number;
    rateOut: number;
    succeededIpfsCount: number;
    failedIpfsCount: number;
    succeededIpfsAverageTime: number;
    succeededIpfsMedianTime: number;
    succeededIpnsCount: number;
    failedIpnsCount: number;
    succeededIpnsAverageTime: number;
    succeededIpnsMedianTime: number;
}

export interface IpfsCommunityStats {
    stats: IpfsStats;
    sessionStats: IpfsStats; // session means in the last 1h
}

export interface PubsubStats {
    totalIn: number; // IPFS stats https://docs.ipfs.tech/reference/kubo/rpc/#api-v0-stats-bw
    totalOut: number;
    rateIn: number;
    rateOut: number;
    succeededChallengeRequestMessageCount: number;
    failedChallengeRequestMessageCount: number;
    succeededChallengeRequestMessageAverageTime: number;
    succeededChallengeRequestMessageMedianTime: number;
    succeededChallengeAnswerMessageCount: number;
    failedChallengeAnswerMessageCount: number;
    succeededChallengeAnswerMessageAverageTime: number;
    succeededChallengeAnswerMessageMedianTime: number;
}

export interface PubsubCommunityStats {
    stats: PubsubStats;
    sessionStats: PubsubStats; // session means in the last 1h
}

export interface KuboRpcClient {
    peers: () => ReturnType<KuboRpcClient["_client"]["swarm"]["peers"]>; // https://docs.ipfs.tech/reference/kubo/rpc/#api-v0-swarm-peers
    stats?: undefined; // Should be defined, will change later
    sessionStats?: undefined; // Should be defined, will change later
    communityStats?: undefined; // Should be defined, will change later
    _client: ReturnType<typeof CreateIpfsClient>; // Private API, shouldn't be used by consumers
    url: string;
    _clientOptions: IpfsHttpClientOptions;
    destroy: () => Promise<void>;
}

export type PubsubSubscriptionHandler = Extract<Parameters<KuboRpcClient["_client"]["pubsub"]["subscribe"]>[1], Function>;
export type IpfsHttpClientPubsubMessage = Parameters<PubsubSubscriptionHandler>["0"];
export interface PubsubClient {
    peers: () => Promise<string[]>; // IPFS peers https://docs.ipfs.tech/reference/kubo/rpc/#api-v0-pubsub-peers
    stats?: undefined; // Should be defined, will change later
    sessionStats?: undefined; // Should be defined, will change later
    communityStats?: undefined; // Should be defined, will change later
    _client: Pick<KuboRpcClient["_client"], "pubsub">; // Private API, shouldn't be used by consumers
    _clientOptions: KuboRpcClient["_clientOptions"];
    url: string;
    destroy: () => Promise<void>;
}

export interface GatewayClient {
    stats?: IpfsStats; // Should be defined, will change later
    sessionStats?: IpfsStats; // Should be defined, will change later. session means in the last 1h
    communityStats?: { [communityAddress: string]: IpfsCommunityStats }; // Should be defined, will change later
}

// Storage interface, will be used to set up storage cache using localforage (for browser) or key-v SQLite (Node)
export interface StorageInterface {
    init: () => Promise<void>;
    getItem: (key: string) => Promise<any | undefined>;
    setItem: (key: string, value: any) => Promise<void>;
    removeItem: (key: string | string[]) => Promise<boolean>;
    clear: () => Promise<void>;
    destroy: () => Promise<void>;
}

type LRUStorageCacheNames =
    | "pkcjs_lrustorage_postTimestamp"
    | "pkcjs_lrustorage_commentPostUpdatesParentsPath"
    | "pkcjs_lrustorage_nameResolutions";

export interface LRUStorageConstructor {
    maxItems: number; // Will start evicting after this number of items is stored
    cacheName: LRUStorageCacheNames | string; // The cache name will be used as the name of the table in sqlite. For browser it will be used as the name of the local forage instance
    pkc: Pick<PKC, "dataPath" | "noData">;
}

export interface LRUStorageInterface {
    init: () => Promise<void>;
    getItem: (key: string) => Promise<any | undefined>;
    setItem: (key: string, value: any) => Promise<void>;
    removeItem: (key: string) => Promise<boolean>;
    clear: () => Promise<void>;
    keys: () => Promise<string[]>;
    destroy: () => Promise<void>;
}

// Util function of types here

type OmitUnderscoreProps<T> = Omit<T, `_${string}`>;
type ExcludeMethods<T> = { [K in keyof T as T[K] extends Function ? never : K]: T[K] };

export type JsonOfClass<T> = ExcludeMethods<OmitUnderscoreProps<T>>;

export type ResultOfFetchingCommunity = { community: CommunityIpfsType; cid: string } | undefined;

export type PKCMemCaches = {
    communityVerificationCache: LRUCache<string, boolean>;
    pageVerificationCache: LRUCache<string, boolean>;
    commentVerificationCache: LRUCache<string, boolean>;
    commentUpdateVerificationCache: LRUCache<string, boolean>;
    commentIpfs: LRUCache<string, CommentIpfsType>;
    communityForPublishing: LRUCache<string, NonNullable<Publication["_community"]>>;
    pageCidToSortTypes: LRUCache<NonNullable<PageIpfs["nextCid"]>, string[]>; // page cid => sort types
    pagesMaxSize: LRUCache<NonNullable<PageIpfs["nextCid"]>, number>; // page cid => max file size (number of bytes )
    nameResolvedCache: LRUCache<string, boolean>; // key: sha256(domain + signaturePublicKey), value: true|false
    // Same key as nameResolvedCache. Presence means the last background resolve for that author finished
    // without learning anything, so callers leave it alone until the entry expires. Entries carry no value
    // beyond their own existence, and expire on their own, which is what bounds this cache. See issue #353.
    nameResolveFailedCache: LRUCache<string, true>;
};
