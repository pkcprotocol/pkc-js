import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";
import * as Digest from "multiformats/hashes/digest";
import { Key } from "interface-datastore";
import { importer } from "ipfs-unixfs-importer";
import { privateKeyFromProtobuf } from "@libp2p/crypto/keys";
import { peerIdFromString } from "@libp2p/peer-id";
import { createIPNSRecord, marshalIPNSRecord, multihashToIPNSRoutingKey, unmarshalIPNSRecord, type IPNSRecord } from "ipns";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { ipnsNameToIpnsOverPubsubTopic, pubsubTopicToDhtKey } from "../../../../util.js";
import type { Libp2pJsClient, Libp2pJsClientHost } from "../../../../helia/libp2pjsClient.js";
import type { ProvideToRoutersOptions } from "../../../../helia/helia-for-pkc.js";
import { newestHeldForeignIpnsRecord, type IpnsPubsubLocalStore } from "../../../../helia/util.js";
import { foreignIpnsRecordKey, hostIpnsRecordKey, readForeignIpnsRecord } from "../../helia-host/host-storage.js";
import type { LocalCommunity } from "../local-community.js";
import { readStoredIpnsSequence } from "../local-community/ipns-publishing.js";
import { MFS_SHARD_SPLIT_THRESHOLD_BYTES, bucketOfPath, buildPostUpdateFiles } from "../local-community/post-updates-bucket.js";
import { connectionCriticalCids } from "../local-community/reprovide-on-address-change.js";
import { patchUnixFsDirectory } from "../local-community/unixfs-directory-patch.js";
import type { CommunityIpfsBackend } from "./types.js";

// A community hosted on the PKC's own in-process Helia node (issue #708), instead of a Kubo daemon.
//
// What it keeps, and where:
//   blocks       the host-owned tier of the node's blockstore (never evicted; the LRU tier holds what the node fetched)
//   postUpdates  per community, the cid of each bucket directory, in the node's datastore. A bucket is patched in
//                process with the same patcher the Kubo backend uses before its CAR import, so the cids are the same.
//   IPNS         each record this node publishes or serves, in the datastore, and in @helia/ipns's local store so the
//                IPNS-over-pubsub fetch lookup answers with it
//
// Nothing is unpinned or garbage collected during the #708 comparison: unpin() lets go of nothing. Purged content is
// deleted outright (removeBlocks), as the purge promises.

const TREE_KEY_PREFIX = "/pkc/post-updates-tree/";
const LAST_FULL_REPROVIDE_KEY = new Key("/pkc/last-full-reprovide-at");
// Kubo's reprovide interval (Provide.DHT.Interval) and first-run delay, which the routers' 24h record lifetime needs
const FULL_REPROVIDE_INTERVAL_MS = 22 * 60 * 60 * 1000;
const FIRST_FULL_REPROVIDE_DELAY_MS = 60 * 1000;
// A full reprovide in which a request failed is run again after the first delay, doubled after each failure up to the last.
// It goes on until every request succeeds: records from before the outage last 24h at most. At the longest delay, a router
// that is gone for good costs the others four announcements of every block a day
const FULL_REPROVIDE_FIRST_RETRY_MS = 10 * 60 * 1000;
const FULL_REPROVIDE_LONGEST_RETRY_MS = 6 * 60 * 60 * 1000;
// How long getIpnsRecord looks for a foreign record on the network before it settles for what the node holds
const FOREIGN_RECORD_LOOKUP_TIMEOUT_MS = 20 * 1000;
// How long new cids wait to be announced together, and how many make a request on their own
const PROVIDE_BATCH_DELAY_MS = 1000;
const PROVIDE_BATCH_SIZE = 100;
// Kubo's default IPNS record lifetime (Ipns.RecordLifetime)
const IPNS_RECORD_LIFETIME_MS = 48 * 60 * 60 * 1000;

const textEncoder = new TextEncoder();

type TreeState = { buckets: Record<string, string> };

