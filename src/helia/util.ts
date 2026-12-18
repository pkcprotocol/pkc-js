import type { HeliaWithLibp2pPubsub } from "./types.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import type { PeerId, PeerInfo, PeerUpdate } from "@libp2p/interface";
import type { Multiaddr } from "@multiformats/multiaddr";
import { CID } from "multiformats/cid";
import { ipnsSelector } from "ipns/selector";
import { ipnsValidator } from "ipns/validator";
import { unmarshalIPNSRecord } from "ipns";
import type { IPNSRecord } from "ipns";
import { equals as uint8ArrayEquals } from "uint8arrays/equals";
import { PKCError } from "../pkc-error.js";
import { linkAbortSignals, pubsubTopicToDhtKeyCid } from "../util.js";
import { isLoopback, isPrivate } from "@libp2p/utils";

const TOPIC_SUBSCRIBER_WAIT_TIMEOUT_MS = 10_000;
const MESH_PEER_WAIT_TIMEOUT_MS = 3_000;
// Per-peer bound on a single libp2p/fetch request in directFetchIpnsRecordFromProviders. The
// @helia/ipns pubsub router uses 2.5s once a connection exists; we allow a little more because
// our provider-branch fetch can race a still-completing dial.
const DIRECT_FETCH_PER_PEER_TIMEOUT_MS = 5_000;

export interface HeliaDebugContext {
    heliaPeerId: string;
    heliaStatus: HeliaWithLibp2pPubsub["libp2p"]["status"];
    connectedPeerCount: number;
    connections: { peer: string; multiaddr: string; direction: string }[];
}

export function getHeliaDebugContext(helia: HeliaWithLibp2pPubsub): HeliaDebugContext {
    const connections = helia.libp2p.getConnections();
    return {
        heliaPeerId: helia.libp2p.peerId.toString(),
        heliaStatus: helia.libp2p.status,
        connectedPeerCount: connections.length,
        connections: connections.map((c) => ({
            peer: c.remotePeer.toString(),
            multiaddr: String(c.remoteAddr),
            direction: c.direction
        }))
    };
}

interface PeerDialFailure {
    multiaddrs: string[];
    errorName: string;
    errorMessage: string;
    errorStack?: string;
}

// Dial failures that a later-arriving provider record can cure (issue #213). libp2p's
// CompoundContentRouting.findProviders dedupes providers by peer id across routers: the first
// router's record for a peer is the only one ever yielded, and a slower router's record with
// better addrs (e.g. the browser-dialable /tls/ws one) is merged into the peerstore but never
// re-yielded. So a dial that failed because the connection gater denied every addr known at dial
// time (DialDeniedError), or because no valid addrs were known at all (NoValidAddressesError),
// can succeed on a dial-by-id retry once the provider stream has completed — dial-by-id re-reads
// the peerstore, which by then holds the merged addrs, at zero extra router traffic.
const DIAL_ERROR_NAMES_RETRYABLE_AFTER_ADDR_MERGE = new Set(["DialDeniedError", "NoValidAddressesError"]);

function isDialRetryableAfterAddrMerge(error: unknown): boolean {
    return DIAL_ERROR_NAMES_RETRYABLE_AFTER_ADDR_MERGE.has((error as Error)?.name);
}

function multiaddrIsCircuitRelay(addr: Multiaddr): boolean {
    return addr.getComponents().some((component) => component.name === "p2p-circuit");
}

// Private, loopback, link-local or IPv6 site-local. @libp2p/utils' isPrivate covers RFC 1918, CGNAT,
// loopback, link-local and fc00::/7 (and the name "localhost"), but not the deprecated site-local range
// fec0::/10, which QEMU user-mode networking hands to guests and which NAT'd seeders in VMs announce (#475).
export function multiaddrIsPrivateOrLoopback(addr: Multiaddr): boolean {
    try {
        if (isPrivate(addr) || isLoopback(addr)) return true;
        const first = addr.getComponents()[0];
        return first?.name === "ip6" && /^fe[c-f]/i.test(first.value ?? "");
    } catch {
        return false; // not parseable as an address: treat as public
    }
}

// Issue #475: a provider whose dialable addrs are ALL private or loopback (a node behind NAT, often in a
// VM, announcing 127.0.0.1, 10.0.2.15, fec0::...) can only be reached from its own machine or LAN. Its
// dials still run (a LAN or localhost seeder is legitimate), but last: a WebTransport handshake to such
// an address from anywhere else hangs for seconds, and dialing these peers first spent the direct
// fetch's maxPeers slots on them while public providers waited. A provider with at least one public
// dialable addr is dialed first, as before.
// How long a private-only provider waits for the public ones before it is dialed anyway. The provider
// stream ending releases them sooner; this bound matters when a router never answers (a black hole keeps
// the stream open until the caller's own timeout) and the only reachable provider is on the LAN.
export const PRIVATE_ONLY_PROVIDER_DIAL_DELAY_MS = 2_000;

async function providerIsReachableOnlyPrivately(helia: HeliaWithLibp2pPubsub, announcedAddrs: Multiaddr[]): Promise<boolean> {
    const directAddrs = announcedAddrs.filter((addr) => !multiaddrIsCircuitRelay(addr));
    if (directAddrs.length === 0) return false;
    const publicAddrs = directAddrs.filter((addr) => !multiaddrIsPrivateOrLoopback(addr));
    if (publicAddrs.length > 0 && (await helia.libp2p.isDialable(publicAddrs))) return false;
    const privateAddrs = directAddrs.filter(multiaddrIsPrivateOrLoopback);
    return privateAddrs.length > 0 && (await helia.libp2p.isDialable(privateAddrs));
}

// Per-peer scheduler for the addr-merge retries (issues #213/#215). A peer marked retryable is
// re-attempted the moment new data for it lands in the peerstore ('peer:update' — fired when a
// slower router's merged record or identify contributes addrs), with provider-stream completion
// as the fallback sweep for peers whose update fired before they were marked. Crucially the
// retry NEVER waits for unrelated dials to settle: the old batch pass ran after
// Promise.allSettled over every initial dial, so one slow-to-fail dial (production: 2-5s
// relay-circuit dials, PR #214 benchmark) delayed a retry whose addrs had been sitting in the
// peerstore since the slower router responded (~hundreds of ms). Each peer is retried once;
// runRetry returning "not-ready" releases the slot so a later peer:update can try again.
function createAddrMergeRetryScheduler({
    helia,
    runRetry
}: {
    helia: HeliaWithLibp2pPubsub;
    runRetry: (peerId: PeerId) => Promise<"done" | "not-ready">;
}) {
    const retryablePeers = new Map<string, PeerId>();
    const inFlightOrDone = new Set<string>();
    const retryTasks: Promise<void>[] = [];
    let providerStreamEnded = false;
    let listenerRemoved = false;

    const trigger = (peerId: PeerId): void => {
        const key = peerId.toString();
        if (inFlightOrDone.has(key)) return;
        inFlightOrDone.add(key);
        retryTasks.push(
            runRetry(peerId).then(
                (outcome) => {
                    if (outcome === "not-ready") inFlightOrDone.delete(key);
                },
                () => undefined // runRetry does its own error recording; never reject the task
            )
        );
    };

    const onPeerUpdate = (evt: CustomEvent<PeerUpdate>): void => {
        const peerId = evt.detail.peer.id;
        if (retryablePeers.has(peerId.toString())) trigger(peerId);
    };
    helia.libp2p.addEventListener("peer:update", onPeerUpdate);

    return {
        // Register a peer as curable by a later addr merge. If the provider stream has already
        // ended (all router records merged), retry immediately.
        markRetryable(peerId: PeerId): void {
            retryablePeers.set(peerId.toString(), peerId);
            if (providerStreamEnded) trigger(peerId);
        },
        // The findProviders stream ended (or was aborted): every router's addrs that will ever
        // arrive have been merged. Sweep the peers whose qualifying update fired before they
        // were marked retryable, and stop listening.
        onProviderStreamEnded(): void {
            providerStreamEnded = true;
            for (const peerId of retryablePeers.values()) trigger(peerId);
            if (!listenerRemoved) {
                listenerRemoved = true;
                helia.libp2p.removeEventListener("peer:update", onPeerUpdate);
            }
        },
        retryTasks
    };
}

