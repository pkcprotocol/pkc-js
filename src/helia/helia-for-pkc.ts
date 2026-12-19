import { createHeliaLight } from "helia";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { libp2pDefaults, withLibp2p } from "@helia/libp2p";
import { withBitswap } from "@helia/bitswap";
import { ipns } from "@helia/ipns";
import { unmarshalIPNSRecord, multihashToIPNSRoutingKey } from "ipns";
import { ipnsSelector } from "ipns/selector";
import { equals as uint8ArrayEquals } from "uint8arrays/equals";
import type { IPNSRecord } from "ipns";
import { ipnsValidator } from "ipns/validator";
import { gossipsub } from "@libp2p/gossipsub";
import { identify } from "@libp2p/identify";
import extraLibp2pTransports from "../runtime/node/libp2p-extra-transports.js";
import { installWebTransportCloseShim } from "../runtime/node/webtransport-close-shim.js";
import { CID } from "multiformats/cid";
import { sha512 } from "multiformats/hashes/sha2";
import { peerIdFromString } from "@libp2p/peer-id";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { createBlockstoreForLibp2pJsClient } from "../runtime/node/blockstore.js";
import {
    createHeliaHostStorage,
    readForeignIpnsRecord,
    readHostIpnsRecord,
    type HeliaHostStorage
} from "../runtime/node/helia-host/host-storage.js";
import { afterAutoTlsNodeStarted, autoTlsIsWanted, autoTlsLibp2pOptions } from "../runtime/node/helia-host/auto-tls.js";
import { TieredBlockstore } from "./tiered-blockstore.js";
import { LruBlockstore } from "./lru-blockstore.js";
import { delegatedRoutingV1HttpApiClientContentRouting } from "@pkcprotocol/delegated-routing-v1-http-api-client";
import { NotFoundError, type AbortOptions, type Connection } from "@libp2p/interface";
import { unixfs } from "@helia/unixfs";
import { fetch as libp2pFetch } from "@libp2p/fetch";
import { pubSubIPNSRouting as createIpnsPubusubRouter } from "@helia/ipns";
import type { AddResult, NameResolveOptions as KuboNameResolveOptions } from "@pkcprotocol/kubo-rpc-client";
import type { IpfsHttpClientPubsubMessage, ParsedPKCOptions } from "../types.js";

import { EventEmitter } from "events";
import type { HeliaWithLibp2pPubsub, IpnsPushChannelState, IpnsRecordArrivalListener } from "./types.js";
import { PKCError } from "../pkc-error.js";
import { Libp2pJsClient } from "./libp2pjsClient.js";
import { HostedTopics } from "./hosted-topics.js";
import {
    BITSWAP_SESSION_STALLED_GET_FAILOVER_MS,
    cacheIpnsRecordInPubsubLocalStore,
    newestHeldForeignIpnsRecord,
    readFreshCachedIpnsRecordFromPubsubLocalStore,
    connectToPubsubPeers,
    directFetchIpnsRecordFromProviders,
    fetchBlockWithStalledSessionFailover,
    getHeliaDebugContext,
    REACHABILITY_DOCS_URL,
    selectBitswapSessionSeedPeers,
    summarizeProviderReachability
} from "./util.js";
import type { IpnsPubsubLocalStore, ProviderReachability } from "./util.js";
import { createDefaultDialTransportGater } from "./dial-transport-filter.js";
import { pkcDialAddressSorter } from "./dial-address-sorter.js";
import { binaryKeyToPubsubTopic, ipnsNameToIpnsOverPubsubTopic, pubsubTopicToDhtKeyCid } from "../util.js";

// How many topic subscriptions of ONE peer the gossipsub of a libp2p-js client keeps track of, as a memory budget:
// each topic costs its length plus about 1 KiB, so 8 MiB is roughly 8000 topics. Subscriptions past the budget are
// ignored without an error, and that peer is then never chosen as a recipient for those topics. gossipsub's own
// default is 1 MiB (about 1000 topics), which a node hosting or seeding a few hundred communities already exceeds:
// every community has a pubsub topic and an IPNS record topic (issue #602). The limit is applied by the node that
// receives the subscriptions, so only this default helps a peer with many topics; an app that connects to peers with
// more than this passes its own gossipsub({ maxTopicBytesPerPeer, decodeRpcLimits }) as libp2pOptions.services.pubsub.
export const GOSSIPSUB_MAX_TOPIC_BYTES_PER_PEER = 8 * 1024 * 1024;

// gossipsub also caps how many subscriptions ONE message may carry, and a message over the cap is rejected whole, not
// trimmed. A peer announces all its topics in a single message when we connect, so with gossipsub's default cap of 5000
// a peer subscribed to 5001 topics is known for none of them, which is far worse than the budget above running out.
// Set well above what the budget admits (at most 8192 topics), so the budget, which degrades one topic at a time, is
// always the limit that is reached first. The message's size in bytes is bounded separately by gossipsub.
export const GOSSIPSUB_MAX_SUBSCRIPTIONS_PER_MESSAGE = 65536;

// decodeRpcLimits replaces gossipsub's defaults as a whole, and the package does not export them: the other fields
// are its defaults as of @libp2p/gossipsub 17.2.1 (dist/src/message/decodeRpc.js). Re-check them when upgrading.
const GOSSIPSUB_DECODE_RPC_LIMITS = {
    maxSubscriptions: GOSSIPSUB_MAX_SUBSCRIPTIONS_PER_MESSAGE,
    maxMessages: 5000,
    maxIhaveMessageIDs: 5000,
    maxIwantMessageIDs: 5000,
    maxControlMessages: 5000,
    maxIdontwantMessageIDs: 512,
    maxPeerInfos: 16
};

const libp2pJsClients: Partial<Record<string, Libp2pJsClient>> = {}; // key => pkc.clients.libp2pJsClients[key]
const creatingLibp2pJsClients: Partial<Record<string, Promise<Libp2pJsClient>>> = {};

// ipfs-unixfs-exporter accepts a CID object only from its own multiformats copy (it checks `instanceof CID`), and a
// consumer's install can hold a second copy next to ours: our exact pin gets its own copy once a newer 14.x ships, and
// a Yarn lockfile keeps two until `yarn dedupe`. A CID string is parsed by the exporter's own copy, so unixfs cat/stat
// get the root that way. Upstream: ipfs/js-ipfs-unixfs#506. Covered by test/node/helia/two-multiformats-copies.test.ts.
type UnixfsRoot = Parameters<ReturnType<typeof unixfs>["cat"]>[0];
const asUnixfsRoot = (rootCidString: string): UnixfsRoot => rootCidString as unknown as UnixfsRoot;

// TODO need to call ipnsRouter.cancel when our community stops updating
// TODO we may need to remove libp2pJsClients and creatingLibp2pJsClients, I actually don't think they're needed

// Issue #218: the delegated-routing client defaults to concurrentRequests: 4 per router, an
// internal queue that serialized parallel provider lookups — profiling a production-like load
// (65 communities updating in parallel) measured that queueing as ~65% of the median load time
// while the routers themselves answered in <500ms. 32 is the benchmark-validated value: it
// collapsed the lookup phase to a flat ~2.5s for every community with no router-side strain
// (total request volume per burst is unchanged; only burstiness increases).
const DELEGATED_ROUTING_CONCURRENT_REQUESTS = 32;

// Issue #439: in browsers the client caches every lookup in this Cache API cache (default cacheTTL
// 5 minutes). It never sweeps entries that are not looked up again, and our lookups are almost all
// for CIDs that change with every record, so the cache only grows (10k+ entries stalled Safari's
// first Cache API operation, and every service-worker fetch behind it, for seconds). The client also
// awaits cache.put() before returning a response, which reads the whole ndjson stream before the
// first provider is yielded. So run with the cache off and delete any cache an earlier version left.
// Upstream: https://github.com/ipfs/helia-delegated-routing-v1-http-api/issues/208
const DELEGATED_ROUTING_CACHE_NAME = "delegated-routing-v1-cache";

function deleteLeftoverDelegatedRoutingCache(log: Logger) {
    // Only browsers have the Cache API (and the node build has no DOM lib to type it).
    const { caches } = globalThis as typeof globalThis & { caches?: { delete(cacheName: string): Promise<boolean> } };
    // Not awaited: on a large leftover cache the delete can take seconds and must not delay startup.
    caches
        ?.delete(DELEGATED_ROUTING_CACHE_NAME)
        .catch((e: unknown) => log.trace("Failed to delete leftover delegated-routing cache", DELEGATED_ROUTING_CACHE_NAME, e));
}

// Options of `libp2p.contentRouting.provide()` on a pkc-js node. Cids provided in the same tick share a request, so one failed
// request reports the same `error` object once per cid it carried.
export type ProvideToRoutersOptions = AbortOptions & { onRouterFailure?: (failure: { routerUrl: string; error: unknown }) => void };

// TODO can you verify if we're already content who has a specific and we fetch the CID even though http router says it has no providers, it should be able to load the CID
function getDelegatedRoutingFields(routers: string[], log: Logger) {
    // @helia/delegated-routing-v1-http-api-client 8.x and our fork of it: the raw client returned by
    // delegatedRoutingV1HttpApiClient() no longer exposes the libp2p contentRouting/peerRouting
    // symbols, so putting it in `services` would silently register zero content routers
    // (libp2p then throws NoContentRoutersError on findProviders). Use the dedicated
    // delegatedRoutingV1HttpApiClientContentRouting() factory instead — content routing only,
    // so the peer-routing path (client.getPeers) is never registered.
    const routersObj: Record<string, ReturnType<typeof delegatedRoutingV1HttpApiClientContentRouting>> = {};
    for (let i = 0; i < routers.length; i++) {
        const factory = delegatedRoutingV1HttpApiClientContentRouting({
            url: routers[i],
            concurrentRequests: DELEGATED_ROUTING_CONCURRENT_REQUESTS,
            cacheTTL: 0 // issue #439, see DELEGATED_ROUTING_CACHE_NAME
        });
        routersObj["delegatedRouting" + i] = (components) => {
            const routing = factory(components);
            // Our HTTP routers only serve provider records — they don't support IPNS get/put.
            // The default implementations would issue doomed HTTP requests (the pre-8.x code
            // prevented this by undefining client.getIPNS/putIPNS), so fail fast instead.
            routing.get = async () => {
                throw new NotFoundError("pkc HTTP routers do not serve IPNS records");
            };
            routing.put = async () => {};

            // libp2p's CompoundContentRouting.findProviders merges EVERY configured router into one
            // async iterator (it-merge), which rejects the whole merged stream the moment ANY single
            // router's iterator throws. So one unreachable router — e.g. a host that's up but whose
            // service is down, returning ECONNREFUSED — aborts findProviders for the entire node,
            // taking down IPNS-over-pubsub warmup and bitswap provider lookups even while other,
            // healthy routers are returning providers (issue #171). Wrap each router so its errors
            // end ITS iterator instead of throwing: a dead/erroring router degrades to "found no
            // providers" (the harmless empty case) rather than poisoning the merged stream. The
            // underlying client already swallows NotFoundError; this additionally covers connection
            // and transport errors. We do not re-throw on abort either — when findProviders is
            // aborted (subscriber found / maxPeers reached / caller signal), ending the iterator is
            // the correct outcome and the caller handles the abort separately. An abort is also not
            // worth a trace line: it is the caller ending its own query (a bitswap session closing,
            // the pkc being destroyed), and logging it after the caller already moved on is what
            // put a late debug line into vitest's worker teardown (issue #345).
            const routerUrl = routers[i];
            const originalFindProviders = routing.findProviders.bind(routing);
            routing.findProviders = async function* (cid: CID, options?: AbortOptions) {
                try {
                    yield* originalFindProviders(cid, options);
                } catch (e) {
                    if (options?.signal?.aborted) return;
                    log.trace("Content router", routerUrl, "errored during findProviders; treating it as returning no providers", e);
                }
            };

            // libp2p's provide() settles on the first router that fails, whatever the others answer. A caller that passes
            // onRouterFailure is told of each router's failure instead, and waits for every router (issue #708).
            const originalProvide = routing.provide.bind(routing);
            routing.provide = async (cid: CID, options?: ProvideToRoutersOptions) => {
                try {
                    await originalProvide(cid, options);
                } catch (error) {
                    if (!options?.onRouterFailure) throw error;
                    options.onRouterFailure({ routerUrl, error });
                }
            };
            return routing;
        };
    }
    return routersObj;
}