// Per Helia node, not per community: one queue, one reprovide timer
type NodeState = {
    queued: Set<string>;
    flushTimer: ReturnType<typeof setTimeout> | undefined;
    flushing: Promise<void> | undefined;
    treeLocks: Map<string, Promise<unknown>>;
    // By community address: each community re-announces its own topics when the node's addresses change
    lastAnnouncedAddrs: Map<string, string>;
    reprovideTimer: ReturnType<typeof setTimeout> | undefined;
    // How many full reprovides in a row had a failed request
    failedReprovides: number;
    // The node is stopping: its datastore closes next, so nothing here may touch it or start a request again
    stopped: boolean;
};
const nodeStates = new WeakMap<Libp2pJsClient, NodeState>();

function libp2pJsClientOf(community: LocalCommunity): Libp2pJsClient & { _host: Libp2pJsClientHost } {
    const client = community._clientsManager.getDefaultKuboRpcClientOrHelia();
    if (!("_helia" in client) || !client._host)
        throw Error(`Community ${community.address} has no libp2p-js node that can host: it needs Node and a dataPath`);
    return client as Libp2pJsClient & { _host: Libp2pJsClientHost };
}

function nodeStateOf(community: LocalCommunity): { client: Libp2pJsClient & { _host: Libp2pJsClientHost }; state: NodeState } {
    const client = libp2pJsClientOf(community);
    let state = nodeStates.get(client);
    if (!state) {
        state = {
            queued: new Set(),
            flushTimer: undefined,
            flushing: undefined,
            treeLocks: new Map(),
            lastAnnouncedAddrs: new Map(),
            reprovideTimer: undefined,
            failedReprovides: 0,
            stopped: false
        };
        nodeStates.set(client, state);
        const createdState = state;
        client._host.onStop.push(async () => {
            createdState.stopped = true;
            if (createdState.flushTimer) clearTimeout(createdState.flushTimer);
            if (createdState.reprovideTimer) clearTimeout(createdState.reprovideTimer);
        });
        if (client._helia.libp2p.getMultiaddrs().length === 0)
            community._log.error(
                `The libp2p-js node of key ${client.key} hosts communities but listens on no address, so only peers it dials itself can reach them. Pass libp2pJsClientsOptions[].libp2pOptions.addresses.listen to let readers connect`
            );
        scheduleFullReprovide({ client, state, log: community._log });
    }
    return { client, state };
}

// ---- Announcing ----

// Announces the cids through the node's content routers, which sign the records and send up to 100 cids per request.
// Waits for every router and never throws: a router that fails does not keep the others from being announced to.
// Returns the failed requests.
async function announce({
    client,
    state,
    cids,
    log
}: {
    client: Libp2pJsClient;
    state: NodeState;
    cids: CID[];
    log: Logger;
}): Promise<{ routerUrl?: string; error: unknown }[]> {
    const failures: { routerUrl?: string; error: unknown }[] = [];
    // The cids of one request fail with one error object
    const seen = new Set<unknown>();
    const onFailure = ({ routerUrl, error }: { routerUrl?: string; error: unknown }) => {
        // Stopping the node ends its requests: not a router's failure
        if (state.stopped || seen.has(error)) return;
        seen.add(error);
        failures.push({ routerUrl, error });
        log.trace("Failed to announce cids to router", routerUrl, error);
    };
    const options: ProvideToRoutersOptions = { onRouterFailure: onFailure };
    // One request per router at a time: sending a full reprovide's requests ten at once doubled the event loop's delay and
    // the memory it takes
    for (let i = 0; i < cids.length && !state.stopped; i += PROVIDE_BATCH_SIZE)
        await Promise.all(
            cids.slice(i, i + PROVIDE_BATCH_SIZE).map((cid) =>
                // Throws only for a content router the caller added through libp2pOptions.services, which takes no onRouterFailure
                client._helia.libp2p.contentRouting.provide(cid, options).catch((error: unknown) => onFailure({ error }))
            )
        );
    return failures;
}

async function flushProvideQueue({ client, state, log }: { client: Libp2pJsClient; state: NodeState; log: Logger }): Promise<void> {
    if (state.flushTimer) clearTimeout(state.flushTimer);
    state.flushTimer = undefined;
    // One flush at a time; cids queued meanwhile go in the next
    while (state.flushing) await state.flushing;
    if (state.queued.size === 0) return;
    const cids = [...state.queued];
    state.queued.clear();
    state.flushing = (async () => {
        await announce({ client, state, cids: cids.map((cid) => CID.parse(cid)), log });
    })().finally(() => {
        state.flushing = undefined;
    });
    await state.flushing;
}