// Event-based wait for a remote peer to subscribe to `topic` on our gossipsub.
// Resolves the moment gossipsub fires 'subscription-change' for the topic and the
// subscriber list has actually become non-empty, or rejects on timeout/abort.
// Used as both the in-loop abort trigger and the post-loop graft wait by
// connectToPubsubPeers below.
export function waitForTopicSubscriber({
    helia,
    topic,
    timeoutMs,
    abortSignal
}: {
    helia: HeliaWithLibp2pPubsub;
    topic: string;
    timeoutMs: number;
    abortSignal?: AbortSignal;
}): Promise<void> {
    const pubsub = helia.libp2p.services.pubsub;
    if (pubsub.getSubscribers(topic).length > 0) return Promise.resolve();
    if (abortSignal?.aborted) return Promise.reject(new PKCError("ERR_PUBSUB_TOPIC_PEER_WAIT_ABORTED", { topic }));

    return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            pubsub.removeEventListener("subscription-change", onChange);
            clearInterval(safetyPoll);
            clearTimeout(timer);
            abortSignal?.removeEventListener("abort", onAbort);
        };
        const tryResolve = () => {
            if (pubsub.getSubscribers(topic).length > 0) {
                cleanup();
                resolve();
                return true;
            }
            return false;
        };
        const onChange = (e: CustomEvent<{ peerId: unknown; subscriptions: { topic: string; subscribe: boolean }[] }>) => {
            if (e.detail.subscriptions.some((s) => s.topic === topic && s.subscribe)) tryResolve();
        };
        const onAbort = () => {
            cleanup();
            reject(new PKCError("ERR_PUBSUB_TOPIC_PEER_WAIT_ABORTED", { topic }));
        };
        const timer = setTimeout(() => {
            cleanup();
            reject(new PKCError("ERR_TIMEOUT_WAITING_FOR_PUBSUB_TOPIC_PEERS", { topic, timeoutMs }));
        }, timeoutMs);
        // Defensive safety poll: 'subscription-change' is the primary fast-path trigger, but we
        // also re-check periodically in case the event already fired before this listener attached
        // or gossipsub state and event delivery diverge briefly.
        const safetyPoll = setInterval(tryResolve, 1000);
        pubsub.addEventListener("subscription-change", onChange);
        abortSignal?.addEventListener("abort", onAbort, { once: true });
        // Race-safe re-check: a subscriber may have appeared in the window between the initial
        // check and addEventListener. Without this, we could miss the only event we'll ever get.
        tryResolve();
    });
}

// Event-based wait for gossipsub to GRAFT a peer into our local mesh for `topic`.
// Resolves on the first graft for the topic, on timeout, or on abort. Never rejects —
// callers proceed regardless; the wait is best-effort to avoid the graft-latency race
// where a remote publishes within ~one heartbeat of our subscribe.
function waitForMeshPeer({
    helia,
    topic,
    timeoutMs,
    abortSignal
}: {
    helia: HeliaWithLibp2pPubsub;
    topic: string;
    timeoutMs: number;
    abortSignal?: AbortSignal;
}): Promise<void> {
    const pubsub = helia.libp2p.services.pubsub;
    if (pubsub.getMeshPeers(topic).length > 0) return Promise.resolve();
    if (abortSignal?.aborted) return Promise.resolve();

    return new Promise<void>((resolve) => {
        const cleanup = () => {
            pubsub.removeEventListener("gossipsub:graft", onGraft);
            clearTimeout(timer);
            abortSignal?.removeEventListener("abort", onAbort);
        };
        const tryResolve = () => {
            if (pubsub.getMeshPeers(topic).length > 0) {
                cleanup();
                resolve();
                return true;
            }
            return false;
        };
        const onGraft = (e: CustomEvent<{ topic: string }>) => {
            if (e.detail.topic === topic) tryResolve();
        };
        const onAbort = () => {
            cleanup();
            resolve();
        };
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, timeoutMs);
        pubsub.addEventListener("gossipsub:graft", onGraft);
        abortSignal?.addEventListener("abort", onAbort, { once: true });
        // Race-safe re-check: a graft may have fired between the initial check and addEventListener.
        tryResolve();
    });
}

// Ambient peer discovery for gossipsub. js-libp2p's pubsub intentionally does not discover
// topic peers itself; that is the application's responsibility (same pattern Helia and
// js-ipfs use): hash the topic to a CID, contentRouting.findProviders(), then dial.
// See https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md ("ambient peer discovery").
export async function connectToPubsubPeers(params: {
    helia: HeliaWithLibp2pPubsub;
    pubsubTopic: string;
    maxPeers: number; // how many peers to dial before we stop
    log: Logger;
    options?: { signal?: AbortSignal };
    // The node's own stop signal. It ends what this function waits for, and is checked by the dials that
    // keep running after it returned. It is not linked into options.signal: a link has to be taken down
    // when the wait settles (a listener left on a long-lived signal is the #144 leak), and the dials
    // outlive the wait, so they hold the caller's signal itself and read this one directly.
    stopSignal?: AbortSignal;
}): Promise<Awaited<ReturnType<HeliaWithLibp2pPubsub["libp2p"]["dial"]>>[]> {
    const waitLink = linkAbortSignals([params.options?.signal, params.stopSignal]);
    try {
        return await connectToPubsubPeersUntilSubscriber({ ...params, waitSignal: waitLink.signal });
    } finally {
        waitLink.dispose();
    }
}

