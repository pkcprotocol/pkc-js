import { ipnsNameToIpnsOverPubsubTopic, pubsubTopicToDhtKeyCid } from "../../../../util.js";
import { getCommunityIpfsBackend } from "../ipfs-backend/index.js";
import type { LocalCommunity } from "../local-community.js";
import { challengeExchangePubsubTopic } from "./comment-updates.js";

// Makes sure the community listens on the pubsub topic of its challenge exchange, and on no other. Called at start and on
// every publish cycle, so it has to cost nothing when nothing changed: it compares the topic the community wants with the
// one it subscribed, and asks the node nothing. A subscription made here is held until it is unsubscribed: when the node
// loses it (it restarted, the connection dropped) the pubsub client subscribes again on its own (issue #644), so no cycle
// checks the node's topic list, which every started community used to read.
export async function listenToIncomingRequests(community: LocalCommunity) {
    const log = community._log;
    const topic = challengeExchangePubsubTopic(community);
    // Whatever we joined last, which is the only way to know a topic is ours: the kubo node is shared
    // with every other community on it.
    const subscribedTopic = community._subscribedChallengePubsubTopic;
    if (subscribedTopic === topic) return;

    // Only a community that actually runs the exchange requires a pubsub provider; a node hosting
    // read-only communities alone may have none configured (issue #229), and then there is nothing
    // subscribed to drop either. An enabled community with no provider still throws, as it must.
    // A community hosted on the PKC's libp2p-js node uses that node's gossipsub (issue #708)
    const libp2pJsClient =
        getCommunityIpfsBackend(community).kind === "helia" ? Object.values(community._pkc.clients.libp2pJsClients)[0] : undefined;
    const kuboPubsubClient = libp2pJsClient
        ? undefined
        : topic
          ? community._clientsManager.getDefaultKuboPubsubClient()
          : community._clientsManager.getDefaultKuboPubsubClientIfAny();
    if (!kuboPubsubClient && !libp2pJsClient) return;

    if (subscribedTopic) {
        // The topic changed while started, or settings.disablePubsubChallengeExchange was turned on (issue #229): this
        // runs on every sync-loop iteration, so either takes effect without a restart. Drop the topic we joined,
        // otherwise kubo keeps delivering requests to a handler on a topic we no longer advertise and the
        // subscription leaks for the lifetime of the node.
        await community._clientsManager.pubsubUnsubscribe(subscribedTopic, community.handleChallengeExchange);
        community._subscribedChallengePubsubTopic = undefined;
        log(
            topic
                ? `_listenToIncomingRequests: Stopped listening on the previous challenge exchange pubsub topic (${subscribedTopic})`
                : `_listenToIncomingRequests: Challenge exchange is disabled, unsubscribed from pubsub topic (${subscribedTopic})`
        );
    }
    if (!topic) return;

    // A libp2p-js node waits for a peer on a topic before it subscribes, unless it hosts the topic. A topic the community
    // changed to while running is not announced yet, and nobody can be on it: the cycle that publishes it comes after this.
    // Kubo announces a topic itself when it joins it
    if (libp2pJsClient && !libp2pJsClient._host?.hostedTopics.has(pubsubTopicToDhtKeyCid(topic).toString()))
        await providePubsubTopicRoutingCidsIfNeeded(community, true);
    await community._clientsManager.pubsubUnsubscribe(topic, community.handleChallengeExchange); // Make sure it's not hanging
    await community._clientsManager.pubsubSubscribe(topic, community.handleChallengeExchange);
    if (kuboPubsubClient) community._clientsManager.updateKuboRpcPubsubState("waiting-challenge-requests", kuboPubsubClient.url);
    else if (libp2pJsClient) community._clientsManager.updateLibp2pJsClientState("waiting-challenge-requests", libp2pJsClient.key);
    log(`_listenToIncomingRequests: Waiting for publications on pubsub topic (${topic})`);
    community._subscribedChallengePubsubTopic = topic;
}

// The IPNS-over-pubsub topic of a delegated community's anchor. community.ipnsPubsubTopic is the minter's
// (see _updateIpnsPubsubPropsIfNeeded), but readers resolve the anchor first, so the anchor's topic is the
// one whose providers they look up at the HTTP routers. Undefined on a non-delegated community.
export function anchorIpnsPubsubTopic(community: Pick<LocalCommunity, "anchor">): string | undefined {
    return community.anchor ? ipnsNameToIpnsOverPubsubTopic(community.anchor.publicKey) : undefined;
}

export async function providePubsubTopicRoutingCidsIfNeeded(community: LocalCommunity, force = false) {
    const log = community._log;
    const reprovideIntervalMs = 1 * 60 * 60 * 1000; // re-provide the pubsub-topic routing CIDs hourly so their HTTP-router records keep fresh addresses
    const now = Date.now();
    if (!force && community._lastPubsubTopicRoutingProvideAt && now - community._lastPubsubTopicRoutingProvideAt < reprovideIntervalMs)
        return;

    // A read-only community has no challenge topic to advertise; the IPNS-over-pubsub record topic is
    // a separate derivation and keeps being provided so replication is unaffected (issue #229).
    // A delegated community also announces its anchor's topic: nothing else does except kubo's pubsub
    // discovery, which advertises a topic when it joins it and again 3 hours later. It retries a failed
    // advertise after 2 minutes, but our HTTP routers are configured with IgnoreErrors
    // (setup-kubo-http-routers.ts), so kubo never sees the failure, and readers resolving the anchor
    // could find no provider for 3 hours after a start.
    const pubsubTopic = challengeExchangePubsubTopic(community);
    const topics = [pubsubTopic, community.ipnsPubsubTopic, anchorIpnsPubsubTopic(community)].filter(
        (topic): topic is string => typeof topic === "string"
    );
    if (topics.length === 0) return;

    community._lastPubsubTopicRoutingProvideAt = now;
    await getCommunityIpfsBackend(community).storePubsubTopicRoutingBlocks({ community, log, pubsubTopics: topics });
}