async function provide({ community, cids, wait }: { community: LocalCommunity; cids: string[]; wait: boolean }) {
    const { client, state } = nodeStateOf(community);
    for (const cid of cids) state.queued.add(cid);
    if (wait) await flushProvideQueue({ client, state, log: community._log });
    // A full request goes out now, but the caller does not wait for it. While one is on its way, the timer sends the rest
    else if (state.queued.size >= PROVIDE_BATCH_SIZE && !state.flushing) void flushProvideQueue({ client, state, log: community._log });
    else if (!state.flushTimer && !state.stopped)
        state.flushTimer = setTimeout(
            () => void flushProvideQueue({ client, state, log: community._log }),
            PROVIDE_BATCH_DELAY_MS
        ).unref?.() as ReturnType<typeof setTimeout> | undefined;
}

// Every block the node owns, every 22h like Kubo's reprovider, the first time a minute after start unless the last
// full reprovide (kept in the datastore) is recent
// Announces every block the node owns, and remembers when (exported for the benchmarks)
export async function reprovideOwnedBlocks({ community }: { community: LocalCommunity }) {
    const { client, state } = nodeStateOf(community);
    return reprovideOwnedBlocksOfNode({ client, state, log: community._log });
}

// How many owned blocks one step of a full reprovide reads from the index and announces before it yields to the event
// loop: ten requests of 100 per router, so a publish cycle running meanwhile waits at most one step
const FULL_REPROVIDE_STEP = 1000;

async function reprovideOwnedBlocksOfNode({
    client,
    state,
    log
}: {
    client: Libp2pJsClient & { _host: Libp2pJsClientHost };
    state: NodeState;
    log: Logger;
}) {
    const startedAt = performance.now();
    let cids = 0;
    let failures = 0;
    // From the index of owned blocks, a page at a time: listing the blockstore itself would read every block back
    for (const page of client._host.storage.datastore.ownedBlocks.pages(FULL_REPROVIDE_STEP)) {
        // Announced by multihash, as Kubo's reprovider does (CIDv1 raw); routers match a cid of any codec to it
        const failed = await announce({
            client,
            state,
            cids: page.map((multihash) => CID.createV1(raw.code, Digest.decode(multihash))),
            log
        });
        cids += page.length;
        failures += failed.length;
        await new Promise((resolve) => setImmediate(resolve));
        // Before the next page is read from a datastore that is about to close
        if (state.stopped) return { cids, failures, ms: Math.round(performance.now() - startedAt) };
    }
    if (failures === 0) recordFullReprovide(client);
    return { cids, failures, ms: Math.round(performance.now() - startedAt) };
}

function recordFullReprovide(client: Libp2pJsClient & { _host: Libp2pJsClientHost }) {
    client._host.storage.datastore.put(LAST_FULL_REPROVIDE_KEY, textEncoder.encode(String(Date.now())));
}

// When the next full reprovide is due. A node that never did one counts from its first start: every block was announced
// when it was added, so it needs one only once the routers' 24h records of those announcements run out. Never sooner
// than FIRST_FULL_REPROVIDE_DELAY_MS after a start, so starting does not compete with it.
export function fullReprovideDueInMs({ lastFullReprovideAt, now }: { lastFullReprovideAt: number; now: number }): number {
    return Math.max(FIRST_FULL_REPROVIDE_DELAY_MS, lastFullReprovideAt + FULL_REPROVIDE_INTERVAL_MS - now);
}

// When to try again after `failedReprovides` full reprovides in a row had a failed request
export function fullReprovideRetryInMs(failedReprovides: number): number {
    return Math.min(FULL_REPROVIDE_LONGEST_RETRY_MS, FULL_REPROVIDE_FIRST_RETRY_MS * 2 ** (failedReprovides - 1));
}