async function connectToPubsubPeersUntilSubscriber({
    helia,
    pubsubTopic,
    maxPeers,
    options,
    stopSignal,
    waitSignal,
    log
}: {
    helia: HeliaWithLibp2pPubsub;
    pubsubTopic: string;
    maxPeers: number;
    log: Logger;
    options?: { signal?: AbortSignal };
    stopSignal?: AbortSignal;
    // options.signal and stopSignal as one signal, valid until this function returns
    waitSignal?: AbortSignal;
}): Promise<Awaited<ReturnType<typeof helia.libp2p.dial>>[]> {
    const isAborted = () => Boolean(options?.signal?.aborted || stopSignal?.aborted);
    const contentCid = pubsubTopicToDhtKeyCid(pubsubTopic);
    const peersWithContent: PeerInfo[] = [];
    const connectedPeersWithContent: Awaited<ReturnType<typeof helia.libp2p.dial>>[] = [];
    const peerDialToError: Record<string, PeerDialFailure> = {};

    // Two separate abort signals:
    //   - findProvidersAbort: stops enqueueing new dials when subscription-change fires
    //     or maxPeers is reached. Combined with the user's signal.
    //   - dialOptions.signal: ONLY the user's signal (e.g. helia.stop()). Dials are NOT
    //     aborted on subscription-change so they keep running in the background and add
    //     themselves to bitswap's peer set via the peer:connected event, giving the
    //     subsequent bitswap fetch more peers to wantBlock from.
    const findProvidersAbort = new AbortController();
    const findProvidersSignal = waitSignal ? AbortSignal.any([waitSignal, findProvidersAbort.signal]) : findProvidersAbort.signal;

    // Event-based watcher for a peer subscribing to our topic on gossipsub.
    // Started immediately so we don't miss subscription-change events that fire during the dial loop.
    // When it resolves, abort findProviders so the loop exits cleanly. Dials in flight keep running.
    const subscriberAppearedPromise = waitForTopicSubscriber({
        helia,
        topic: pubsubTopic,
        timeoutMs: TOPIC_SUBSCRIBER_WAIT_TIMEOUT_MS,
        abortSignal: findProvidersSignal
    });
    subscriberAppearedPromise.then(
        () => {
            if (!findProvidersAbort.signal.aborted) {
                log.trace("Aborting findProviders iterator - gossipsub subscription-change observed for topic", pubsubTopic);
                findProvidersAbort.abort();
            }
        },
        () => {
            // The subscriber wait ended without a subscriber (the 10s floor timeout, or the caller's
            // signal). Abort findProviders too: most routers end their own iterator so the for-await
            // below completes on its own, but a black-hole router (accepts the GET, never responds,
            // never closes) never yields and never ends its it-merge source — without this abort the
            // for-await would pull it forever and warmup would hang PAST the floor. The post-loop
            // `await subscriberAppearedPromise` still surfaces the timeout as graftError.
            if (!findProvidersAbort.signal.aborted) {
                log.trace("Aborting findProviders iterator - subscriber wait ended without a subscriber for topic", pubsubTopic);
                findProvidersAbort.abort();
            }
        }
    );

    const findProvidersStart = Date.now();
    // Dials run in parallel — sequential `await dial()` inside the for-await loop blocks
    // on the slowest dial (up to libp2p's per-dial timeout) even after a subscriber has
    // appeared. The findProviders iterator gets aborted on subscription-change so we stop
    // enqueueing, but already-enqueued dials use options?.signal only and continue running
    // even after this function returns — they populate bitswap's peer set as they finish.
    const inflightDialPromises: Promise<void>[] = [];
    const dialOptions = { ...options };
    // Peers whose dial failed only for lack of dialable addrs (see isDialRetryableAfterAddrMerge):
    // re-dialed by id (re-reading the peerstore) the moment a later record/identify merges addrs
    // for them, or at provider-stream completion (issues #213/#215). Dial-by-id keeps the circuit
    // fallback here on purpose: a relayed connection is still useful to warmup (DCUtR upgrade,
    // mesh discovery), unlike in the direct-fetch path.
    const retryScheduler = createAddrMergeRetryScheduler({
        helia,
        runRetry: async (peerId) => {
            if (isAborted()) return "done";
            try {
                const conn = await helia.libp2p.dial(peerId, dialOptions);
                connectedPeersWithContent.push(conn);
                log.trace("Addr-merge retry dial connected to peer", peerId.toString());
                return "done";
            } catch (e) {
                // Keep the original failure in peerDialToError; the retry failing adds no
                // information. A still-addr-limited failure releases the retry slot so a later
                // qualifying addr merge can try again.
                log.trace("Addr-merge retry dial failed for peer", peerId.toString(), "due to error", e);
                return isDialRetryableAfterAddrMerge(e) ? "not-ready" : "done";
            }
        }
    });
    // Issue #475: providers reachable only on private/loopback addrs, dialed once the public dials have
    // settled or PRIVATE_ONLY_PROVIDER_DIAL_DELAY_MS after the first one was seen, whichever comes first.
    const privateOnlyPeers: PeerInfo[] = [];
    let privateOnlyReleased = false;
    let privateOnlyTimer: ReturnType<typeof setTimeout> | undefined;
    const releasePrivateOnlyPeers = () => {
        if (privateOnlyReleased) return;
        privateOnlyReleased = true;
        clearTimeout(privateOnlyTimer);
        for (const peer of privateOnlyPeers.splice(0)) {
            if (isAborted() || connectedPeersWithContent.length >= maxPeers) break;
            startDial(peer);
        }
    };
    const startDial = (peer: PeerInfo) => {
        const dialPromise = (async () => {
            try {
                // Make sure dial-by-peerId can resolve addresses: not all content routers (notably
                // delegated-routing-v1-http) auto-merge discovered multiaddrs into the peerstore,
                // and dial(peerId) without addrs fails with "no addresses for peer".
                if (peer.multiaddrs?.length) {
                    await helia.libp2p.peerStore.merge(peer.id, { multiaddrs: peer.multiaddrs });
                }
                const conn = await helia.libp2p.dial(peer.id, dialOptions); // no-op if already connected
                connectedPeersWithContent.push(conn);
                if (connectedPeersWithContent.length >= maxPeers && !findProvidersAbort.signal.aborted) {
                    log.trace("startDial: Aborting findProviders after reaching maxPeers", maxPeers);
                    findProvidersAbort.abort();
                }
            } catch (e) {
                const err = e as Error;
                if (isDialRetryableAfterAddrMerge(err)) retryScheduler.markRetryable(peer.id);
                peerDialToError[peer.id.toString()] = {
                    multiaddrs: peer.multiaddrs.map(String),
                    errorName: err.name,
                    errorMessage: err.message,
                    errorStack: err.stack
                };
                log.trace("startDial: Failed to dial IPNS-Over-Pubsub peer", peer.id.toString(), "Due to error", e);
            }
        })();
        inflightDialPromises.push(dialPromise);
    };
    try {
        for await (const peer of helia.libp2p.contentRouting.findProviders(contentCid, { ...options, signal: findProvidersSignal })) {
            // Our own provider record (a host announces its topics): there is no dialing ourselves
            if ((peer as PeerInfo).id.equals(helia.libp2p.peerId)) continue;
            peersWithContent.push(peer as PeerInfo);
            // Issue #475: providers reachable only on private/loopback addrs are dialed after the
            // provider stream ends, so they never queue ahead of public ones.
            // The release flag is read again after the await: the timer can fire while a provider is being
            // classified, and one queued after the release would never be dialed (a release happens once).
            if (
                !privateOnlyReleased &&
                (await providerIsReachableOnlyPrivately(helia, (peer as PeerInfo).multiaddrs ?? [])) &&
                !privateOnlyReleased
            ) {
                privateOnlyPeers.push(peer as PeerInfo);
                privateOnlyTimer ??= setTimeout(releasePrivateOnlyPeers, PRIVATE_ONLY_PROVIDER_DIAL_DELAY_MS);
                log.trace(
                    "connectToPubsubPeersUntilSubscriber: Deferring dial to private-only provider",
                    peer.id.toString(),
                    "for topic",
                    pubsubTopic
                );
                continue;
            }
            startDial(peer as PeerInfo);
            if (connectedPeersWithContent.length >= maxPeers) {
                log.trace("Breaking findProviders loop after reaching maxPeers", maxPeers);
                break;
            }
        }
        log.trace("findProviders for", pubsubTopic, "took", Date.now() - findProvidersStart, "ms");
    } catch (e) {
        // findProviders may throw the abort error we caused ourselves — that's fine, fall through.
        if (!findProvidersAbort.signal.aborted) {
            (e as PKCError).details = {
                ...(e as PKCError).details,
                contentCid,
                options,
                maxPeersBeforeWeStopLookingForProviders: maxPeers,
                connectedPeersWithContent,
                peersWithContent,
                peerDialToError,
                ...getHeliaDebugContext(helia)
            };
            // This path never releases the private-only peers. The normal path keeps the timer running so
            // PRIVATE_ONLY_PROVIDER_DIAL_DELAY_MS still caps their wait while a public dial hangs.
            clearTimeout(privateOnlyTimer);
            throw e;
        }
    } finally {
        // Provider stream ended (all router records merged, or the stream was aborted): sweep any
        // retryable peers not already re-dialed via peer:update, and detach the listener. The
        // retries run in the background like the initial dials — a successful retry fires
        // peer:connected/subscription-change, which resolves the subscriber wait below without
        // delaying it — and crucially they do NOT wait for the initial dials to settle (issue #215):
        // most peer:update-triggered retries have already fired mid-stream, seconds before a slow
        // relay-circuit dial would have released the old batch pass.
        //
        // This has to run in a finally: the catch above rethrows, and on that path the
        // "peer:update" listener registered by createAddrMergeRetryScheduler was never detached.
        // Every leaked onPeerUpdate closure retains runRetry's scope — including the logger it
        // captured — for the lifetime of the page. onProviderStreamEnded is idempotent (it
        // guards on listenerRemoved), so running it on every path is safe.
        retryScheduler.onProviderStreamEnded();
    }

    // Issue #475: the public providers have all been enqueued; dial the private-only ones (in the
    // background like every other warmup dial) once those public dials have settled, or when the
    // PRIVATE_ONLY_PROVIDER_DIAL_DELAY_MS timer fires first. Skipped if the caller gave up or enough
    // peers connected by then.
    if (privateOnlyPeers.length > 0) {
        if (inflightDialPromises.length === 0) releasePrivateOnlyPeers();
        else void Promise.allSettled([...inflightDialPromises]).then(releasePrivateOnlyPeers);
    }

    inflightDialPromises.push(...retryScheduler.retryTasks);

    // Wait for the gossipsub subscription-change event — this is the signal that bitswap can
    // see at least one peer subscribed to the topic, so the subsequent IPNS resolve won't walk
    // an empty subscriber list. We do NOT await `Promise.allSettled(inflightDialPromises)` —
    // those dials continue running in the background and add peers to bitswap's peer set via
    // `peer:connected` as they complete. They are still aborted by `options.signal` on
    // helia.stop(), so they don't leak across iterations.
    let graftError: Error | null = null;
    try {
        await subscriberAppearedPromise;
    } catch (graftErr) {
        graftError = graftErr as Error;
        log.trace("gossipsub subscription-change did not arrive within timeout after warmup; resolver may still fall back", graftErr);
        // If subscription-change never fired, wait for at least one dial to finish so we have
        // SOMETHING in connectedPeersWithContent before the graft-error fatal check below.
        if (inflightDialPromises.length) {
            await Promise.race(inflightDialPromises).catch(() => {});
        }
    }

    log.trace("Connected to", connectedPeersWithContent.length, "peers (snapshot at subscription-change)", "for content", contentCid);

    // Wait for gossipsub to GRAFT a peer into our local mesh for this topic. subscription-change
    // tells us a remote peer is subscribed, but gossipsub forwards via the mesh, and mesh edges
    // form on heartbeat (default 1s). Without this wait, a publish from the remote node within
    // ~one heartbeat of warmup-return is dropped because the remote hasn't yet processed our
    // SUBSCRIBE or grafted us. Skip when we aren't locally subscribed (publish-only callers use
    // fanout, not mesh, so mesh would never become non-empty).
    const pubsub = helia.libp2p.services.pubsub;
    if (!graftError && pubsub.getTopics().includes(pubsubTopic)) {
        const meshWaitStart = Date.now();
        await waitForMeshPeer({ helia, topic: pubsubTopic, timeoutMs: MESH_PEER_WAIT_TIMEOUT_MS, abortSignal: waitSignal });
        const meshPeerCount = pubsub.getMeshPeers(pubsubTopic).length;
        const waitMs = Date.now() - meshWaitStart;
        if (meshPeerCount === 0) log.trace("Timed out waiting for mesh peers for topic", pubsubTopic, "after", waitMs, "ms");
        else log.trace("Mesh peers count after wait", meshPeerCount, "for topic", pubsubTopic, "took", waitMs, "ms");
    }

    // If the caller's abort signal fired and that's why graftError was set, propagate the
    // abort rather than reporting success. We may have happened to connect to some peers
    // via findProviders before the abort hit, but the caller asked us to stop — best-effort
    // semantics apply to timeouts, not to explicit aborts.
    if (graftError && isAborted()) {
        throw graftError;
    }

    // Only treat zero successful dials as fatal when we also failed to observe a subscriber.
    // If a subscriber appeared (e.g. a peer we couldn't dial directly is still in our gossipsub
    // mesh via another path), the warmup achieved its goal even with zero dial successes.
    if (connectedPeersWithContent.length === 0 && graftError) {
        const error = new PKCError("ERR_FAILED_TO_DIAL_ANY_PEERS_PROVIDING_CID", {
            contentCid,
            peerDialToError,
            peersWithContent,
            options,
            graftError,
            ...getHeliaDebugContext(helia)
        });
        log.error(error);
        throw error;
    }

    return connectedPeersWithContent;
}