// @helia/ipns routers identify themselves through a literal toString() tag ("LocalStoreRouting()",
// "HeliaRouting()", "PubSubRouting()"). Use that, never `constructor.name`: the classes are
// module-private and bundlers mangle their names, which turned the old class-name filter into a
// silent no-op in production builds.
export function ipnsRouterTag(router: unknown): string {
    return String(router);
}

export function isLocalStoreIpnsRouter(router: unknown): boolean {
    return ipnsRouterTag(router) === "LocalStoreRouting()";
}

// How long a name's push channel is trusted after the last signature-valid record was obtained
// from the network (issue #330). kubo's go-libp2p-pubsub-router rebroadcasts its best record on
// every subscribed topic every 10 minutes and fetches from every peer that joins a topic, so a
// topic with a live mesh delivers a valid record at least once per rebroadcast interval even
// when nothing changes. 1.5x that interval means one missed rebroadcast is tolerated; silence
// beyond it can only mean the push channel is broken, and cache serving falls back to the
// per-ttl revalidation of issues #301/#307 (which also re-warms the mesh via the network path).
export const IPNS_PUSH_CHANNEL_WATCHDOG_MS = 15 * 60_000;

// `log` is a child of the CREATING pkc instance's root (issue #493): the client is cached in a module-level map and
// shared across instances, so a later instance that reuses it does not get these lines in its own buffer.
export async function createLibp2pJsClientOrUseExistingOne(
    pkcOptions: Required<Pick<ParsedPKCOptions, "httpRoutersOptions">> &
        Pick<ParsedPKCOptions, "dataPath"> &
        NonNullable<ParsedPKCOptions["libp2pJsClientsOptions"]>[number] & { log: Logger }
): Promise<Libp2pJsClient> {
    if (!pkcOptions.httpRoutersOptions?.length) throw Error("You need to have pkc.httpRouterOptions to set up helia");
    const log = pkcOptions.log;
    const pubsubLog = log.child({ namespace: "pubsub" });
    const ipnsLog = log.child({ namespace: "ipns" });
    const existingClient = libp2pJsClients[pkcOptions.key];
    if (existingClient) {
        existingClient.countOfUsesOfInstance++;
        return existingClient;
    }

    const creatingClientPromise = creatingLibp2pJsClients[pkcOptions.key];
    if (creatingClientPromise) {
        const client = await creatingClientPromise;
        client.countOfUsesOfInstance++;
        return client;
    }

    // Both are set from inside the factory so that the catch handler after it can tear down
    // whatever got started when the wiring throws part-way through: until the client lands in
    // libp2pJsClients nothing else holds a reference to the node, and a started-but-orphaned
    // libp2p keeps gossipsub heartbeats, bitswap and open sockets alive past pkc.destroy().
    let startedHelia: HeliaWithLibp2pPubsub | undefined;
    let closeBlockstore = async () => {};
    let hostStorage: HeliaHostStorage | undefined;
    let hostBlockstore: TieredBlockstore | undefined;

    creatingLibp2pJsClients[pkcOptions.key] = (async () => {
        // Must run before libp2p exists: Chromium crashes the tab when @libp2p/webtransport aborts a
        // connection that has a write pending (pkc-js#495, libp2p/js-libp2p#3699). No-op outside browsers.
        installWebTransportCloseShim();
        deleteLeftoverDelegatedRoutingCache(log);
        // A caller supplying their own heliaOptions.blockstore owns block storage entirely, so skip
        // ours rather than opening a directory or IndexedDB database nothing will read.
        let lruBlockstore: LruBlockstore | undefined;
        if (!pkcOptions.heliaOptions?.blockstore) {
            const {
                blockstore: childBlockstore,
                persistent,
                defaultMaxBytes,
                close
            } = await createBlockstoreForLibp2pJsClient({
                dataPath: pkcOptions.dataPath,
                key: pkcOptions.key
            });
            closeBlockstore = close;
            // defaultMaxBytes comes from the backend we actually got: falling back to an in-memory
            // store means the cap is a heap budget, not a disk budget, and must be far smaller.
            lruBlockstore = new LruBlockstore(childBlockstore, {
                log: log.child({ namespace: "blockstore" }),
                maxBytes: pkcOptions.blockstoreOptions?.maxBytes ?? defaultMaxBytes,
                lowWaterRatio: pkcOptions.blockstoreOptions?.lowWaterRatio
            });
            // Only a persistent backend can hold blocks we did not put this session. The scan reads
            // every block back to learn its size, so it runs in the background: blocking PKC init on
            // it would add the whole store's read time to the first load. Until it finishes the
            // store may sit over its cap, because we cannot evict what we have not counted yet.
            if (persistent)
                lruBlockstore.rebuildIndex().catch((e) => log.error("Failed to rebuild blockstore index for key", pkcOptions.key, e));
        }

        // A node on Node with a dataPath can host communities (issue #708): it gets a blockstore tier for what its
        // communities publish, a persistent datastore and a peer key. Not when the caller brought its own block or data
        // storage, which it owns entirely.
        const closeReaderBlockstore = closeBlockstore;
        if (lruBlockstore && !pkcOptions.heliaOptions?.datastore) {
            hostStorage = await createHeliaHostStorage({ dataPath: pkcOptions.dataPath, key: pkcOptions.key, log });
            if (hostStorage) {
                const storageToClose = hostStorage;
                hostBlockstore = new TieredBlockstore({
                    owned: hostStorage.owned,
                    cache: lruBlockstore
                });
                closeBlockstore = async () => {
                    await closeReaderBlockstore();
                    await storageToClose.close();
                };
            }
        }

        // Needs the persistent datastore of a host: without one, every start would ask for a new certificate
        const addressesOption = pkcOptions.libp2pOptions?.addresses ?? {};
        const autoTlsOptions = hostStorage && autoTlsIsWanted(addressesOption) ? autoTlsLibp2pOptions(addressesOption) : undefined;

        const heliaLibp2pDefaults = libp2pDefaults();
        const mergedHeliaInit = {
            libp2p: {
                // Listens on nothing, a node that can host communities included: opening a port is the caller's choice,
                // made with libp2pOptions.addresses, which is spread below.
                addresses: { listen: [] },
                peerDiscovery: autoTlsOptions?.peerDiscovery,
                // helia merges shallowly: setting `transports` overrides defaults entirely, so we re-spread helia's per-environment defaults and append per-runtime extras
                transports: [...(heliaLibp2pDefaults.transports ?? []), ...extraLibp2pTransports],
                // libp2p's ConnectionMonitor pings every peer every 10s; on ping-timeout it
                // aborts the connection (`abortConnectionOnPingFailure` defaults to true).
                // Under our workload the publisher's ping response queues behind block-serving
                // traffic and gets timed out, killing connections mid-fetch. Disable the abort
                // (ping still runs as an RTT signal).
                connectionMonitor: { abortConnectionOnPingFailure: false },
                // By default reject WebRTC dials so browser nodes connect over WebSocket(/WSS) or
                // WebTransport (#166, #475). Helia's libp2p defaults set no connectionGater, so nothing
                // upstream is clobbered. Placed BEFORE the spread so a caller can fully override
                // it via libp2pJsClientsOptions[].libp2pOptions.connectionGater (e.g. to re-enable
                // WebRTC, or allow-all in tests).
                connectionGater: createDefaultDialTransportGater(),
                // Try UDP 443 and IPv6 before IPv4 UDP 4001, which some networks filter (#475). Same
                // override rule: a caller's libp2pOptions.connectionManager replaces this object.
                connectionManager: { addressSorter: pkcDialAddressSorter },
                ...pkcOptions.libp2pOptions,
                // Configure connection manager to handle more concurrent streams

                services: {
                    // Helia's libp2pDefaults.services include relay (circuitRelayServer), autoTLS,
                    // upnp, kadDHT, autoNAT, and a delegatedRouting client pointed at public-network
                    // defaults. Spreading all of those in is wrong for a client-side node — we'd be
                    // hosting a circuit relay, doing external TLS issuance, port-forwarding, and
                    // querying the public IPFS network in addition to the routers the user configured.
                    // Keep the service map narrow and explicit. (See review notes 2026-05-08.) A host that listens for
                    // WebSockets gets autoTLS and what it depends on (runtime/node/helia-host/auto-tls.ts).
                    identify: identify(),
                    // Both limits are per connected peer: how many of ITS topic subscriptions we remember, and how
                    // many it may announce in one message (see GOSSIPSUB_MAX_TOPIC_BYTES_PER_PEER).
                    pubsub: gossipsub({
                        maxTopicBytesPerPeer: GOSSIPSUB_MAX_TOPIC_BYTES_PER_PEER,
                        decodeRpcLimits: GOSSIPSUB_DECODE_RPC_LIMITS,
                        // By default, more than 13 peers behind one IP address are all ignored: readers on one mobile
                        // network, or every reader of a host behind a reverse proxy. Kubo scores nobody (issue #708)
                        scoreParams: { IPColocationFactorWeight: 0 }
                    }),
                    // powers @helia/ipns pubsub fast-path: fetch latest record from new topic peers (PR ipfs/helia#906)
                    fetch: libp2pFetch(),
                    ...getDelegatedRoutingFields(pkcOptions.httpRoutersOptions, log),
                    ...autoTlsOptions?.services,
                    ...pkcOptions.libp2pOptions?.services
                }
            },
            // Persistent per runtime (blockstore-fs on node, blockstore-idb in the browser) behind a
            // size-capped LRU. Helia never evicts on its own: every fetched block is written to the
            // blockstore and only `helia.gc()` (pin-based, and we pin nothing) or dropping the whole
            // instance ever removes one, so an unbounded store grows for the life of the process.
            // See pkc-js#240 for the measurement behind the cap.
            blockstore: hostBlockstore ?? lruBlockstore,
            ...(hostStorage ? { datastore: hostStorage.datastore } : {}),
            ...pkcOptions.heliaOptions
        } as NonNullable<Libp2pJsClient["_mergedHeliaOptions"]>;

        // helia 7's createHelia() composes withHTTP() in: a public trustless-gateway block broker
        // plus public delegated HTTP routers and recursive gateways. We use our own gateway
        // fan-out logic in base-client-manager and only the routers the user configured, so
        // compose the node without any HTTP components (heliaOptions.http is excluded from the
        // schema for that reason): bitswap is the only block broker and libp2p the only content
        // router. withLibp2p applies libp2pDefaults with shallow per-key replace semantics (same
        // as helia 6's createHelia): every key we set above wins outright (in particular our
        // narrow `services` map fully replaces the default one), while keys we leave out
        // (connectionEncrypters, streamMuxers, ...) come from helia's defaults.
        //
        // A caller-supplied heliaOptions.blockBrokers REPLACES bitswap, as it did under helia 6
        // (`init.blockBrokers ?? [bitswap()]`): withBitswap() is additive, so applying it on top of
        // the caller's list would hand a gateway-only/opt-out config bitswap sessions and dials anyway.
        //
        // createHeliaLight registers only sha2-256/identity and dag-pb/raw, where createHelia adds
        // sha2-512 and the dag-cbor/dag-json/json codecs. pkc records are unixfs (dag-pb/raw) so
        // the codecs are not needed, but nothing stops a community from publishing a sha2-512 CID
        // (e.g. `ipfs add --hash sha2-512`) and helia looks the hasher up before the first block
        // fetch, so keep sha2-512 to match what fetched under helia 6.
        const { libp2p: mergedLibp2pInit, bitswap: bitswapInit, blockBrokers: callerBlockBrokers, ...heliaLightInit } = mergedHeliaInit;
        // Without a privateKey, @helia/libp2p's start() calls loadOrCreateSelfKey(), which reads the node's key from the
        // libp2p keychain in helia's datastore, or generates one and stores it there. The keychain encrypts it with
        // PBKDF2 + AES-GCM, which exists only in WebCrypto, so the node cannot start where crypto.subtle is missing (an
        // insecure browser origin, React Native's Hermes; see runtime/browser/polyfill.ts). The default helia datastore
        // is in-memory, so that stored key is never read back: generating the key here gives the same new peer id per
        // instance and skips the keychain. A caller's libp2pOptions.privateKey is kept as is, and so is helia's own key
        // handling when the caller supplies heliaOptions.datastore: it may persist, and the key stored in it keeps the
        // peer id across restarts (reading it still needs WebCrypto).
        const generateKeyHere = !mergedLibp2pInit?.privateKey && !heliaLightInit.datastore;
        // A host's key is its own, kept in its datastore (host-storage.ts), so its peer id survives restarts
        const libp2pInit =
            hostStorage && !mergedLibp2pInit?.privateKey
                ? { ...mergedLibp2pInit, privateKey: hostStorage.privateKey }
                : generateKeyHere
                  ? { ...mergedLibp2pInit, privateKey: await generateKeyPair("Ed25519") }
                  : mergedLibp2pInit ?? {};
        const heliaWithLibp2p = withLibp2p(
            createHeliaLight({
                ...heliaLightInit,
                blockBrokers: callerBlockBrokers,
                hashers: [sha512, ...(heliaLightInit.hashers ?? [])]
            }),
            libp2pInit
        );
        // The composition is typed as helia's default service map (dht, relay, upnp, ...) while our
        // `services` above replaces it; HeliaWithLibp2pPubsub is the narrow map we actually run.
        const helia = <HeliaWithLibp2pPubsub>(
            (<unknown>(callerBlockBrokers === undefined ? withBitswap(heliaWithLibp2p, bitswapInit) : heliaWithLibp2p))
        );

        // helia 7 creates libp2p lazily inside start() — the `helia.libp2p` getter throws
        // NotStartedError until then — so start the node before wiring anything that reads it.
        // Nothing can race the wiring below: no topic is subscribed and no dial is made until
        // this factory returns the client.
        // Assigned before start(): helia 7's start() has no rollback, so if a later mixin throws
        // (e.g. bitswap's network.start() after withLibp2p already started libp2p) the node is
        // half-started and must still be stopped by the catch below.
        startedHelia = helia;
        await helia.start();
        if (autoTlsOptions && hostStorage)
            await afterAutoTlsNodeStarted({ libp2p: helia.libp2p, datastore: hostStorage.datastore, addresses: addressesOption, log });

        log("Initialized libp2pjs helia with key", pkcOptions.key, "peer id", helia.libp2p.peerId.toString());

        const pubsubEventHandler = new EventEmitter();

        helia.libp2p.services.pubsub.addEventListener("message", (evt) => {
            log.trace(`Event from helia libp2p pubsub: on pubsub topic (string, e.g. community address) ${evt.detail.topic}`);

            //@ts-expect-error
            const msgFormatted: IpfsHttpClientPubsubMessage = { data: evt.detail.data, topic: evt.detail.topic, type: evt.detail.type };
            pubsubEventHandler.emit(evt.detail.topic, msgFormatted);
        });

        const heliaFs = unixfs(helia);

        // Issue #189: without a session, every block fetched over bitswap fires its own
        // network.findAndConnect — a findProviders query against ALL configured HTTP routers per
        // block, plus stray dials to whatever providers it discovers mid-fetch. cat() therefore
        // walks each DAG through a bitswap session seeded with already-connected peers: seeded
        // providers get the first targeted WANT-BLOCK immediately, routing is queried once per
        // DAG (the session's initial provider search, which also serves as fallback when seeds
        // don't have the blocks), and per-block wants go only to session peers.
        //
        // Cap seeds below the session's maxProviders (default 5) so the background routing query
        // still tops the session up with independently-discovered providers — seeding all 5 slots
        // would eliminate router traffic entirely but also all discovery redundancy.
        const MAX_BITSWAP_SESSION_SEED_PEERS = 3;
        // scopeIpnsPubsubTopic is the IPNS-over-pubsub record topic of the community whose CID is
        // being fetched (issue #202). Its current subscribers are the best seeds: the community's
        // record server must be subscribed there to serve records on it, and in the pkc topology
        // it provides every block under the community. Stateless by design — a per-name
        // remembered-record-servers list would go stale on disconnect and can point at another
        // community's server in multi-community apps.
        const getBitswapSessionSeedPeers = (scopeIpnsPubsubTopic?: string) => {
            const pubsub = helia.libp2p.services.pubsub;
            return selectBitswapSessionSeedPeers({
                connectedPeers: helia.libp2p.getPeers(),
                scopedPubsubSubscriberPeerIdStrings: scopeIpnsPubsubTopic ? pubsub.getSubscribers(scopeIpnsPubsubTopic).map(String) : [],
                pubsubSubscriberPeerIdStrings: pubsub.getTopics().flatMap((topic) => pubsub.getSubscribers(topic).map(String)),
                maxSeeds: MAX_BITSWAP_SESSION_SEED_PEERS
            });
        };

        // kubo-rpc-client style timeout (a number of ms, or a Go duration string like "30000ms",
        // "30s", "2m", "1h30m") — @helia/unixfs ignores it, but the session MUST be bounded by
        // it: AbstractSession's fallback loop keeps evicting providers and re-querying routing
        // "until the abort signal fires", and _fetchCidP2P's outer pTimeout only abandons the
        // promise without aborting the fetch. A string we can't parse throws instead of silently
        // running unbounded.
        const KUBO_DURATION_UNIT_TO_MS: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1e3, m: 6e4, h: 3.6e6 };
        const parseKuboStyleTimeoutMs = (timeout: unknown): number | undefined => {
            if (timeout === undefined || timeout === null) return undefined;
            if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) return timeout;
            if (typeof timeout === "string") {
                let totalMs = 0;
                let matchedLength = 0;
                for (const component of timeout.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g)) {
                    totalMs += parseFloat(component[1]) * KUBO_DURATION_UNIT_TO_MS[component[2]];
                    matchedLength += component[0].length;
                }
                if (matchedLength === timeout.length && totalMs > 0) return totalMs;
            }
            throw new PKCError("ERR_INVALID_KUBO_STYLE_TIMEOUT", { invalidTimeout: timeout });
        };

        // Base delay before re-running a session's provider search after it found zero
        // providers; doubles per attempt (capped at 8s) so a CID nobody provides doesn't
        // hammer the routers with one full fan-out query per retry.
        const SESSION_NO_PROVIDERS_RETRY_BASE_DELAY_MS = 500;

        // The session's zero-providers failure surfaces as InsufficientProvidersError, wrapped
        // by @helia/utils' raceBlockRetrievers in LoadBlockFailedError (an AggregateError) —
        // walk the aggregate/cause chain to recognize it at any depth.
        const isCausedByInsufficientProviders = (error: unknown): boolean => {
            if (!(error instanceof Error)) return false;
            if (error.name === "InsufficientProvidersError") return true;
            if (error instanceof AggregateError && error.errors.some(isCausedByInsufficientProviders)) return true;
            return isCausedByInsufficientProviders((error as { cause?: unknown }).cause);
        };

        // Resolves (never rejects) after ms or as soon as the signal aborts, detaching its
        // timer + abort listener either way.
        const delayAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
            new Promise<void>((resolve) => {
                if (signal.aborted) return resolve();
                const onAbort = () => {
                    clearTimeout(timer);
                    resolve();
                };
                const timer = setTimeout(() => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                }, ms);
                signal.addEventListener("abort", onAbort, { once: true });
            });

        // A bitswap session over rootCid's DAG, seeded with connected peers (see MAX_BITSWAP_SESSION_SEED_PEERS above).
        // The caller closes it.
        // The wait between two session attempts that found no providers (issue #562). A session
        // snapshots its peers when it opens, so a peer holding the block that connects while we wait
        // (the community connect a comment load runs next to its CID fetch) would not be asked until
        // the wait ends, up to 8s later. So from the first no-providers failure on, one broadcast want
        // for the root block stays open through helia.blockstore.get: bitswap sends its want list to
        // every peer that connects, with no router query per retry. When the block arrives it is in
        // the blockstore, the wait ends, and the next session reads it locally. It is a single want for
        // a single CID, not the per-block want flood sessions exist to prevent (issue #189). An early
        // wake-up is granted once: if later attempts still find no providers (a child block nobody
        // has), the backoff applies in full so the routers are not hammered.
        const createNoProvidersRetryWaiter = (rootCid: CID, signal: AbortSignal) => {
            let wantController: AbortController | undefined;
            let rootBlockArrived: Promise<void> | undefined;
            let arrived = false;
            let earlyWakeUsed = false;
            const abortWant = () => wantController?.abort(signal.reason);
            const startWant = () => {
                wantController = new AbortController();
                if (signal.aborted) abortWant();
                else signal.addEventListener("abort", abortWant, { once: true });
                const wantSignal = wantController.signal;
                rootBlockArrived = (async () => {
                    // Draining the stream is what stores the block
                    for await (const _chunk of helia.blockstore.get(rootCid, { signal: wantSignal })) void _chunk;
                    arrived = true;
                })().catch((error) => {
                    if (!wantSignal.aborted)
                        log.trace("startWant: Broadcast want for", String(rootCid), "failed, keeping the retry backoff", error);
                    // Never settle: the backoff timer stays the only thing that ends a wait
                    return new Promise<void>(() => {});
                });
            };
            return {
                async wait(attempt: number) {
                    const delayMs = Math.min(SESSION_NO_PROVIDERS_RETRY_BASE_DELAY_MS * 2 ** attempt, 8_000);
                    if (signal.aborted) return;
                    if (!rootBlockArrived) startWant();
                    if (earlyWakeUsed) return delayAbortable(delayMs, signal);
                    if (!arrived) {
                        const endDelay = new AbortController();
                        const endDelayOnAbort = () => endDelay.abort();
                        signal.addEventListener("abort", endDelayOnAbort, { once: true });
                        try {
                            await Promise.race([delayAbortable(delayMs, endDelay.signal), rootBlockArrived]);
                        } finally {
                            signal.removeEventListener("abort", endDelayOnAbort);
                            endDelay.abort(); // clears the timer when the block won the race
                        }
                    }
                    if (arrived) {
                        earlyWakeUsed = true;
                        log.trace("wait: Root block", String(rootCid), "arrived through the broadcast want, retrying the session now");
                    }
                },
                stop() {
                    signal.removeEventListener("abort", abortWant);
                    wantController?.abort();
                }
            };
        };

        const createSeededBitswapSession = (rootCid: CID, scopeIpnsPubsubTopic?: string) => {
            const session = helia.blockstore.createSession(rootCid, {
                // helia 7 sessions take providers as libp2p-key CIDs (or multiaddrs), not PeerIds
                providers: getBitswapSessionSeedPeers(scopeIpnsPubsubTopic).map((peerId) => peerId.toCID())
            });
            // Issue #218: the session broker waits on a single elected HAVE peer per
            // block with no stall timeout, so one slow seeder holding the only HAVE
            // monopolizes the whole fetch. Route every block get through the
            // stalled-session failover: after the stall window, the session get is
            // raced against helia.blockstore.get — the non-session bitswap path that
            // broadcasts the want to all connected peers — and the first block wins.
            // See fetchBlockWithStalledSessionFailover for the full semantics.
            const sessionGet = session.get.bind(session);
            const fallbackGet = helia.blockstore.get.bind(helia.blockstore);
            session.get = (blockCid, blockGetOptions) =>
                fetchBlockWithStalledSessionFailover({
                    cid: blockCid,
                    sessionGet,
                    fallbackGet,
                    stallTimeoutMs:
                        heliaWithKuboRpcClientShape._bitswapSessionStalledGetFailoverMs ?? BITSWAP_SESSION_STALLED_GET_FAILOVER_MS,
                    options: blockGetOptions,
                    log
                });
            return session;
        };

        const ipnsPubsubRouter = createIpnsPubusubRouter(helia);
        const ipnsNameResolver = ipns(helia, {
            routers: [ipnsPubsubRouter]
        });

        // @helia/ipns constructs routers as [LocalStoreIPNSRouting, HeliaIPNSRouting, ...userRouters]
        // and hands that SAME array to its resolver/publisher/republisher, so it must be mutated in
        // place: reassigning `.routers` only changes what pkc's own loops below iterate, while
        // ipnsNameResolver.resolve() keeps querying (and writing the local cache through) the
        // original list. We drop LocalStoreIPNSRouting because its get() serves whatever the
        // datastore holds with no ttl/EOL judgment of its own: the datastore is no longer empty
        // (gossiped pushes and the issue #210 direct-fetch write land there), and cache reads must
        // instead go through name.resolve's ttl-honoring cache gate (issue #301) so the network
        // fallback loop below stays a NETWORK loop rather than short-circuiting on possibly-stale
        // cache. Keep HeliaIPNSRouting (HTTP delegated routing via helia.routing) and our pubsub
        // router. Match by the router's toString() tag ("LocalStoreRouting()") rather than by
        // `constructor.name`: the class is module-private and bundlers mangle its name (in 5chan's
        // production build it becomes `dMe`), so a class-name match is a silent no-op there. The
        // tag is a string literal and survives minification. Matching by identity (rather than
        // by index) also means a future @helia/ipns release that re-orders the array can't make
        // us drop the wrong router.
        for (let i = ipnsNameResolver.routers.length - 1; i >= 0; i--) {
            if (isLocalStoreIpnsRouter(ipnsNameResolver.routers[i])) ipnsNameResolver.routers.splice(i, 1);
        }

        // The IPNS facade marks itself started (and runs its hourly republisher) from helia's
        // 'start' event, which helia 7 dispatches exactly once at the end of start(), i.e. before the
        // facade existed (its constructor walks helia's components, whose `libp2p` getter throws
        // until start(), so it cannot be built earlier). helia 6 fell back to
        // `libp2p.status === 'started'` and so ran the republisher; that fallback is gone in 7.
        // Nothing in pkc depends on the facade being "started" (resolve() has no started check and
        // pkc walks `routers` directly), so this only keeps helia-6 lifecycle parity for the
        // republisher. start() is on the class but not on the exported IPNS interface.
        (ipnsNameResolver as { start?: () => void }).start?.();
        // The router is Startable but neither helia.start() (blockstore/datastore/routing/brokers
        // only) nor the IPNS facade (republisher only) starts user-supplied routers. Its start()
        // registers the libp2p/fetch topology that fills `fetchPeers`, which gates the
        // subscription-change fast path: fetch the record over /libp2p/fetch from a server that
        // joins the topic after our get() already ran (ipfs/helia#906) and republish it to the
        // topic. NOTE: this path is newly enabled here, not restored. Under helia 6 nothing ever
        // called start() on this router either, so `fetchPeers` stayed empty and the fast path
        // never fired. It is largely redundant with the direct fetch below (issue #210) but bounded
        // (one fetch per subscription-change event, into the router's own queue); its republish
        // goes through raw libp2p pubsub, not pkc's mesh-gated wrapper, so a `could not publish
        // record` error line is possible when no mesh peer exists. stop() is mirrored in stop() below.
        await (ipnsPubsubRouter as { start?: () => void | Promise<void> }).start?.();
        // The router's localStore is where gossipsub-delivered records get cached (handleRecord).
        // It's declared private but is a plain class field at runtime; the direct-fetch path below
        // writes to it to keep the cached-record invariant (issue #210), and the cache gate in
        // name.resolve reads it to serve repeat resolves locally (issue #301).
        const ipnsPubsubLocalStore = (ipnsPubsubRouter as unknown as { localStore: IpnsPubsubLocalStore }).localStore;
        // The router's message listener drops any gossiped record whose topic is not in this
        // private Set, and upstream only populates it inside router.get() — which the direct-fetch
        // fast path below never calls (and which, since @helia/ipns 10, skips the add when the
        // topic is already libp2p-subscribed). name.resolve adds every IPNS topic it subscribes
        // here as well, so pushed records actually reach handleRecord and the localStore
        // (issue #301). Same structural-access pattern as localStore above.
        const ipnsPubsubRouterSubscriptions = (ipnsPubsubRouter as unknown as { subscriptions: Set<string> }).subscriptions;
        // Per-topic time of the last NETWORK fetch that validated a record for that name. Feeds
        // the cache gate's freshness check (issue #301): a refetch that returns bytes identical to
        // the cache never refreshes the localStore's write time, so without this an idle name
        // would re-fetch on every resolve once its record's ttl first expired. Bounded by the set
        // of IPNS names this helia instance resolves (communities the app follows).
        const ipnsRecordNetworkValidatedAtMs = new Map<string, number>();

        // Push-channel health state for IPNS resolution (issue #330). A topic's push channel is
        // HEALTHY when it has at least one gossipsub subscriber AND a signature-valid,
        // sequence-current record for it was obtained from the network within `watchdogMs` — via
        // a gossiped message (identical rebroadcast bytes included, see the raw-message listener
        // below), an accepted-newer localStore write from any path, or a validated fetch (direct
        // fast path or fallback router.get()). While healthy, name.resolve serves the cached
        // record PAST its ttl (the ipns-pubsub-router spec's model: pushes, rebroadcasts, and
        // fetch-on-join keep a subscribed node current, so timer-driven revalidation buys
        // nothing); while unhealthy it falls back to the exact per-ttl revalidation of issues
        // #301/#307. `routingKeyByTopic` scopes the raw-message listener to IPNS topics this
        // resolver registered and gives it the key to validate against. Exposed on the client as
        // `_ipnsPushChannel` so tests can shrink the watchdog window and inspect arrivals; all
        // three maps are bounded by the set of IPNS names this helia instance resolves.
        const ipnsPushChannel: IpnsPushChannelState = {
            watchdogMs: IPNS_PUSH_CHANNEL_WATCHDOG_MS,
            lastValidRecordArrivalMs: new Map<string, number>(),
            routingKeyByTopic: new Map<string, Uint8Array>(),
            highestKnownSequenceByTopic: new Map<string, bigint>()
        };
        const isIpnsPushChannelHealthy = (pubsubTopic: string): boolean =>
            helia.libp2p.services.pubsub.getSubscribers(pubsubTopic).length > 0 &&
            Date.now() - (ipnsPushChannel.lastValidRecordArrivalMs.get(pubsubTopic) ?? 0) < ipnsPushChannel.watchdogMs;

        // The single stamping path for every watchdog heartbeat, and the stale-replay guard:
        // `ipnsValidator` checks the signature and EOL but NOT sequence order, so without this
        // comparison a signature-valid but strictly OLDER (still unexpired) record — a lagging
        // peer rebroadcasting its stale best, or an adversarial subscriber replaying an old one —
        // would hold the watchdog open indefinitely (up to the replayed record's validity) and
        // keep the resolver from the revalidation that would find the newer record. A heartbeat
        // must attest that the channel delivers records at least as new as the best we hold:
        // only a sequence >= the highest we've seen from any validated source advances the
        // stamp (identical rebroadcasts pass, which is the point of the raw-message listener).
        const stampIpnsPushChannelArrival = (pubsubTopic: string, sequence: bigint): void => {
            const highestKnown = ipnsPushChannel.highestKnownSequenceByTopic.get(pubsubTopic);
            if (highestKnown !== undefined && sequence < highestKnown) {
                log.trace("Ignoring a stale-replay push-channel heartbeat on IPNS topic", pubsubTopic, sequence, "<", highestKnown);
                return;
            }
            ipnsPushChannel.highestKnownSequenceByTopic.set(pubsubTopic, sequence);
            ipnsPushChannel.lastValidRecordArrivalMs.set(pubsubTopic, Date.now());
        };

        // The watchdog's heartbeat source (issue #330): kubo rebroadcasts the CURRENT record
        // every 10 minutes, and the pubsub router's #handleRecord returns before localStore.put
        // when the gossiped bytes are identical to the cache — so the put wrap below never sees
        // the very messages that prove the channel is alive. Listen to raw gossip instead, gated
        // on the topics this resolver registered, and stamp an arrival only after the record
        // validates against the topic's routing key (a garbage or forged message must not feed
        // the watchdog) AND clears the stamp helper's sequence guard (a valid-but-older replay
        // must not either). Validation failures are dropped quietly: gossip is an open channel
        // and the router logs its own rejections. This validation duplicates the one
        // #handleRecord runs on the same bytes; at rebroadcast cadence (one message per topic
        // per 10 minutes) the doubled crypto is negligible, and deduping would mean reaching
        // into the router's internals.
        helia.libp2p.services.pubsub.addEventListener("message", (evt) => {
            const gossipRoutingKey = ipnsPushChannel.routingKeyByTopic.get(evt.detail.topic);
            if (!gossipRoutingKey) return;
            ipnsValidator(gossipRoutingKey, evt.detail.data)
                .then(() => stampIpnsPushChannelArrival(evt.detail.topic, unmarshalIPNSRecord(evt.detail.data).sequence))
                .catch((err) => log.trace("Ignoring an invalid record gossiped on IPNS topic", evt.detail.topic, err));
        });

        // Push signal for IPNS names (issue #308): every accepted-newer record converges on the
        // pubsub router's localStore.put — gossipsub delivery (handleRecord), the direct-fetch
        // cache write (cacheIpnsRecordInPubsubLocalStore), and the fallback router.get() fetch
        // all write through it. Each of those writers checks "newer than cached" before calling
        // put, but with awaits between the read and the write and no lock, so two concurrent
        // writers can both pass the check against the same stale record and the older one can
        // land last (issue #321). handleRecord is private to @helia/ipns and cannot be locked from
        // outside, so put itself re-checks under a per-name lock: it writes and dispatches only
        // when the record is strictly newer than what is held at that moment (identical or older
        // is a silent no-op). Wrapping put therefore yields exactly "a newer record for this name
        // is now held locally", with none of the ordering hazards of listening to raw pubsub messages
        // (which fire before handleRecord has validated and cached the record). The topic key is
        // derivable from the routing key alone: routingKey = '/ipns/' + multihash bytes and the
        // gossip topic is binaryKeyToPubsubTopic(routingKey) — the same encoding the subscriber
        // side derives through ipnsNameToIpnsOverPubsubTopic, so publisher and subscriber cannot
        // silently diverge. A listener failure or an unmarshal failure must never fail the put
        // itself.
        const ipnsRecordArrivalListeners = new Map<string, Set<IpnsRecordArrivalListener>>();
        const originalLocalStorePut = ipnsPubsubLocalStore.put.bind(ipnsPubsubLocalStore);
        const originalLocalStoreHas = ipnsPubsubLocalStore.has.bind(ipnsPubsubLocalStore);
        const originalLocalStoreGet = ipnsPubsubLocalStore.get.bind(ipnsPubsubLocalStore);
        // Tail of each name's write chain; an entry is removed once its last queued write settles.
        const localStoreWriteTailByTopic = new Map<string, Promise<void>>();
        ipnsPubsubLocalStore.put = async (routingKey, marshalledRecord, options) => {
            const pubsubTopic = binaryKeyToPubsubTopic(routingKey);
            const previousWrite = localStoreWriteTailByTopic.get(pubsubTopic) ?? Promise.resolve();
            let releaseWrite!: () => void;
            const thisWriteDone = new Promise<void>((resolve) => (releaseWrite = resolve));
            // Never rejects: every link resolves through the finally below.
            const thisWrite = previousWrite.then(() => thisWriteDone);
            localStoreWriteTailByTopic.set(pubsubTopic, thisWrite);
            let wroteNewerRecord = false;
            try {
                await previousWrite;
                if (await originalLocalStoreHas(routingKey, options)) {
                    const { record: heldRecord } = await originalLocalStoreGet(routingKey, options);
                    if (uint8ArrayEquals(heldRecord, marshalledRecord)) return;
                    // ipnsSelector returns the index of the best record: 0 means the held one wins
                    if (ipnsSelector(routingKey, [heldRecord, marshalledRecord]) === 0) return;
                }
                await originalLocalStorePut(routingKey, marshalledRecord, options);
                wroteNewerRecord = true;
            } finally {
                releaseWrite();
                if (localStoreWriteTailByTopic.get(pubsubTopic) === thisWrite) localStoreWriteTailByTopic.delete(pubsubTopic);
            }
            if (!wroteNewerRecord) return;
            let record: IPNSRecord;
            try {
                record = unmarshalIPNSRecord(marshalledRecord);
            } catch (e) {
                log.error("Failed to unmarshal a cached IPNS record for the arrival listeners of topic", pubsubTopic, e);
                return;
            }
            // Every accepted-newer record is also a push-channel heartbeat (issue #330); the
            // helper's sequence guard is a no-op here since accepted writes are newer-only, but
            // it must still learn the sequence so gossip replays are compared against it.
            stampIpnsPushChannelArrival(pubsubTopic, record.sequence);
            const listeners = ipnsRecordArrivalListeners.get(pubsubTopic);
            if (!listeners || listeners.size === 0) return;
            for (const listener of [...listeners]) {
                try {
                    listener({ pubsubTopic, record });
                } catch (e) {
                    log.error("An IPNS record arrival listener threw for topic", pubsubTopic, e);
                }
            }
        };

        // Side-channel awaitable warmup: gossipsub's pubsub.subscribe(topic) is sync and returns
        // void, so we can't make it awaitable without breaking @helia/ipns and other internal
        // callers that expect the sync contract. Instead, we expose `warmupForTopic(topic)` and
        // dedupe in-flight warmups via a per-topic Map, so concurrent callers share a single
        // findProviders/dial cycle.
        // Aborted by the final stop(): ends every warmup and every cat() still in flight
        const stopController = new AbortController();
        const WARMUP_MAX_PEERS = 4;
        const warmupPromisesByTopic = new Map<string, Promise<void>>();
        const hostedTopics = new HostedTopics();
        const warmupForTopic = (topic: string, options?: { signal?: AbortSignal }): Promise<void> => {
            if (helia.libp2p.services.pubsub.getSubscribers(topic).length > 0) return Promise.resolve();
            const existing = warmupPromisesByTopic.get(topic);
            if (existing) return existing;
            // The final stop() ends a warmup that is still running (issue #541). A warmup started without a
            // caller signal (the IPNS resolver's, for a name nobody is subscribed to) otherwise waits out its
            // 10 s subscriber timeout on a stopped node, with its timer, poll interval and findProviders query.
            const p = (async () => {
                // A node hosting a community announces the routing cid of each of its topics (issue
                // #708): readers find it and connect to it, so it needs no peers to subscribe, and the only provider
                // it could dial is itself. Without this its own start() fails while nobody else is on the topic.
                if (hostedTopics.has(pubsubTopicToDhtKeyCid(topic).toString())) return;
                await connectToPubsubPeers({
                    helia,
                    pubsubTopic: topic,
                    maxPeers: WARMUP_MAX_PEERS,
                    options,
                    stopSignal: stopController.signal,
                    log: pubsubLog
                });
            })().finally(() => {
                warmupPromisesByTopic.delete(topic);
            });
            warmupPromisesByTopic.set(topic, p);
            return p;
        };

        const throwIfHeliaIsStoppingOrStopped = () => {
            if (helia.libp2p.status === "stopped" || helia.libp2p.status === "stopping")
                throw new PKCError("ERR_HELIAS_STOPPING_OR_STOPPED", {
                    heliaKey: pkcOptions.key,
                    helia,
                    ...getHeliaDebugContext(helia)
                });
        };

        // Issue #345: every in-flight cat() also listens on stopController, and registers a promise
        // that settles once its generator has unwound. The final stop() aborts the controller and
        // waits for those promises before stopping helia, so no fetch (with or without a caller
        // signal) keeps creating bitswap sessions, querying routers, and logging after stop()
        // resolved. Under --per-test-logs such a late debug line lands while vitest is closing the
        // worker and fails an all-green run (EnvironmentTeardownError, CI run 34019332586).
        const inFlightCats = new Set<Promise<void>>();
        // Bound on waiting for in-flight cats to unwind. They only need to observe the abort and
        // run their finally blocks, so this is never expected to be reached; it just keeps stop()
        // from hanging on a generator whose consumer stopped pulling without calling return().
        const IN_FLIGHT_CATS_UNWIND_TIMEOUT_MS = 5_000;

        const heliaWithKuboRpcClientShape: Libp2pJsClient["heliaWithKuboRpcClientFunctions"] = {
            name: {
                resolve: (ipnsName: string, options?: KuboNameResolveOptions) => {
                    // Create an async generator function
                    throwIfHeliaIsStoppingOrStopped();
                    async function* generator() {
                        const currentName = typeof ipnsName === "string" ? ipnsName : (ipnsName as { toString(): string }).toString();
                        const ipnsNameAsPeerId = peerIdFromString(currentName);
                        log.trace("Resolving ipns name", currentName, "with options", options);

                        const ipnsPubsubTopic = ipnsNameToIpnsOverPubsubTopic(ipnsNameAsPeerId.toString());
                        const routingKey = multihashToIPNSRoutingKey(ipnsNameAsPeerId.toMultihash());

                        // Cache gate (issue #301): once a name's topic is subscribed, gossiped
                        // records keep the localStore fresh (handleRecord, enabled by the
                        // subscriptions add below), so a repeat resolve is a local read while the
                        // cached record is inside its ttl window — not a fresh multi-peer fetch
                        // race per call. This is what turns the update loop's 1s cadence from
                        // ~150 fetch streams/s at 64 communities into pushes plus one
                        // revalidation per name per ttl. And while the push channel is HEALTHY
                        // (subscribers present, a valid record arrived within the watchdog
                        // window), even the per-ttl revalidation is skipped (issue #330): the
                        // ipns-pubsub-router spec keeps a subscribed node current via pushes,
                        // rebroadcasts, and fetch-on-join, so the cached record serves for as
                        // long as it stays signature-valid — the steady-state network cost of an
                        // updating name drops to zero. Gated on the topic being subscribed
                        // because freshness relies on the push channel this resolver set up on a
                        // previous call; nocache: true bypasses the cache entirely (explicit
                        // refresh, kubo semantics). A cache read failure must never fail the
                        // resolve, so any error falls through to the network path.
                        // A name this node publishes (a community it hosts): it holds the latest record itself, as
                        // Kubo's namesys does, and nobody else may have it yet (issue #708)
                        const ownRecordBytes = hostStorage ? readHostIpnsRecord(hostStorage, currentName) : undefined;
                        if (ownRecordBytes) {
                            log.trace("Serving IPNS record for", currentName, "from this node's own records");
                            yield unmarshalIPNSRecord(ownRecordBytes).value;
                            return;
                        }

                        // A name this node serves for its owner (an anchor): the owner may have published a newer record
                        // elsewhere, so the network is asked as for any name. What this node holds is the answer when
                        // nobody else has the name, or has only an older record.
                        const foreignRecord = hostStorage ? readForeignIpnsRecord(hostStorage, currentName) : undefined;
                        const heldRecordNewerThan = async (networkRecordBytes: Uint8Array | undefined) => {
                            if (!foreignRecord) return undefined;
                            const held = await newestHeldForeignIpnsRecord({
                                localStore: ipnsPubsubLocalStore,
                                routingKey,
                                foreignRecord
                            });
                            if (!held) return undefined;
                            const heldRecord = unmarshalIPNSRecord(held);
                            return !networkRecordBytes || heldRecord.sequence > unmarshalIPNSRecord(networkRecordBytes).sequence
                                ? heldRecord
                                : undefined;
                        };

                        if (options?.nocache !== true && helia.libp2p.services.pubsub.getTopics().includes(ipnsPubsubTopic)) {
                            try {
                                const cachedRecord = await readFreshCachedIpnsRecordFromPubsubLocalStore({
                                    localStore: ipnsPubsubLocalStore,
                                    routingKey,
                                    lastNetworkValidatedAtMs: ipnsRecordNetworkValidatedAtMs.get(ipnsPubsubTopic),
                                    pushChannelHealthy: isIpnsPushChannelHealthy(ipnsPubsubTopic)
                                });
                                if (cachedRecord) {
                                    log.trace("Serving IPNS record for", currentName, "from the routing-layer cache");
                                    yield cachedRecord.value;
                                    return;
                                }
                            } catch (cacheErr) {
                                log.trace(
                                    "Reading the cached IPNS record for",
                                    ipnsPubsubTopic,
                                    "failed, falling through to the network",
                                    cacheErr
                                );
                            }
                        }

                        // Fast path: fetch the record over libp2p/fetch, in parallel, directly from BOTH
                        // the topic's current gossipsub subscribers AND providers freshly discovered from
                        // the HTTP routers — first signature-valid record wins. This skips the
                        // waitForTopicSubscriber floor (up to 10s) that the legacy path below blocks on,
                        // because @helia/ipns's PubSubIPNSRouting.get() only fetches from getSubscribers() and
                        // throws when that list is empty. See directFetchIpnsRecordFromProviders.
                        type DirectFetchOutcome =
                            | { attempted: false }
                            | { attempted: true; hit: true; durationMs: number; source: string; peerId: string }
                            | {
                                  attempted: true;
                                  hit: false;
                                  durationMs: number;
                                  error?: Error;
                                  // Per-provider verdicts from the miss (issue #377); absent when the path errored.
                                  providers?: ProviderReachability[];
                                  subscribersTried?: number;
                              };
                        let directFetchOutcome: DirectFetchOutcome = { attempted: false };
                        {
                            // Subscribe so pushed record updates keep arriving (the legacy router.get() did
                            // this as a side effect). Fire-and-forget warmup lets the gossipsub mesh form for
                            // future pushes; we do NOT await it — the direct fetch does not need the mesh.
                            if (!helia.libp2p.services.pubsub.getTopics().includes(ipnsPubsubTopic))
                                helia.libp2p.services.pubsub.subscribe(ipnsPubsubTopic);
                            // Also register the topic with the pubsub router (issue #301): without
                            // this, its message listener drops every gossiped record for the topic
                            // and the subscription above only ever feeds the mesh, not the cache.
                            // Idempotent, and also heals topics first subscribed via the fallback
                            // router.get() (which since @helia/ipns 10 skips this add when the
                            // topic is already libp2p-subscribed).
                            ipnsPubsubRouterSubscriptions.add(ipnsPubsubTopic);
                            // Arm the push-channel watchdog's raw-message listener for this
                            // topic (issue #330) — it needs the routing key to validate gossiped
                            // records before stamping arrivals.
                            ipnsPushChannel.routingKeyByTopic.set(ipnsPubsubTopic, routingKey);
                            void warmupForTopic(ipnsPubsubTopic, options).catch((e) =>
                                log.trace("Fire-and-forget warmup failed for", ipnsPubsubTopic, e)
                            );

                            const directStart = Date.now();
                            try {
                                const direct = await directFetchIpnsRecordFromProviders({
                                    helia,
                                    pubsubTopic: ipnsPubsubTopic,
                                    routingKey,
                                    maxPeers: WARMUP_MAX_PEERS,
                                    validate: ipnsValidator,
                                    options,
                                    log: ipnsLog
                                });
                                if (direct.recordBytes) {
                                    directFetchOutcome = {
                                        attempted: true,
                                        hit: true,
                                        durationMs: direct.durationMs,
                                        source: direct.source,
                                        peerId: direct.peerId
                                    };
                                    // Record already validated inside the helper — unmarshal directly,
                                    // do NOT re-run ipnsValidator.
                                    const record = unmarshalIPNSRecord(direct.recordBytes);
                                    // Stamp the network validation time for the cache gate even when
                                    // the fetched bytes turn out identical to the cache (issue #301):
                                    // identical bytes never refresh the localStore's write time, so
                                    // this stamp is what lets an idle name serve from cache for
                                    // another ttl window after a revalidation.
                                    ipnsRecordNetworkValidatedAtMs.set(ipnsPubsubTopic, Date.now());
                                    // A validated fetch also opens the push-channel trust window
                                    // (issue #330): staleness is zero right now, and the channel
                                    // has watchdogMs to prove itself before the next refetch.
                                    // (Sequence-guarded like every heartbeat: a lagging provider
                                    // serving an older record than we hold must not extend it.)
                                    stampIpnsPushChannelArrival(ipnsPubsubTopic, record.sequence);
                                    // Direct fetch bypasses the pubsub router's handleRecord, which is
                                    // where gossipsub-delivered records get cached at the routing layer.
                                    // Persist the record there ourselves (newer-only, issue #210) so
                                    // offline/fallback resolves and handleRecord's ipnsSelector see the
                                    // freshest record we hold. Awaited so callers observe the cache as
                                    // soon as this resolve returns; a cache failure must not fail the
                                    // resolve itself.
                                    try {
                                        await cacheIpnsRecordInPubsubLocalStore({
                                            localStore: ipnsPubsubLocalStore,
                                            routingKey,
                                            marshalledRecord: direct.recordBytes
                                        });
                                    } catch (cacheErr) {
                                        log.trace(
                                            "Failed to cache direct-fetched IPNS record at the pubsub routing layer for",
                                            ipnsPubsubTopic,
                                            cacheErr
                                        );
                                    }
                                    yield ((await heldRecordNewerThan(direct.recordBytes)) ?? record).value;
                                    return;
                                }
                                directFetchOutcome = {
                                    attempted: true,
                                    hit: false,
                                    durationMs: Date.now() - directStart,
                                    providers: direct.providers,
                                    subscribersTried: direct.subscribersTried
                                };
                            } catch (directErr) {
                                // A caller-initiated abort should surface as-is, not be masked by the
                                // fallback path as ERR_RESOLVED_IPNS_P2P_TO_UNDEFINED.
                                if (options?.signal?.aborted) throw directErr;
                                directFetchOutcome = {
                                    attempted: true,
                                    hit: false,
                                    durationMs: Date.now() - directStart,
                                    error: directErr as Error
                                };
                                log.trace("Direct IPNS fetch path errored for", ipnsPubsubTopic, directErr);
                            }
                        }

                        const heldRecord = await heldRecordNewerThan(undefined);
                        if (heldRecord) {
                            log.trace("No peer served IPNS record for", currentName, "- answering with the one this node serves for it");
                            yield heldRecord.value;
                            return;
                        }

                        // Fallback: legacy warmup + router.get() loop.
                        // @helia/ipns 9.2.x pubsub router throws NotFoundError if zero subscribers exist
                        // for the topic at .get() time. Await peer warmup so the resolver sees a populated
                        // subscriber list (the monkey-patched pubsub.subscribe also kicks off warmup,
                        // but fire-and-forget — too late for the first .get()).
                        type WarmupOutcome =
                            | { attempted: false }
                            | { attempted: true; durationMs: number; subscribersAfterWarmup: number }
                            | { attempted: true; durationMs: number; error: PKCError | Error };
                        let warmupOutcome: WarmupOutcome = { attempted: false };
                        if (helia.libp2p.services.pubsub.getSubscribers(ipnsPubsubTopic).length === 0) {
                            const warmupStart = Date.now();
                            try {
                                await warmupForTopic(ipnsPubsubTopic, options);
                                warmupOutcome = {
                                    attempted: true,
                                    durationMs: Date.now() - warmupStart,
                                    subscribersAfterWarmup: helia.libp2p.services.pubsub.getSubscribers(ipnsPubsubTopic).length
                                };
                            } catch (warmupErr) {
                                warmupOutcome = {
                                    attempted: true,
                                    durationMs: Date.now() - warmupStart,
                                    error: warmupErr as Error
                                };
                                log.error("Pre-resolve peer warmup failed for", ipnsPubsubTopic, warmupErr);
                            }
                        }

                        // We resolve a SINGLE hop here (the immediate value of this name's record),
                        // rather than @helia/ipns' resolve() which recurses the whole chain. Recursion
                        // is driven by the caller (resolveIpnsToCidP2P), one hop per call, so that each
                        // IPNS name in a delegated chain gets its own pubsub topic warmed before its
                        // record is fetched — @helia's internal recursion would otherwise try to fetch a
                        // deeper hop's record before its topic has any subscribers and throw NotFoundError.
                        // See docs/protocol/delegated-ipns.md.
                        //
                        // Why call routers directly instead of ipnsNameResolver.resolve():
                        // @helia/ipns 10 reworked resolve() into an async generator that yields one
                        // IPNSResolveResult per hop (ipfs/helia#1041), so a single-hop read is now
                        // technically reachable by taking the first yield. The per-hop walk stays anyway:
                        // - the direct-fetch fast path above (libp2p/fetch from subscribers + freshly
                        //   discovered providers, with the issue #210 cache write) has no equivalent
                        //   inside resolve();
                        // - per-hop pubsub warmup has to happen BEFORE that hop's record is requested, and
                        //   resolve() requests the next hop's record internally as soon as it yields;
                        // - per-router error aggregation below is what the tests and callers report on.
                        // Equivalence of the resolved value with resolve() is pinned in
                        // test/node/community/helia-ipns-resolve-equivalence.unit.test.ts.
                        // This does NOT bypass an active cache/TTL: the cache gate at the top of this
                        // generator (issue #301) is the cache read for this resolver, honoring
                        // `nocache !== true` and the record's ttl the way @helia/ipns' #findIpnsRecord
                        // would. IPNS here is pubsub-only (HTTP routers have getIPNS disabled in
                        // getDelegatedRoutingFields), and the pubsub router's get() never serves from
                        // cache; it always queries peers. Record caching + ipnsSelector happen inside the
                        // pubsub router's handleRecord for gossipsub-delivered records (reachable because
                        // the fast path registers each topic in the router's subscriptions Set) and
                        // router.get() fetches; the direct-fetch fast path above bypasses handleRecord, so
                        // it writes the record to the router's localStore itself
                        // (cacheIpnsRecordInPubsubLocalStore, issue #210).
                        let recordBytes: Uint8Array | undefined;
                        const routerErrors: Error[] = [];
                        for (const router of ipnsNameResolver.routers) {
                            try {
                                // validate: false then validate ourselves below — this mirrors exactly what
                                // @helia/ipns' #findIpnsRecord does internally (router.get with validate:false
                                // followed by ipnsValidator), so it is not a deviation from the package.
                                const got = await router.get(routingKey, { ...options, validate: false });
                                if (got) {
                                    recordBytes = got;
                                    break;
                                }
                            } catch (err) {
                                routerErrors.push(err as Error);
                            }
                        }

                        if (!recordBytes) {
                            const subscribersAtResolveTime = helia.libp2p.services.pubsub.getSubscribers(ipnsPubsubTopic).length;
                            const providers =
                                directFetchOutcome.attempted && !directFetchOutcome.hit ? directFetchOutcome.providers : undefined;
                            const failureDetails = {
                                ipnsName,
                                currentName,
                                ipnsPubsubTopic,
                                ipnsResolveOptions: options,
                                providersFound: providers?.length,
                                directFetchOutcome,
                                warmupOutcome,
                                routerErrors,
                                subscribersAtResolveTime,
                                httpRouters: pkcOptions.httpRoutersOptions,
                                ...getHeliaDebugContext(helia)
                            };
                            // Issue #377: providers were found but every one of them failed a LOCAL check
                            // (relay-only, or no addr this runtime can dial), and the fallback never got a
                            // subscriber either. That is a NAT-hosted/unseeded community, not a missing
                            // name, so say so. Strict: any provider that got as far as a dial, or any
                            // subscriber, keeps the generic error.
                            const unreachableReason =
                                providers && subscribersAtResolveTime === 0
                                    ? summarizeProviderReachability({
                                          providers,
                                          subscribersTried: (directFetchOutcome as { subscribersTried?: number }).subscribersTried ?? 0
                                      })
                                    : undefined;
                            if (unreachableReason)
                                throw new PKCError("ERR_COMMUNITY_UNREACHABLE_FROM_THIS_CLIENT", {
                                    reason: unreachableReason,
                                    providerPeerIds: providers!.map((provider) => provider.peerId),
                                    providers,
                                    docsUrl: REACHABILITY_DOCS_URL,
                                    ...failureDetails
                                });
                            throw new PKCError("ERR_RESOLVED_IPNS_P2P_TO_UNDEFINED", failureDetails);
                        }

                        // Validate the record's signature against its routing key before trusting its value.
                        await ipnsValidator(routingKey, recordBytes);
                        const record = unmarshalIPNSRecord(recordBytes);
                        // Same freshness stamps as the direct-fetch hit above (issues #301/#330).
                        ipnsRecordNetworkValidatedAtMs.set(ipnsPubsubTopic, Date.now());
                        stampIpnsPushChannelArrival(ipnsPubsubTopic, record.sequence);
                        yield record.value;
                    }

                    return generator();
                }
            },
            cat(ipfsPath: string, options) {
                throwIfHeliaIsStoppingOrStopped();
                // Walk the DAG through a per-cat bitswap session seeded with connected peers —
                // see MAX_BITSWAP_SESSION_SEED_PEERS above for the why. UnixFSComponents only
                // needs a blockstore, and blocks fetched through the session land in the same
                // underlying blockstore helia uses, so nothing else changes.
                // ipfsPath is either a bare cid or a `<root-cid>/sub/path`; derive both parts here, once,
                // so root and sub-path can never disagree. unixfs cat takes the root plus the sub-path via
                // the `path` option. The root goes in as a string (see asUnixfsRoot); rootCid, parsed with
                // our copy, validates it and seeds the session.
                const [rootCidString, ...ipfsSubPathSegments] = ipfsPath.split("/");
                const rootCid = CID.parse(rootCidString);
                const ipfsSubPath = ipfsSubPathSegments.length > 0 ? ipfsSubPathSegments.join("/") : undefined;
                const timeoutMs = parseKuboStyleTimeoutMs(options?.timeout); // throws on unparseable timeout at call time
                // Our own option, not kubo-rpc-client's — strip it so it never reaches unixfs cat.
                const { bitswapSessionSeedScopeIpnsPubsubTopic, ...unixfsCatOptions } = options ?? {};

                return (async function* () {
                    // Bound the fetch's lifetime: honor the caller's signal AND the kubo-style
                    // timeout option, via one internal controller whose listeners/timer are always
                    // detached in the finally below (long-lived caller signals must not accumulate
                    // abort listeners across fetches). Set up inside the generator so the timer
                    // starts on first read, and nothing leaks if the iterable is never iterated.
                    const controller = new AbortController();
                    const callerSignal = options?.signal;
                    const abortFromCallerSignal = () => controller.abort(callerSignal?.reason);
                    if (callerSignal?.aborted) abortFromCallerSignal();
                    else callerSignal?.addEventListener("abort", abortFromCallerSignal, { once: true });
                    // The final stop() aborts this one (issue #345), see stopController above.
                    const abortFromStop = () =>
                        controller.abort(
                            new PKCError("ERR_HELIAS_STOPPING_OR_STOPPED", {
                                heliaKey: pkcOptions.key,
                                ipfsPath,
                                ...getHeliaDebugContext(helia)
                            })
                        );
                    if (stopController.signal.aborted) abortFromStop();
                    else stopController.signal.addEventListener("abort", abortFromStop, { once: true });
                    let markUnwound!: () => void;
                    const unwound = new Promise<void>((resolve) => (markUnwound = resolve));
                    inFlightCats.add(unwound);
                    const timeoutTimer =
                        timeoutMs !== undefined
                            ? setTimeout(
                                  () => controller.abort(new PKCError("ERR_FETCH_CID_P2P_TIMEOUT", { ipfsPath, timeoutMs })),
                                  timeoutMs
                              )
                            : undefined;
                    const noProvidersRetryWaiter = createNoProvidersRetryWaiter(rootCid, controller.signal);
                    try {
                        for (let attempt = 0; ; attempt++) {
                            const session = createSeededBitswapSession(rootCid, bitswapSessionSeedScopeIpnsPubsubTopic);
                            let yieldedAnyBytes = false;
                            try {
                                const catIterable = unixfs({ blockstore: session }).cat(asUnixfsRoot(rootCidString), {
                                    ...unixfsCatOptions,
                                    path: ipfsSubPath,
                                    signal: controller.signal
                                });
                                for await (const chunk of catIterable) {
                                    yieldedAnyBytes = true;
                                    yield chunk;
                                }
                                return;
                            } catch (catError) {
                                // Aborted (caller signal or our timeout): surface the abort reason so
                                // _fetchCidP2P sees ERR_FETCH_CID_P2P_TIMEOUT / the caller's reason
                                // rather than whatever AbortError the exporter threw mid-flight.
                                if (controller.signal.aborted)
                                    throw controller.signal.reason instanceof Error ? controller.signal.reason : catError;
                                // A session fails fast with InsufficientProvidersError when it finds ZERO
                                // providers (no connected peer to seed with + routing returned nothing).
                                // The pre-session broadcast want() would instead keep waiting for a
                                // provider to appear (e.g. a connection formed by a concurrent pubsub
                                // warmup, or a provider record that hasn't propagated to the routers
                                // yet) until the caller's timeout fired. Preserve those semantics: back
                                // off and retry with a fresh session — which re-snapshots connected-peer
                                // seeds and re-queries routing — until the signal/timeout fires. Never
                                // retry after bytes were yielded (the consumer already saw them;
                                // restarting the walk would duplicate output).
                                if (yieldedAnyBytes || !isCausedByInsufficientProviders(catError)) throw catError;
                                log.trace("Bitswap session found no providers for", ipfsPath, "- retrying, attempt", attempt + 1);
                            } finally {
                                // Also cancels the session's background provider top-up query instead of
                                // letting it run until maxProviders providers are found.
                                session.close();
                            }
                            await noProvidersRetryWaiter.wait(attempt);
                            if (controller.signal.aborted) {
                                if (controller.signal.reason instanceof Error) throw controller.signal.reason;
                                throw new PKCError("ERR_FETCH_CID_P2P_TIMEOUT", { ipfsPath, timeoutMs });
                            }
                        }
                    } finally {
                        noProvidersRetryWaiter.stop();
                        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
                        callerSignal?.removeEventListener("abort", abortFromCallerSignal);
                        stopController.signal.removeEventListener("abort", abortFromStop);
                        inFlightCats.delete(unwound);
                        markUnwound();
                    }
                })();
            },
            pubsub: {
                ls: async () => helia.libp2p.services.pubsub.getTopics(),
                peers: async (topic, options) => helia.libp2p.services.pubsub.getSubscribers(topic),
                publish: async (topic, data, options) => {
                    throwIfHeliaIsStoppingOrStopped();
                    // Route publish through the mesh, not fanout. Gossipsub fanout selection requires
                    // an outbound gossipsub stream to a topic peer (streamsOutbound check), and that
                    // stream is set up asynchronously after libp2p's connection event — so warmup can
                    // complete (getSubscribers(topic) > 0) while the outbound stream is still
                    // negotiating, leaving res.recipients empty. The mesh path doesn't race because
                    // gossipsub only emits gossipsub:graft once both ends have outbound streams. We
                    // subscribe locally to force a graft, wait for it via waitForMeshPeer (called
                    // inside warmupForTopic), then publish. wasAlreadySubscribed guard prevents
                    // tearing down a subscription owned by another caller.
                    const wasAlreadySubscribed = helia.libp2p.services.pubsub.getTopics().includes(topic);
                    if (!wasAlreadySubscribed) helia.libp2p.services.pubsub.subscribe(topic);
                    // A subscriber on this same node: a community hosted here, or a publication waiting for its
                    // challenge (issue #708). Kubo hands a node's own messages to its own subscribers, and the
                    // pkc RPC server relies on it to publish for its clients to the communities it hosts. Gossipsub
                    // does not (emitSelf is off, so other peers' copies are not echoed back either).
                    const hasLocalSubscriber = pubsubEventHandler.listenerCount(topic) > 0;
                    try {
                        await warmupForTopic(topic, options);
                        try {
                            const res = await helia.libp2p.services.pubsub.publish(topic, data);
                            log(
                                "Published new data to pubsub topic (string, e.g. community address)",
                                topic,
                                "Direct gossipsub recipients (libp2p peer IDs, NOT signer/community addresses):",
                                res.recipients.map((p) => p.toString())
                            );
                        } catch (e) {
                            // Nobody else on the topic is not a failure when the subscriber is here
                            if (!(hasLocalSubscriber && e instanceof Error && e.message.includes("NoPeersSubscribedToTopic"))) throw e;
                        }
                        if (hasLocalSubscriber) {
                            const localMessage = { data, topic, type: "signed", from: helia.libp2p.peerId };
                            // After this call returns, as a message arriving from the network would
                            setTimeout(() => pubsubEventHandler.emit(topic, localMessage), 0);
                        }
                    } finally {
                        if (!wasAlreadySubscribed) helia.libp2p.services.pubsub.unsubscribe(topic);
                    }
                },
                subscribe: async (topic, handler, options) => {
                    throwIfHeliaIsStoppingOrStopped();
                    // Reject a second subscribe of the same handler like kubo-rpc-client does; the client
                    // manager reads this as "already subscribed". Registering it again left a copy that the
                    // single unsubscribe never removed, keeping the topic subscribed and the publication
                    // that owns the handler reachable (a single libp2p-js client is listed twice as a provider)
                    if ((pubsubEventHandler.listeners(topic) as unknown[]).includes(handler))
                        throw new Error(`Already subscribed to ${topic} with this handler`);
                    //@ts-expect-error
                    pubsubEventHandler.on(topic, handler);
                    // Start warmup BEFORE native subscribe so the caller's abort signal lands
                    // on the promise stored in warmupPromisesByTopic. The monkey-patched
                    // pubsub.subscribe below also fires warmupForTopic, but with no options;
                    // if it ran first the dedup map would hold a signal-less promise and the
                    // caller's signal would be silently dropped. warmupForTopic returns
                    // synchronously up to connectToPubsubPeers's first await, so by the time
                    // its internal mesh-wait runs, the native subscribe call below has already
                    // added us to gossipsub's topic set (mesh edges only form for topics we're
                    // locally subscribed to).
                    const warmupPromise = warmupForTopic(topic, options);
                    helia.libp2p.services.pubsub.subscribe(topic);
                    try {
                        await warmupPromise;
                    } catch (e) {
                        // Undo the registration, or a retry of the same handler is rejected as "Already
                        // subscribed" above, which the client manager reads as success, and warmup never reruns
                        //@ts-expect-error
                        pubsubEventHandler.removeListener(topic, handler);
                        if (pubsubEventHandler.listenerCount(topic) === 0) helia.libp2p.services.pubsub.unsubscribe(topic);
                        throw e;
                    }
                },
                unsubscribe: async (topic, handler, options) => {
                    throwIfHeliaIsStoppingOrStopped();
                    //@ts-expect-error
                    pubsubEventHandler.removeListener(topic, handler);
                    if (pubsubEventHandler.listenerCount(topic) === 0) helia.libp2p.services.pubsub.unsubscribe(topic);
                }
            },
            // Walks the path through the directory blocks and stats the target's root block only, so an unchanged
            // target costs no network: every block on the way is already in the blockstore (issue #312)
            async resolve(ipfsPath: string, options) {
                throwIfHeliaIsStoppingOrStopped();
                const [rootCidString, ...subPathSegments] = ipfsPath.replace(/^\/ipfs\//, "").split("/");
                const timeoutMs = parseKuboStyleTimeoutMs(options?.timeout);
                // One internal controller, its listeners detached in the finally: the caller's and the stop signals are
                // long-lived, so they must not accumulate a listener per resolve
                const controller = new AbortController();
                const callerSignal = options?.signal;
                const abortFromCaller = () => controller.abort(callerSignal?.reason);
                const abortFromStop = () =>
                    controller.abort(new PKCError("ERR_HELIAS_STOPPING_OR_STOPPED", { heliaKey: pkcOptions.key, ipfsPath }));
                if (callerSignal?.aborted) abortFromCaller();
                else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
                if (stopController.signal.aborted) abortFromStop();
                else stopController.signal.addEventListener("abort", abortFromStop, { once: true });
                const timeoutTimer =
                    timeoutMs !== undefined
                        ? setTimeout(() => controller.abort(new PKCError("ERR_FETCH_CID_P2P_TIMEOUT", { ipfsPath, timeoutMs })), timeoutMs)
                        : undefined;
                try {
                    const rootCid = CID.parse(rootCidString);
                    // A changed folder's directory blocks are not local, so the walk fetches them: through a session, as
                    // cat() does, and retrying a session that found no providers the same way
                    for (let attempt = 0; ; attempt++) {
                        const session = createSeededBitswapSession(rootCid, options?.bitswapSessionSeedScopeIpnsPubsubTopic);
                        try {
                            const stats = await unixfs({ blockstore: session }).stat(asUnixfsRoot(rootCidString), {
                                path: subPathSegments.length > 0 ? subPathSegments.join("/") : undefined,
                                signal: controller.signal
                            });
                            return `/ipfs/${stats.cid.toString()}`;
                        } catch (e) {
                            if (controller.signal.aborted) throw controller.signal.reason instanceof Error ? controller.signal.reason : e;
                            if (!isCausedByInsufficientProviders(e)) throw e;
                            log.trace("Bitswap session found no providers for", ipfsPath, "- retrying, attempt", attempt + 1);
                        } finally {
                            session.close();
                        }
                        await delayAbortable(Math.min(SESSION_NO_PROVIDERS_RETRY_BASE_DELAY_MS * 2 ** attempt, 8_000), controller.signal);
                        if (controller.signal.aborted) {
                            if (controller.signal.reason instanceof Error) throw controller.signal.reason;
                            throw new PKCError("ERR_FETCH_CID_P2P_TIMEOUT", { ipfsPath, timeoutMs });
                        }
                    }
                } finally {
                    if (timeoutTimer) clearTimeout(timeoutTimer);
                    callerSignal?.removeEventListener("abort", abortFromCaller);
                    stopController.signal.removeEventListener("abort", abortFromStop);
                }
            },
            async add(
                entry: Parameters<Libp2pJsClient["heliaWithKuboRpcClientFunctions"]["add"]>[0], // More specific types will be checked internally
                options?: Parameters<Libp2pJsClient["heliaWithKuboRpcClientFunctions"]["add"]>[1]
            ): Promise<AddResult> {
                throw Error("Helia 'add' is not supported at the moment in pkc-js API");
            },
            ipnsRecordArrivals: {
                subscribe: ({ pubsubTopic, listener }: { pubsubTopic: string; listener: IpnsRecordArrivalListener }) => {
                    const listeners = ipnsRecordArrivalListeners.get(pubsubTopic) ?? new Set<IpnsRecordArrivalListener>();
                    listeners.add(listener);
                    ipnsRecordArrivalListeners.set(pubsubTopic, listeners);
                },
                unsubscribe: ({ pubsubTopic, listener }: { pubsubTopic: string; listener: IpnsRecordArrivalListener }) => {
                    const listeners = ipnsRecordArrivalListeners.get(pubsubTopic);
                    if (!listeners) return;
                    listeners.delete(listener);
                    if (listeners.size === 0) ipnsRecordArrivalListeners.delete(pubsubTopic);
                }
            },
            isIpnsPushChannelHealthy: ({ pubsubTopic }: { pubsubTopic: string }) => isIpnsPushChannelHealthy(pubsubTopic),
            async stop(options) {
                const clientFromMap = libp2pJsClients[pkcOptions.key];
                if (!clientFromMap) return; // already been stopped
                if (clientFromMap.countOfUsesOfInstance <= 0) return; // stop already in progress or over-released
                clientFromMap.countOfUsesOfInstance--;
                if (clientFromMap.countOfUsesOfInstance === 0) {
                    // Remove from the lookup map BEFORE awaiting helia.stop() so a concurrent
                    // createLibp2pJsClientOrUseExistingOne() can't grab a mid-stopping client.
                    delete libp2pJsClients[pkcOptions.key];

                    // Update loops unsubscribe their own arrival listeners on stop; clearing here
                    // covers loops torn down after the shared client's final release.
                    ipnsRecordArrivalListeners.clear();
                    ipnsPushChannel.lastValidRecordArrivalMs.clear();
                    ipnsPushChannel.routingKeyByTopic.clear();
                    ipnsPushChannel.highestKnownSequenceByTopic.clear();

                    // Tear down the IPNS pubsub router's internal subscription state.
                    // PubSubIPNSRouting (@helia/ipns) implements Startable and tracks its own
                    // subscriptions list and fetch topology — without stop() those leak past helia.
                    for (const router of ipnsNameResolver.routers) {
                        const lifecycle = router as { stop?: () => void | Promise<void> };
                        if (typeof lifecycle.stop === "function") {
                            try {
                                await lifecycle.stop();
                            } catch (e) {
                                log.error("Error stopping IPNS router", ipnsRouterTag(router), e);
                            }
                        }
                    }

                    for (const topic of helia.libp2p.services.pubsub.getTopics()) helia.libp2p.services.pubsub.unsubscribe(topic);

                    // End every in-flight cat() and let it unwind (close its bitswap session, run
                    // its finally) before helia goes down, so nothing fetch-related runs or logs
                    // after stop() resolves (issue #345).
                    stopController.abort();
                    if (inFlightCats.size > 0) {
                        const unwindTimeout = new AbortController();
                        const allUnwound = Promise.all([...inFlightCats]).then(() => "unwound" as const);
                        const timedOut = delayAbortable(IN_FLIGHT_CATS_UNWIND_TIMEOUT_MS, unwindTimeout.signal).then(
                            () => "timed out" as const
                        );
                        const outcome = await Promise.race([allUnwound, timedOut]);
                        unwindTimeout.abort();
                        if (outcome === "timed out")
                            log.error(
                                "Timed out waiting for",
                                inFlightCats.size,
                                "in-flight cat() call(s) to unwind before stopping helia"
                            );
                    }

                    // The communities this node hosts: their timers and requests end before the storage they read closes
                    for (const onStop of clientFromMap._host?.onStop ?? []) {
                        try {
                            await onStop();
                        } catch (e) {
                            log.error("Error ending a community host's work before stopping helia", e);
                        }
                    }

                    // Force-reset open transport connections before stopping helia. helia.stop()
                    // closes them gracefully (the TCP transport calls socket.destroySoon(), which waits
                    // for the peer's FIN), so a slow or unresponsive remote peer can leave the underlying
                    // socket lingering in FIN_WAIT for tens of seconds — long enough to keep the Node
                    // process alive past pkc.destroy()'s teardown budget (see test/node/pkc/hanging.pkc.test.ts).
                    // abort() sends RST and destroys the socket immediately, making teardown bounded
                    // regardless of peer responsiveness. This only runs on the final release of the helia
                    // instance (countOfUsesOfInstance === 0), so no other consumer needs these connections.
                    for (const connection of helia.libp2p.getConnections()) {
                        try {
                            connection.abort(new Error("pkc-js libp2p instance is stopping"));
                        } catch (e) {
                            log.error("Error aborting libp2p connection during stop", e);
                        }
                    }

                    try {
                        await helia.stop();
                    } catch (e) {
                        log.error("Error stopping helia", e);
                    }

                    // helia.stop() does not touch the blockstore: blockstore-fs/idb expose
                    // open()/close() rather than the Startable start()/stop() that helia's
                    // start(...) helper looks for, so the file handles and IDB connection are ours
                    // to release.
                    try {
                        await closeBlockstore();
                    } catch (e) {
                        log.error("Error closing blockstore", e);
                    }

                    log("Helia/libp2p-js stopped with key", pkcOptions.key, "and peer id", helia.libp2p.peerId.toString());
                }
            }
        };

        const originalSubscribe = helia.libp2p.services.pubsub.subscribe.bind(helia.libp2p.services.pubsub);

        // Monkey-patch the native pubsub.subscribe so internal callers (notably @helia/ipns) also
        // get peer warmup. Sync return preserves the gossipsub contract; warmup runs fire-and-forget
        // here and shares its in-flight promise with awaitable callers via warmupForTopic's dedup map.
        helia.libp2p.services.pubsub.subscribe = (topic) => {
            throwIfHeliaIsStoppingOrStopped();
            warmupForTopic(topic).catch((err) => log.error("warmup failed for topic", topic, err));
            originalSubscribe(topic);
        };

        const fullInstanceWithOptions = {
            helia,
            heliaWithKuboRpcClientFunctions: heliaWithKuboRpcClientShape,
            heliaUnixfs: heliaFs,
            heliaIpnsRouter: ipnsNameResolver,
            mergedHeliaOptions: mergedHeliaInit,
            countOfUsesOfInstance: 1,
            libp2pJsClientsOptions: pkcOptions,
            key: pkcOptions.key,
            ipnsPushChannel,
            host:
                hostStorage && hostBlockstore
                    ? { storage: hostStorage, blockstore: hostBlockstore, ipnsPubsubRouter, hostedTopics, onStop: [] }
                    : undefined
        };

        const client = new Libp2pJsClient(fullInstanceWithOptions);

        log("Helia/libp2p-js started with key", pkcOptions.key, "and peer id", helia.libp2p.peerId.toString());

        libp2pJsClients[pkcOptions.key] = client;

        return client;
    })().catch(async (creationError) => {
        // The client never reached libp2pJsClients, so stop() can't be called on it: release
        // whatever this factory started before rethrowing (mirrors the final-release path in stop()).
        if (startedHelia) {
            // The `libp2p` getter throws NotStartedError if start() failed before the libp2p mixin
            // ran, in which case there is nothing to abort.
            let connections: Connection[] = [];
            try {
                connections = startedHelia.libp2p.getConnections();
            } catch {}
            for (const connection of connections) {
                try {
                    connection.abort(new Error("pkc-js libp2p instance failed to initialize"));
                } catch (e) {
                    log.error("Error aborting libp2p connection during failed initialization", e);
                }
            }
            try {
                await startedHelia.stop();
            } catch (e) {
                log.error("Error stopping helia after failed initialization", e);
            }
        }
        try {
            await closeBlockstore();
        } catch (e) {
            log.error("Error closing blockstore after failed initialization", e);
        }
        throw creationError;
    });

    const createdClientPromise = creatingLibp2pJsClients[pkcOptions.key];
    if (!createdClientPromise) throw new Error("Missing creation promise after initialization");

    try {
        return await createdClientPromise;
    } finally {
        delete creatingLibp2pJsClients[pkcOptions.key];
    }
}