function scheduleFullReprovide({
    client,
    state,
    log
}: {
    client: Libp2pJsClient & { _host: Libp2pJsClientHost };
    state: NodeState;
    log: Logger;
}) {
    const datastore = client._host.storage.datastore;
    // First start: recorded as if it had just reprovided (see fullReprovideDueInMs)
    if (!datastore.has(LAST_FULL_REPROVIDE_KEY)) recordFullReprovide(client);
    const lastFullReprovideAt = Number(new TextDecoder().decode(datastore.get(LAST_FULL_REPROVIDE_KEY)));
    const dueInMs =
        state.failedReprovides > 0
            ? fullReprovideRetryInMs(state.failedReprovides)
            : fullReprovideDueInMs({ lastFullReprovideAt, now: Date.now() });
    state.reprovideTimer = setTimeout(async () => {
        if (state.stopped) return;
        let complete = false;
        try {
            const result = await reprovideOwnedBlocksOfNode({ client, state, log });
            complete = result.failures === 0;
            if (!state.stopped)
                log(`Reprovided ${result.cids} owned blocks to the routers in ${result.ms} ms, ${result.failures} requests failed`);
        } catch (e) {
            log.error("Failed to reprovide the owned blocks", e);
        }
        if (state.stopped) return;
        state.failedReprovides = complete ? 0 : state.failedReprovides + 1;
        scheduleFullReprovide({ client, state, log });
    }, dueInMs);
    state.reprovideTimer.unref?.();
}

// ---- Blocks ----

// The importer settings of kubo's `add` defaults, as calculateIpfsCid uses, so a cid is the same on both backends
async function addBytesToOwned(host: Libp2pJsClientHost, bytes: Uint8Array): Promise<CID> {
    let root: CID | undefined;
    for await (const entry of importer(
        [{ content: bytes }],
        { put: async (cid: CID, block: Uint8Array) => (await host.blockstore.putOwned(cid, block), cid) },
        { profile: "unixfs-v0-2015" }
    ))
        root = entry.cid;
    if (!root) throw Error("The importer returned no cid");
    return root;
}

async function getOwnedBytes(host: Libp2pJsClientHost, cid: CID): Promise<Uint8Array> {
    return host.blockstore.getBytes(cid);
}

// ---- The postUpdates tree ----

const treeKey = (address: string) => new Key(TREE_KEY_PREFIX + address);

function readTree(host: Libp2pJsClientHost, address: string): TreeState | undefined {
    const key = treeKey(address);
    if (!host.storage.datastore.has(key)) return undefined;
    return JSON.parse(new TextDecoder().decode(host.storage.datastore.get(key)));
}

function writeTree(host: Libp2pJsClientHost, address: string, tree: TreeState) {
    host.storage.datastore.put(treeKey(address), textEncoder.encode(JSON.stringify(tree)));
}

// A community's tree changes one operation at a time: a write and a removal must not read the same bucket and both
// write it back
async function withTreeLock<T>(community: LocalCommunity, run: () => Promise<T>): Promise<T> {
    const { state } = nodeStateOf(community);
    const previous = state.treeLocks.get(community.address) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(run);
    state.treeLocks.set(community.address, current);
    try {
        return await current;
    } finally {
        if (state.treeLocks.get(community.address) === current) state.treeLocks.delete(community.address);
    }
}

// A UnixFS directory with no entries: the bucket of a community whose posts were all purged
const EMPTY_DIRECTORY_CID = "QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn";

// "/<address>/postUpdates/<bucket>/<postCid>[/update]" -> bucket and post cid
function parsePostUpdatesPath(community: LocalCommunity, mfsPath: string): { bucket: number; postCid: string } | undefined {
    const parts = mfsPath.split("/").filter(Boolean);
    if (parts[0] !== community.address || parts[1] !== "postUpdates" || parts.length < 4) return undefined;
    return { bucket: Number(parts[2]), postCid: parts[3] };
}

// ---- IPNS ----

const ipnsDatastoreKey = hostIpnsRecordKey;

function routingKeyOf(ipnsName: string): Uint8Array {
    return multihashToIPNSRoutingKey(peerIdFromString(ipnsName).toMultihash());
}

// The IPNS-over-pubsub router answers @libp2p/fetch lookups from @helia/ipns's local store, which its put() does not
// write. Reached through the router instance because @helia/ipns does not export that store.
function ipnsLocalStoreOf(host: Libp2pJsClientHost): IpnsPubsubLocalStore {
    const localStore = (host.ipnsPubsubRouter as unknown as { localStore?: IpnsPubsubLocalStore }).localStore;
    if (!localStore || typeof localStore.put !== "function")
        throw Error("The IPNS-over-pubsub router has no local store to serve records from");
    return localStore;
}