// Pick which already-connected peers to seed a bitswap session with (issues #189, #202). Seeded
// providers are consumed by @helia/utils' AbstractSession before it queries routing, so a good
// seed means the first WANT-BLOCK goes out immediately and routing is only a background top-up.
// Priority order mirrors "who most likely has the DAG we're about to walk":
//   1. gossipsub subscribers of the fetched community's IPNS-over-pubsub record topic — the
//      community's record server must be subscribed there to serve records on it, and in the
//      pkc topology it provides every block under the community (record, pages, comments,
//      postUpdates); other subscribers are followers that recently fetched the same blocks
//   2. gossipsub subscribers of any other topic we're subscribed to (community-serving peers)
//   3. any other connected peer
// The cap must stay below the session's maxProviders (default 5) so the background routing
// query keeps contributing discovery redundancy instead of being crowded out by seeds.
export function selectBitswapSessionSeedPeers(args: {
    connectedPeers: PeerId[];
    scopedPubsubSubscriberPeerIdStrings: string[]; // subscribers of the fetched community's IPNS record topic
    pubsubSubscriberPeerIdStrings: string[];
    maxSeeds: number;
}): PeerId[] {
    if (args.connectedPeers.length === 0 || args.maxSeeds <= 0) return [];
    const connectedByString = new Map(args.connectedPeers.map((peer) => [peer.toString(), peer]));
    const seeds: PeerId[] = [];
    const seededStrings = new Set<string>();
    const pushIfConnected = (peerIdString: string) => {
        const connectedPeer = connectedByString.get(peerIdString);
        if (connectedPeer && !seededStrings.has(peerIdString)) {
            seededStrings.add(peerIdString);
            seeds.push(connectedPeer);
        }
    };
    args.scopedPubsubSubscriberPeerIdStrings.forEach(pushIfConnected);
    args.pubsubSubscriberPeerIdStrings.forEach(pushIfConnected);
    for (const peer of args.connectedPeers) pushIfConnected(peer.toString());
    return seeds.slice(0, args.maxSeeds);
}

// How long a bitswap session block get may stall before we start racing it against a non-session
// broadcast want (issue #218). @helia/bitswap's session broker sends a targeted WANT-BLOCK to the
// session peer that didn't answer DONT_HAVE and then waits on that single peer with NO stall
// timeout — a slow sole-HAVE seeder (~3Mbps uplink serving 65 communities' blocks over one
// connection) therefore monopolizes every session: blocks queue 12-20s behind it while other,
// faster peers may pick up the same blocks within seconds (seeders lag fresh update blocks —
// DONT_HAVE now, serve the same block moments later). 2.5s sits inside the issue's validated
// 2-3s window: far above a healthy block round-trip (p90 catSpan on healthy seeders ≈ 2.3s per
// whole DAG), far below the 15s+ tails the stall produces.
export const BITSWAP_SESSION_STALLED_GET_FAILOVER_MS = 2_500;

type HeliaSessionBlockstore = ReturnType<HeliaWithLibp2pPubsub["blockstore"]["createSession"]>;
type FetchBlockCid = Parameters<HeliaSessionBlockstore["get"]>[0];
type FetchBlockOptions = Parameters<HeliaSessionBlockstore["get"]>[1];
// Shared shape of both block sources: the per-DAG session's get and helia.blockstore's get (the
// non-session path whose bitswap broker broadcasts the want to every connected peer, keeps it
// registered so newly connected peers receive it, and runs one findAndConnect routing query).
export type FetchBlockFn = (cid: FetchBlockCid, options?: FetchBlockOptions) => ReturnType<HeliaSessionBlockstore["get"]>;

// Fetch one block through the bitswap session, failing over to a broadcast want when the session
// stalls (issue #218). Semantics, chosen so the existing session retry loop in cat() keeps working:
//   - The session gets the stall window to itself. If it delivers (or fails) first, the fallback
//     never starts — so healthy fetches send zero extra wants and cannot reintroduce the per-block
//     want-flood that sessions were added to prevent (issue #189).
//   - Once stalled, the fallback broadcast want races the still-live session get; the first source
//     to produce the block wins and the loser is aborted (bitswap CANCELs its want on receipt).
//   - A session error always surfaces immediately (aborting any in-flight fallback) so
//     InsufficientProvidersError keeps driving cat()'s retry-with-fresh-session loop unchanged.
//   - A fallback error never fails the fetch while the session is still live: it is logged and the
//     session remains the only pending source (bounded by the caller's signal/timeout, exactly the
//     pre-failover behavior).
export async function* fetchBlockWithStalledSessionFailover(args: {
    cid: FetchBlockCid;
    sessionGet: FetchBlockFn;
    fallbackGet: FetchBlockFn;
    stallTimeoutMs: number;
    options: FetchBlockOptions;
    log: Logger;
}): AsyncGenerator<Uint8Array> {
    const { cid, sessionGet, fallbackGet, stallTimeoutMs, options, log } = args;
    const callerSignal = options?.signal;
    callerSignal?.throwIfAborted();

    // Each source gets its own controller so the winner can abort the loser; the caller's signal
    // aborts both. The listener is detached in the finally below — cat()'s composed signal lives
    // for the whole DAG walk, and per-block listeners left behind would accumulate across blocks.
    const sessionController = new AbortController();
    const fallbackController = new AbortController();
    const abortBothFromCallerSignal = () => {
        sessionController.abort(callerSignal?.reason);
        fallbackController.abort(callerSignal?.reason);
    };
    callerSignal?.addEventListener("abort", abortBothFromCallerSignal, { once: true });

    // Buffering the (single) block's chunks is what lets two sources race as plain promises;
    // bitswap blocks are at most a few hundred KB so this does not change memory behavior.
    const collectBlockChunks = async (get: FetchBlockFn, signal: AbortSignal): Promise<Uint8Array[]> => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of get(cid, { ...options, signal })) chunks.push(chunk);
        return chunks;
    };

    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    try {
        const sessionAttempt = collectBlockChunks(sessionGet, sessionController.signal).then((chunks) => ({
            source: "session" as const,
            chunks
        }));
        // The finally below aborts the session controller unconditionally; when the fallback won
        // the race, that abort surfaces here instead of as an unhandled rejection. Separate branch,
        // so the race still observes the session's real success/error.
        sessionAttempt.catch(() => {});

        // Phase 1: the session has the stall window to itself.
        const STALLED = Symbol("bitswap-session-get-stalled");
        const stallPromise = new Promise<typeof STALLED>((resolve) => {
            stallTimer = setTimeout(() => resolve(STALLED), stallTimeoutMs);
        });
        let winner: Awaited<typeof sessionAttempt> | { source: "fallback"; chunks: Uint8Array[] } | typeof STALLED;
        try {
            winner = await Promise.race([sessionAttempt, stallPromise]);
        } finally {
            clearTimeout(stallTimer);
        }

        // Phase 2: stalled — race the broadcast want against the still-live session get.
        if (winner === STALLED) {
            log.trace("Bitswap session block get stalled for", stallTimeoutMs, "ms for", String(cid), "- racing a broadcast want");
            const fallbackAttempt = collectBlockChunks(fallbackGet, fallbackController.signal).then(
                (chunks) => ({ source: "fallback" as const, chunks }),
                (fallbackError): Promise<never> => {
                    // Never settle: the session (bounded by the caller's signal/timeout) stays the
                    // only pending source, restoring exactly the pre-failover behavior.
                    log.trace("Broadcast-want failover errored for", String(cid), "- still waiting on the session", fallbackError);
                    return new Promise<never>(() => {});
                }
            );
            winner = await Promise.race([sessionAttempt, fallbackAttempt]);
            log.trace("Stalled block", String(cid), "was delivered by the", winner.source, "path");
        }

        yield* winner.chunks;
    } finally {
        callerSignal?.removeEventListener("abort", abortBothFromCallerSignal);
        // Abort whichever source is still pending (the race loser, or both on caller abort/session
        // error). Aborting an already-settled source is a no-op.
        const loserAbortReason = new Error("bitswap block get lost the stalled-session failover race (issue #218)");
        sessionController.abort(loserAbortReason);
        fallbackController.abort(loserAbortReason);
    }
}

export interface DirectFetchResult {
    recordBytes: Uint8Array; // already passed the injected validator (ipnsValidator)
    peerId: string; // the subscriber/provider that served it
    source: "subscriber" | "provider";
    durationMs: number;
}

// Issue #377: why the direct-fetch path could or could not use a provider it discovered. Decided by
// LOCAL checks only (the router record's addrs against our transports and gater), never by a dial
// outcome: a dial that reached a real address and failed is "dialed", because the peer was
// reachable in principle and the failure may be transient. The aggregate over all providers is what
// tells a NAT-hosted community apart from a non-existent one.
export type ProviderReachabilityVerdict =
    | "relay-only" // every announced addr is /p2p-circuit: never dialed here (issue #215), the host is behind NAT
    | "no-dialable-addrs" // no announced addr, or none passes isDialable (no transport for it in this runtime, or gater-denied)
    | "dialed"; // a dial ran against a real addr (it may still have failed, or the peer may have had no record)
export interface ProviderReachability {
    peerId: string;
    verdict: ProviderReachabilityVerdict;
    announcedAddrs: string[];
}
// The value of ERR_COMMUNITY_UNREACHABLE_FROM_THIS_CLIENT's `details.reason`, documented in
// docs/reachability.md. Apps key on these strings, so they are part of the public surface.
export type ProviderUnreachableReason =
    | "relay-only-providers" // every provider is relay-only: the host is behind NAT, nobody public seeds it
    | "no-dialable-provider-addrs"; // no provider announced an addr this runtime can dial (e.g. tcp/quic-only records in a browser)
export const REACHABILITY_DOCS_URL = "https://github.com/pkcprotocol/pkc-js/blob/master/docs/reachability.md";

// Strict on purpose: the specific error must be TRUE whenever it is shown. It fires only when
// providers were found and every one of them failed a local check. A subscriber we fetched from, or
// any provider that got as far as a dial, means the name is reachable from here and the miss has
// some other cause (no record yet, transient dial failure), which stays on the generic error.
export function summarizeProviderReachability({
    providers,
    subscribersTried
}: {
    providers: ProviderReachability[];
    subscribersTried: number;
}): ProviderUnreachableReason | undefined {
    if (subscribersTried > 0 || providers.length === 0) return undefined;
    if (providers.some((provider) => provider.verdict === "dialed")) return undefined;
    return providers.every((provider) => provider.verdict === "relay-only") ? "relay-only-providers" : "no-dialable-provider-addrs";
}