async function storeAndServeIpnsRecord({
    community,
    ipnsName,
    datastoreKey,
    marshaledRecord
}: {
    community: LocalCommunity;
    ipnsName: string;
    datastoreKey: Key;
    marshaledRecord: Uint8Array;
}) {
    const { client } = nodeStateOf(community);
    const host = client._host;
    host.storage.datastore.put(datastoreKey, marshaledRecord);
    const routingKey = routingKeyOf(ipnsName);
    await ipnsLocalStoreOf(host).put(routingKey, marshaledRecord);
    // In the topic's mesh, so a reader that subscribes is answered by fetch and gets each new record pushed
    const topic = ipnsNameToIpnsOverPubsubTopic(ipnsName);
    const pubsub = client._helia.libp2p.services.pubsub;
    if (!pubsub.getTopics().includes(topic)) pubsub.subscribe(topic);
    try {
        await host.ipnsPubsubRouter.put(routingKey, marshaledRecord);
    } catch (e) {
        // No subscriber yet is normal; a reader that joins later fetches the record from the local store
        community._log.trace("IPNS-over-pubsub publish of", ipnsName, "reached nobody", e);
    }
}

function parseTtlNs(ttl: string): bigint {
    const match = /^(\d+)ms$/.exec(ttl);
    if (!match) throw Error(`Unsupported IPNS ttl ${ttl}, expected <n>ms`);
    return BigInt(match[1]) * 1_000_000n;
}