// Both branches exhausted without a valid record. `recordBytes` is absent so a caller can narrow on
// it; `providers` carries the per-provider verdicts so the caller can explain the miss (issue #377).
export interface DirectFetchMiss {
    recordBytes?: undefined;
    providers: ProviderReachability[];
    subscribersTried: number;
    peerToError: Record<string, { errorName: string; errorMessage: string }>;
    durationMs: number;
}

// Fetch an IPNS record over the libp2p fetch protocol (`/libp2p/fetch/0.0.1`) directly and in
// parallel from BOTH (a) peers already subscribed to the topic on our gossipsub
// (getSubscribers) and (b) providers freshly discovered from the HTTP routers (findProviders).
// The first signature-valid record wins; the remaining fetches are aborted.
//
// This bypasses the gossipsub subscription handshake that @helia/ipns's PubSubRouting.get()
// waits on: get() only fetches from getSubscribers(topic) and throws NotFoundError when that
// list is empty, which is why the resolve path currently blocks on waitForTopicSubscriber (a
// 10s floor) before it can fetch. The publisher (kubo via go-libp2p-pubsub-router, or another
// helia via registerLookupFunction) answers a fetch request with the current record regardless
// of subscription state, so we can fetch the moment a provider connection opens.
//
// Returns a DirectFetchMiss (not throw) when both branches exhaust without a valid record, so the
// caller can fall back to the legacy router.get() path and, if that fails too, report WHY the
// providers were unusable. Throws only when the caller's signal aborts with no winner.
export async function directFetchIpnsRecordFromProviders({
    helia,
    pubsubTopic,
    routingKey,
    maxPeers,
    validate,
    options,
    log
}: {
    helia: HeliaWithLibp2pPubsub;
    pubsubTopic: string;
    routingKey: Uint8Array;
    maxPeers: number; // how many freshly discovered providers to attempt before we stop
    validate: (routingKey: Uint8Array, bytes: Uint8Array) => Promise<void>; // inject ipnsValidator
    log: Logger;
    options?: { signal?: AbortSignal; timeoutMs?: number };
}): Promise<DirectFetchResult | DirectFetchMiss> {
    if (options?.signal?.aborted) throw new PKCError("ERR_IPNS_DIRECT_FETCH_ABORTED", { pubsubTopic, ...getHeliaDebugContext(helia) });

    const start = Date.now();
    const fetchService = helia.libp2p.services.fetch;
    const pubsub = helia.libp2p.services.pubsub;
    const contentCid = pubsubTopicToDhtKeyCid(pubsubTopic);

    // Aborted on the first valid record so every losing fetch (and the findProviders iterator)
    // stops promptly rather than running to its own per-peer timeout.
    const resultController = new AbortController();
    let winner: DirectFetchResult | undefined;
    const peerToError: Record<string, { errorName: string; errorMessage: string }> = {};
    // Per-provider verdicts (issue #377), keyed by peer id. Set from local checks when the
    // provider is discovered and upgraded to "dialed" the moment a dial runs against a real addr.
    const providerReachability = new Map<string, ProviderReachability>();
    const markProviderDialed = (peerId: PeerId) => {
        const entry = providerReachability.get(peerId.toString());
        if (entry) entry.verdict = "dialed";
    };

    const recordErr = (peerId: PeerId, e: unknown) => {
        const err = e as Error;
        peerToError[peerId.toString()] = { errorName: err.name, errorMessage: err.message };
        log.trace("Direct IPNS fetch failed from peer", peerId.toString(), "due to error", e);
    };

    // Fetch + validate from an already-connected peer. check-then-set of `winner` is safe on the
    // single-threaded event loop because there is no await between the guard and the assignment.
    const tryFetchFromPeer = async (peerId: PeerId, source: DirectFetchResult["source"]): Promise<void> => {
        if (resultController.signal.aborted || winner) return;
        // The fetch service's own timeout is fixed at construction, so bound each call via signal.
        const timeoutSignal = AbortSignal.timeout(options?.timeoutMs ?? DIRECT_FETCH_PER_PEER_TIMEOUT_MS);
        const signal = options?.signal
            ? AbortSignal.any([options.signal, resultController.signal, timeoutSignal])
            : AbortSignal.any([resultController.signal, timeoutSignal]);
        try {
            const bytes = await fetchService.fetch(peerId, routingKey, { signal });
            if (bytes == null) {
                log.trace("Peer", peerId.toString(), "did not have IPNS record for topic", pubsubTopic);
                return;
            }
            await validate(routingKey, bytes); // throws on bad signature / wrong routing key
            if (!resultController.signal.aborted && !winner) {
                winner = { recordBytes: bytes, peerId: peerId.toString(), source, durationMs: Date.now() - start };
                resultController.abort();
            }
        } catch (e) {
            recordErr(peerId, e);
        }
    };

    // Subscriber branch: fetch immediately from every peer gossipsub already reports as
    // subscribed (they are connected, so no dial needed).
    const subscriberTasks = pubsub.getSubscribers(pubsubTopic).map((peerId) => tryFetchFromPeer(peerId, "subscriber"));

    // Provider branch: discover providers of the topic CID from the HTTP routers, dial each, then
    // fetch the moment the dial completes. Stop enqueueing after maxPeers dialable providers or on
    // a winner.
    const providerBranch = (async (): Promise<void> => {
        const findProvidersAbort = new AbortController();
        const findProvidersSignal = options?.signal
            ? AbortSignal.any([options.signal, findProvidersAbort.signal, resultController.signal])
            : AbortSignal.any([findProvidersAbort.signal, resultController.signal]);
        const dialFetchTasks: Promise<void>[] = [];
        // Peers with no fetch-usable addr right now (issues #213/#215): gater denied every addr
        // known at dial time, no valid addrs were known at all, or every announced addr is
        // /p2p-circuit (a relayed connection cannot serve /libp2p/fetch — it fails with
        // LimitedConnectionError — so we never dial those here). All are curable the same way: a
        // slower router's record for the deduped peer merges better addrs into the peerstore.
        // Retried the moment that merge fires peer:update, dialing ONLY the direct addrs so the
        // dial cannot fall back to a circuit addr and burn seconds on a connection the fetch
        // cannot use.
        const retryScheduler = createAddrMergeRetryScheduler({
            helia,
            runRetry: async (peerId) => {
                if (winner || resultController.signal.aborted || options?.signal?.aborted) return "done";
                const peerData = await helia.libp2p.peerStore.get(peerId).catch(() => undefined);
                const directAddrs = (peerData?.addresses ?? [])
                    .map(({ multiaddr }) => multiaddr)
                    .filter((addr) => !multiaddrIsCircuitRelay(addr));
                // No fetch-usable addr yet: release the slot so a later qualifying merge retries.
                if (directAddrs.length === 0 || !(await helia.libp2p.isDialable(directAddrs))) return "not-ready";
                markProviderDialed(peerId); // a direct addr surfaced after all: the peer is reachable in principle
                try {
                    const dialSignal = options?.signal
                        ? AbortSignal.any([options.signal, resultController.signal])
                        : resultController.signal;
                    // Peerstore addrs are usually bare; the /p2p suffix associates the dial with
                    // the peer so libp2p's per-peer dedupe/existing-connection reuse applies.
                    const dialTargets = directAddrs.map((addr) => {
                        const components = addr.getComponents();
                        return components[components.length - 1]?.name === "p2p" ? addr : addr.encapsulate(`/p2p/${peerId.toString()}`);
                    });
                    await helia.libp2p.dial(dialTargets, { signal: dialSignal }); // no-op if already connected
                    await tryFetchFromPeer(peerId, "provider");
                } catch (e) {
                    recordErr(peerId, e);
                }
                return "done";
            }
        });
        // Dial a discovered provider and fetch the record from it the moment the dial completes.
        const dialAndFetch = async (peer: PeerInfo): Promise<void> => {
            try {
                // Not all routers merge discovered multiaddrs into the peerstore, so dial-by-id
                // could otherwise fail with "no addresses for peer" (mirrors connectToPubsubPeers).
                if (peer.multiaddrs?.length) await helia.libp2p.peerStore.merge(peer.id, { multiaddrs: peer.multiaddrs });
                // Bind the dial to the winner signal too, so a losing dial is cancelled the
                // moment another peer wins rather than running to its own timeout and delaying
                // Promise.allSettled(dialFetchTasks) below.
                const dialSignal = options?.signal ? AbortSignal.any([options.signal, resultController.signal]) : resultController.signal;
                await helia.libp2p.dial(peer.id, { signal: dialSignal }); // no-op if already connected
                markProviderDialed(peer.id); // the dial reached a real addr (peerstore knew one)
                await tryFetchFromPeer(peer.id, "provider");
            } catch (e) {
                // DialDeniedError / NoValidAddressesError mean no real addr was ever tried, so
                // the local verdict stands; any other failure happened on the wire.
                if (isDialRetryableAfterAddrMerge(e)) retryScheduler.markRetryable(peer.id);
                else markProviderDialed(peer.id);
                recordErr(peer.id, e);
            }
        };
        // Issue #475: providers reachable only on private/loopback addrs. Released once every public
        // provider's dial has settled without a winner, or PRIVATE_ONLY_PROVIDER_DIAL_DELAY_MS after the
        // first one was seen (a black-hole router can keep the provider stream open), whichever is first.
        let attempted = 0;
        const privateOnlyProviders: PeerInfo[] = [];
        const privateOnlyTasks: Promise<void>[] = [];
        let privateOnlyReleased = false;
        let privateOnlyTimer: ReturnType<typeof setTimeout> | undefined;
        const releasePrivateOnlyProviders = () => {
            if (privateOnlyReleased) return;
            privateOnlyReleased = true;
            clearTimeout(privateOnlyTimer);
            for (const peer of privateOnlyProviders.splice(0)) {
                if (winner || resultController.signal.aborted || options?.signal?.aborted || attempted >= maxPeers) break;
                attempted++;
                privateOnlyTasks.push(dialAndFetch(peer));
            }
        };
        try {
            for await (const peer of helia.libp2p.contentRouting.findProviders(contentCid, { ...options, signal: findProvidersSignal })) {
                if (resultController.signal.aborted) break;
                // Providers whose announced addrs are all undialable must not consume one of the
                // maxPeers attempt slots (issue #188): in a browser with a WSS-only connection
                // gater, some routers consistently serve records with only tcp/quic addrs (or none)
                // and answer fast, so their instantly-failing dials would otherwise burn every slot
                // and force the caller back onto the ~10s legacy warmup path. We still dial them —
                // the peerstore may know dialable addrs the record lacks — but only providers with
                // at least one dialable announced addr count toward maxPeers. isDialable is a local
                // check (gater + transport match), not a network round-trip.
                const announcedAddrs = (peer as PeerInfo).multiaddrs ?? [];
                // Circuit-only provider (issue #215): never dial it here — /libp2p/fetch cannot
                // run over the limited relayed connection the dial would produce, so the dial
                // only burns 2-5s. Merge its addrs (useful to warmup/identify, and a later direct
                // addr must land on the same peerstore entry) and park it in the retry set: if a
                // slower router or identify ever contributes a direct addr, it is dialed then.
                // Does not consume a maxPeers slot for the same reason gater-denied providers
                // don't (issue #188).
                if (announcedAddrs.length > 0 && announcedAddrs.every(multiaddrIsCircuitRelay)) {
                    providerReachability.set(peer.id.toString(), {
                        peerId: peer.id.toString(),
                        verdict: "relay-only",
                        announcedAddrs: announcedAddrs.map(String)
                    });
                    await helia.libp2p.peerStore.merge(peer.id, { multiaddrs: announcedAddrs }).catch(() => undefined);
                    log.trace("Skipping dial to circuit-only provider", peer.id.toString(), "for topic", pubsubTopic);
                    retryScheduler.markRetryable(peer.id);
                    continue;
                }
                const hasDialableAddr = announcedAddrs.length > 0 && (await helia.libp2p.isDialable(announcedAddrs));
                // A provider with a dialable announced addr gets a real dial, so it is "dialed" whatever
                // that dial's outcome. One without is "no-dialable-addrs" until the dial-by-id below
                // proves the peerstore knew a usable addr the record lacked (issue #377).
                providerReachability.set(peer.id.toString(), {
                    peerId: peer.id.toString(),
                    verdict: hasDialableAddr ? "dialed" : "no-dialable-addrs",
                    announcedAddrs: announcedAddrs.map(String)
                });
                // Issue #475: dialed only after the public providers have had their turn (below).
                // The release flag is read again after the await: the timer can fire while a provider is being
                // classified, and one queued after the release would never be dialed (a release happens once).
                if (
                    !privateOnlyReleased &&
                    hasDialableAddr &&
                    (await providerIsReachableOnlyPrivately(helia, announcedAddrs)) &&
                    !privateOnlyReleased
                ) {
                    privateOnlyProviders.push(peer as PeerInfo);
                    privateOnlyTimer ??= setTimeout(releasePrivateOnlyProviders, PRIVATE_ONLY_PROVIDER_DIAL_DELAY_MS);
                    log.trace(
                        "directFetchIpnsRecordFromProviders: Deferring dial to private-only provider",
                        peer.id.toString(),
                        "for topic",
                        pubsubTopic
                    );
                    continue;
                }
                dialFetchTasks.push(dialAndFetch(peer as PeerInfo));
                if (hasDialableAddr && ++attempted >= maxPeers) {
                    findProvidersAbort.abort();
                    break;
                }
            }
        } catch (e) {
            // findProviders may throw the abort we caused ourselves (winner found / maxPeers). Any
            // genuine error is non-fatal here: the subscriber branch may still win, and on total
            // exhaustion we return undefined so the caller falls back to router.get().
            if (!findProvidersSignal.aborted) log.trace("findProviders errored during direct IPNS fetch for topic", pubsubTopic, e);
        }
        // Provider stream ended (all router records merged, or the stream was aborted): sweep
        // any retryable peers not already re-dialed via peer:update BEFORE waiting for the
        // initial dials — a slow-to-settle dial (e.g. 2-5s relay-circuit) must not delay a retry
        // whose addrs have been in the peerstore for seconds (issue #215). Most retries have
        // already fired mid-stream, the moment the slower router's merge fired peer:update.
        retryScheduler.onProviderStreamEnded();
        await Promise.allSettled(dialFetchTasks);
        // Issue #475: every public provider has had its turn and none won, so try the providers
        // reachable only on private/loopback addrs, still bounded by maxPeers.
        releasePrivateOnlyProviders();
        await Promise.allSettled(privateOnlyTasks);
        // Drain retry tasks (they can grow while draining: a late initial-dial failure after
        // stream end triggers its retry inline) so no in-flight fetch/dial leaks past return.
        while (retryScheduler.retryTasks.length > 0) {
            await Promise.allSettled(retryScheduler.retryTasks.splice(0));
        }
    })();

    // Await both branches so no in-flight fetch/dial leaks past return.
    await Promise.allSettled([...subscriberTasks, providerBranch]);

    if (winner) {
        log.trace("Direct IPNS fetch won from", winner.source, winner.peerId, "in", winner.durationMs, "ms for topic", pubsubTopic);
        return winner;
    }

    // If the caller aborted us and nobody won, surface the abort rather than a silent miss.
    if (options?.signal?.aborted)
        throw new PKCError("ERR_IPNS_DIRECT_FETCH_ABORTED", { pubsubTopic, peerToError, ...getHeliaDebugContext(helia) });

    return {
        providers: [...providerReachability.values()],
        subscribersTried: subscriberTasks.length,
        peerToError,
        durationMs: Date.now() - start
    };
}

// The subset of @helia/ipns's internal localStore (local-store.js) the direct-fetch path needs.
// The pubsub router exposes it as a plain class field at runtime but declares it private, so
// callers access it through this structural type.
export interface IpnsPubsubLocalStore {
    has(routingKey: Uint8Array, options?: { signal?: AbortSignal }): Promise<boolean>;
    get(routingKey: Uint8Array, options?: { signal?: AbortSignal }): Promise<{ record: Uint8Array; created: Date }>;
    put(routingKey: Uint8Array, marshalledRecord: Uint8Array, options?: { signal?: AbortSignal }): Promise<void>;
}

// Persist a validated IPNS record at the pubsub routing layer (issue #210). The pubsub router's
// handleRecord only caches records that arrive over gossipsub or through its own router.get()
// fetch, so a direct-fetch win (directFetchIpnsRecordFromProviders) would otherwise leave the
// datastore empty or stale: offline/fallback resolves and handleRecord's ipnsSelector comparison
// would then act on older state than the freshest record we just validated. Mirrors
// handleRecord's newer-only semantics (minus the gossipsub re-publish): an identical or older
// record than the cached one is never written. The check here is only an early exit: it is not
// atomic with the put, so two concurrent writers can both pass it, and the localStore.put
// wrapper in helia-for-pkc.ts re-checks under a per-name lock (issue #321). The caller must have
// validated the record.
export async function cacheIpnsRecordInPubsubLocalStore({
    localStore,
    routingKey,
    marshalledRecord
}: {
    localStore: IpnsPubsubLocalStore;
    routingKey: Uint8Array;
    marshalledRecord: Uint8Array;
}): Promise<void> {
    if (await localStore.has(routingKey)) {
        const { record: currentRecord } = await localStore.get(routingKey);
        if (uint8ArrayEquals(currentRecord, marshalledRecord)) return;
        // ipnsSelector returns the index of the best record: 0 means the cached one is newer
        if (ipnsSelector(routingKey, [currentRecord, marshalledRecord]) === 0) return;
    }
    await localStore.put(routingKey, marshalledRecord);
}