export const heliaCommunityIpfsBackend: CommunityIpfsBackend = {
    kind: "helia",

    async addContent({ community, content, provide: provideMode }) {
        const { client } = nodeStateOf(community);
        const cid = await addBytesToOwned(client._host, textEncoder.encode(content));
        await provide({ community, cids: [cid.toString()], wait: provideMode === "await" });
        return { path: cid.toString(), cid };
    },

    async storePubsubTopicRoutingBlocks({ community, pubsubTopics, log }) {
        const { client } = nodeStateOf(community);
        const cids: string[] = [];
        for (const pubsubTopic of pubsubTopics) {
            try {
                const bytes = textEncoder.encode(`floodsub:${pubsubTopic}`);
                const cid = CID.createV1(raw.code, await sha256.digest(bytes));
                await client._host.blockstore.putOwned(cid, bytes);
                cids.push(cid.toString());
            } catch (error) {
                log.error("_providePubsubTopicRoutingCidsIfNeeded: Failed to store pubsub topic routing block", {
                    topic: pubsubTopic,
                    error
                });
            }
        }
        await provide({ community, cids, wait: true });
    },

    async isPinned({ community, cid }) {
        return nodeStateOf(community).client._host.blockstore.owned.has(CID.parse(cid));
    },

    // Nothing is let go of during the #708 comparison; retention with reference counting comes before merge
    async unpin() {
        return "unpinned";
    },

    async removeBlocks({ community, cids }) {
        const { client } = nodeStateOf(community);
        const removed: string[] = [];
        for (const cidString of cids) {
            const cid = CID.parse(cidString);
            await client._host.blockstore.delete(cid);
            removed.push(cid.version === 0 ? cid.toString() : cid.toV0().toString());
        }
        return removed;
    },

    async cleanUpRepoIfDue() {},

    async reprovideOnAddressChangeIfDue({ community }) {
        const { client, state } = nodeStateOf(community);
        const addrs = client._helia.libp2p.getMultiaddrs().map(String).sort().join(",");
        const lastAnnounced = state.lastAnnouncedAddrs.get(community.address);
        state.lastAnnouncedAddrs.set(community.address, addrs);
        // The first call only notes the addresses: start() has just announced these cids with them
        if (lastAnnounced === undefined || lastAnnounced === addrs) return;
        const cids = connectionCriticalCids(community);
        // Readers of a delegated community look up its anchor first, whose record this node serves (putForeignIpnsRecord)
        const anchorName = community.anchor?.publicKey;
        if (anchorName && readForeignIpnsRecord(client._host.storage, anchorName))
            cids.push(pubsubTopicToDhtKey(ipnsNameToIpnsOverPubsubTopic(anchorName)));
        await provide({ community, cids, wait: true });
    },

    async ensureSignerKey() {},

    async removeSignerKey({ community }) {
        const { client } = nodeStateOf(community);
        if (community.signer?.address) client._host.storage.datastore.delete(ipnsDatastoreKey(community.signer.address));
    },

    async publishIpnsRecord({ community, path, ttl }) {
        const { client } = nodeStateOf(community);
        if (!community.signer.ipfsKey) throw Error("community.signer.ipfsKey is not defined");
        const privateKey = privateKeyFromProtobuf(community.signer.ipfsKey);
        const ipnsName = community.signer.address;
        // Above the sequence stored in the community's DB (it moves with the community, issue #553) and above the
        // record this node holds itself
        const stored = readStoredIpnsSequence(community);
        const datastoreKey = ipnsDatastoreKey(ipnsName);
        const held = client._host.storage.datastore.has(datastoreKey)
            ? unmarshalIPNSRecord(client._host.storage.datastore.get(datastoreKey)).sequence
            : undefined;
        const sequence = [stored, held].reduce<bigint>((max, value) => (value !== undefined && value > max ? value : max), -1n) + 1n;
        // An /ipfs/ path, as Kubo's name.publish makes of a cid: given a bare cid, the ipns library turns it into a CIDv1
        // path, and readers would see another updateCid than the one the community published
        const value = path.startsWith("/") ? path : `/ipfs/${path}`;
        const record = await createIPNSRecord(privateKey, value, sequence, IPNS_RECORD_LIFETIME_MS, { ttlNs: parseTtlNs(ttl) });
        await storeAndServeIpnsRecord({ community, ipnsName, datastoreKey, marshaledRecord: marshalIPNSRecord(record) });
        return { name: ipnsName, value };
    },

    async getIpnsRecord({ community, ipnsName }): Promise<IPNSRecord> {
        const { client } = nodeStateOf(community);
        const datastoreKey = ipnsDatastoreKey(ipnsName);
        if (client._host.storage.datastore.has(datastoreKey)) return unmarshalIPNSRecord(client._host.storage.datastore.get(datastoreKey));
        // Not ours (an anchor record). Resolving the name puts the newest record the network has in the local store, where
        // it is compared with the one this node serves for its owner, if any
        try {
            for await (const _value of client.heliaWithKuboRpcClientFunctions.name.resolve(ipnsName, {
                nocache: true,
                signal: AbortSignal.timeout(FOREIGN_RECORD_LOOKUP_TIMEOUT_MS)
            }))
                break;
        } catch (e) {
            community._log.trace("Did not resolve", ipnsName, "on the network", e);
        }
        const newest = await newestHeldForeignIpnsRecord({
            localStore: ipnsLocalStoreOf(client._host),
            routingKey: routingKeyOf(ipnsName),
            foreignRecord: readForeignIpnsRecord(client._host.storage, ipnsName)
        });
        if (!newest) throw Error(`No IPNS record found for ${ipnsName}`);
        return unmarshalIPNSRecord(newest);
    },

    async putForeignIpnsRecord({ community, ipnsName, recordBytes }) {
        await storeAndServeIpnsRecord({ community, ipnsName, datastoreKey: foreignIpnsRecordKey(ipnsName), marshaledRecord: recordBytes });
        // As Kubo does for a name it serves: readers find this node through the name's topic. The topics of the community's
        // own name are announced by providePubsubTopicRoutingCidsIfNeeded, which knows nothing of this one
        await this.storePubsubTopicRoutingBlocks({
            community,
            pubsubTopics: [ipnsNameToIpnsOverPubsubTopic(ipnsName)],
            log: community._log
        });
    },

    async cancelIpnsPubsubSubscriptions({ community, ipnsNames }) {
        const { client } = nodeStateOf(community);
        const pubsub = client._helia.libp2p.services.pubsub;
        for (const ipnsName of ipnsNames) {
            if (!ipnsName) continue;
            const topic = ipnsNameToIpnsOverPubsubTopic(ipnsName);
            if (pubsub.getTopics().includes(topic)) pubsub.unsubscribe(topic);
        }
    },

    setClientState({ community, state }) {
        const client = libp2pJsClientOf(community);
        community._clientsManager.updateLibp2pJsClientState(state, client._libp2pJsClientsOptions.key);
    },

    // In process: there is no connection to the node that can drop
    asRetriableConnectionError() {
        return undefined;
    },

    async writePostUpdatesBucket({ community, bucketPath, posts }) {
        await withTreeLock(community, async () => {
            const { client } = nodeStateOf(community);
            const host = client._host;
            const bucket = String(bucketOfPath(bucketPath));
            const { entries, blocks } = await buildPostUpdateFiles(posts);
            for (const block of blocks) await host.blockstore.putOwned(block.cid, block.bytes);
            const tree = readTree(host, community.address) ?? { buckets: {} };
            const current = tree.buckets[bucket];
            const { cid, newBlocks } = await patchUnixFsDirectory({
                directoryCid: current ? CID.parse(current) : undefined,
                entriesToPut: entries,
                getBlock: (blockCid) => getOwnedBytes(host, blockCid),
                shardSplitThresholdBytes: MFS_SHARD_SPLIT_THRESHOLD_BYTES
            });
            for (const block of newBlocks) await host.blockstore.putOwned(block.cid, block.bytes);
            tree.buckets[bucket] = cid.toString();
            writeTree(host, community.address, tree);
            await provide({ community, cids: [...blocks, ...newBlocks].map((block) => block.cid.toString()), wait: false });
        });
    },

    async calculatePostUpdates({ community }) {
        const { client } = nodeStateOf(community);
        const tree = readTree(client._host, community.address);
        if (!tree) return undefined;
        const postUpdates: Record<string, string> = {};
        for (const timeBucket of community._postUpdatesBuckets) {
            const cid = tree.buckets[String(timeBucket)];
            if (cid && cid !== EMPTY_DIRECTORY_CID) postUpdates[String(timeBucket)] = cid;
        }
        return Object.keys(postUpdates).length > 0 ? postUpdates : undefined;
    },

    async removeQueuedTreePaths({ community }) {
        if (community._mfsPathsToRemove.size === 0) return [];
        const paths = [...community._mfsPathsToRemove];
        for (const watcher of community._mfsPathRemovalWatchers) for (const path of paths) watcher.add(path);
        await withTreeLock(community, async () => {
            const { client } = nodeStateOf(community);
            const host = client._host;
            const tree = readTree(host, community.address);
            const namesByBucket = new Map<string, Set<string>>();
            for (const path of paths) {
                const parsed = parsePostUpdatesPath(community, path);
                if (!parsed) continue;
                const names = namesByBucket.get(String(parsed.bucket)) ?? new Set<string>();
                names.add(parsed.postCid);
                namesByBucket.set(String(parsed.bucket), names);
            }
            if (tree) {
                for (const [bucket, names] of namesByBucket) {
                    const current = tree.buckets[bucket];
                    if (!current) continue;
                    const { cid, newBlocks } = await patchUnixFsDirectory({
                        directoryCid: CID.parse(current),
                        entriesToPut: [],
                        namesToRemove: [...names],
                        getBlock: (blockCid) => getOwnedBytes(host, blockCid),
                        shardSplitThresholdBytes: MFS_SHARD_SPLIT_THRESHOLD_BYTES
                    });
                    for (const block of newBlocks) await host.blockstore.putOwned(block.cid, block.bytes);
                    tree.buckets[bucket] = cid.toString();
                    await provide({ community, cids: newBlocks.map((block) => block.cid.toString()), wait: false });
                }
                writeTree(host, community.address, tree);
            }
        });
        for (const path of paths) community._mfsPathsToRemove.delete(path);
        return paths;
    },

    async communityTreeExists({ community }) {
        return readTree(nodeStateOf(community).client._host, community.address) !== undefined;
    },

    async moveCommunityTree({ community, oldAddress, newAddress }) {
        await withTreeLock(community, async () => {
            const host = nodeStateOf(community).client._host;
            const tree = readTree(host, oldAddress);
            if (!tree) return;
            writeTree(host, newAddress, tree);
            host.storage.datastore.delete(treeKey(oldAddress));
        });
    },

    async removeCommunityTree({ community }) {
        nodeStateOf(community).client._host.storage.datastore.delete(treeKey(community.address));
    },

    async flushCommunityTree() {
        return undefined;
    }
};