// The newest valid record this node holds for a name it serves for someone else (an anchor, issue #708): the one it was
// given, or a newer one that gossip or a fetch has brought since. Undefined when it holds none that is still valid.
export async function newestHeldForeignIpnsRecord({
    localStore,
    routingKey,
    foreignRecord
}: {
    localStore: IpnsPubsubLocalStore;
    routingKey: Uint8Array;
    foreignRecord: Uint8Array | undefined;
}): Promise<Uint8Array | undefined> {
    const held = [foreignRecord, (await localStore.has(routingKey)) ? (await localStore.get(routingKey)).record : undefined];
    const valid: Uint8Array[] = [];
    for (const record of held) {
        if (!record) continue;
        try {
            await ipnsValidator(routingKey, record);
            valid.push(record);
        } catch {
            // expired
        }
    }
    return valid.length === 0 ? undefined : valid[ipnsSelector(routingKey, valid)];
}

// When a cached record carries no ttl field, fall back to pkc's own publish cadence: communities
// publish their IPNS records with ttl = publishInterval * 1 (20s by default, see
// ipns-publishing.ts and issue #328), so this matches what a well-formed community record would
// have carried.
const DEFAULT_CACHED_IPNS_RECORD_TTL_MS = 20_000;

// Deterministic per-name jitter over the cached record's serve window (issue #307). A directory
// app fetches all N of its community records in the same second and they all carry the same ttl,
// so without jitter all N cache entries expire in the same instant and every name misses the
// cache in the same update-loop pass: N=64 launches 250-320 near-simultaneous /libp2p/fetch
// streams against a 64-stream outbound cap, once per ttl window. Scaling each name's effective
// ttl by a factor derived from its routing key (FNV-1a, uniform-ish in [0.75, 1.0)) de-correlates
// the expiries while never serving a record beyond its own ttl. Deterministic per name on
// purpose: a factor re-rolled per read would make freshness flappy and bias the effective ttl
// toward the floor as reads accumulate.
export function ipnsCacheTtlJitterFactor(routingKey: Uint8Array): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < routingKey.length; i++) {
        hash ^= routingKey[i];
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return 0.75 + (hash / 0x1_0000_0000) * 0.25;
}

// Read the record cached at the pubsub routing layer and return it only while it may still be
// served WITHOUT a network revalidation (issue #301). Freshness follows the IPNS spec's ttl
// semantics: a record may be served from cache for `ttl` after it was last confirmed current.
// "Last confirmed current" is the LATER of:
// - the localStore write time (`created`): refreshed whenever a NEWER record lands, via a
//   gossipsub push (handleRecord) or a direct fetch (cacheIpnsRecordInPubsubLocalStore);
// - `lastNetworkValidatedAtMs`, the caller-tracked time of the last network fetch that validated
//   a record for this name. This half matters for an IDLE name: a network refetch that returns
//   bytes identical to the cache never refreshes `created` (both localStore.put and
//   cacheIpnsRecordInPubsubLocalStore deliberately skip identical writes), so without it every
//   resolve after the first ttl expiry would go back to the network forever, reintroducing the
//   per-second churn this cache exists to stop.
// The record's signature and validity window are re-checked on every read (a cached record can
// pass its EOL while sitting in the store); an invalid, expired, or stale record yields
// undefined so the caller falls through to the network path.
//
// `pushChannelHealthy` (issue #330) widens the serve window past the record's ttl: when the
// caller can attest that the name's push channel is demonstrably alive (the topic has gossipsub
// subscribers and a signature-valid record arrived within the watchdog window), the
// ipns-pubsub-router spec's model applies — the network keeps a subscribed node current via
// pushes, rebroadcasts, and fetch-on-join, so a timer-driven revalidation buys nothing — and the
// cached record is served for as long as it stays signature-valid and inside its EOL. The ttl
// check below is the DEGRADED mode, exactly the pre-#330 behavior, for a name whose push channel
// is unhealthy (no subscribers, or the watchdog tripped).
export async function readFreshCachedIpnsRecordFromPubsubLocalStore({
    localStore,
    routingKey,
    lastNetworkValidatedAtMs,
    pushChannelHealthy
}: {
    localStore: IpnsPubsubLocalStore;
    routingKey: Uint8Array;
    lastNetworkValidatedAtMs?: number;
    pushChannelHealthy?: boolean;
}): Promise<IPNSRecord | undefined> {
    if (!(await localStore.has(routingKey))) return undefined;
    const { record: recordBytes, created } = await localStore.get(routingKey);
    try {
        await ipnsValidator(routingKey, recordBytes);
    } catch {
        // signature no longer checks out or the record passed its EOL while cached
        return undefined;
    }
    const record = unmarshalIPNSRecord(recordBytes);
    if (pushChannelHealthy === true) return record; // issue #330: freshness is the push channel's job
    const ttlMs = record.ttl !== undefined ? Number(record.ttl / 1_000_000n) : DEFAULT_CACHED_IPNS_RECORD_TTL_MS;
    // Effective ttl is jittered per name (issue #307) so names cached together don't all miss
    // the cache together; the factor only ever shortens the window, never extends it.
    const effectiveTtlMs = ttlMs * ipnsCacheTtlJitterFactor(routingKey);
    const lastConfirmedCurrentAtMs = Math.max(created.getTime(), lastNetworkValidatedAtMs ?? 0);
    if (Date.now() - lastConfirmedCurrentAtMs >= effectiveTtlMs) return undefined;
    return record;
}
