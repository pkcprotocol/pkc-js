import { getCommunityIpfsBackend } from "../ipfs-backend/index.js";
import type { LocalCommunity } from "../local-community.js";
import { challengeExchangePubsubTopic, communityChallengePubsubTopic } from "./comment-updates.js";
import { listSubscribedPubsubTopicsShared } from "../../../../clients/shared-pubsub-topic-list.js";

// Communities on one node spread their cycles over the publishInterval, so a list reused for a quarter of it
// costs the node about four pubsub.ls() calls per interval however many communities it hosts (issue #576).
const SHARED_TOPIC_LIST_MAX_AGE_AS_FRACTION_OF_PUBLISH_INTERVAL = 1 / 4;

export async function listenToIncomingRequests(community: LocalCommunity) {
    const log = community._log;
    // Make sure community listens to pubsub topic
    // Code below is to handle in case the ipfs node restarted and the subscription got lost or something
    const topic = challengeExchangePubsubTopic(community);
    // Only a community that actually runs the exchange requires a pubsub provider; a node hosting
    // read-only communities alone may have none configured (issue #229), and then there is nothing
    // subscribed to drop either. An enabled community with no provider still throws, as it must.
    const kuboPubsubClient = community._clientsManager.getDefaultKuboPubsubClientIfAny();
    // A community hosted on the PKC's libp2p-js node uses that node's gossipsub (issue #708)
    const libp2pJsClient = kuboPubsubClient ? undefined : Object.values(community._pkc.clients.libp2pJsClients)[0];
    if (topic && !kuboPubsubClient && !libp2pJsClient) community._clientsManager.getDefaultKuboPubsubClient(); // throws: no provider
    const pubsubLister = kuboPubsubClient?._client ?? libp2pJsClient?.heliaWithKuboRpcClientFunctions;
    if (!pubsubLister) return;
    const subscribedTopics = await listSubscribedPubsubTopicsShared({
        client: pubsubLister,
        maxAgeMs: community._pkc.publishInterval * SHARED_TOPIC_LIST_MAX_AGE_AS_FRACTION_OF_PUBLISH_INTERVAL
    });
    // Whatever we joined last, which is the only way to know a topic is ours: the kubo node is shared
    // with every other community on it, so kubo's subscription list cannot be diffed safely.
    const staleTopic = community._subscribedChallengePubsubTopic;
    const unsubscribeStaleTopicIfNeeded = async (currentTopic: string | undefined) => {
        if (!staleTopic || staleTopic === currentTopic) return;
        if (subscribedTopics.has(staleTopic))
            await community._clientsManager.pubsubUnsubscribe(staleTopic, community.handleChallengeExchange);
        community._subscribedChallengePubsubTopic = undefined;
        log(`_listenToIncomingRequests: Stopped listening on the previous challenge exchange pubsub topic (${staleTopic})`);
    };

    if (!topic) {
        // settings.disablePubsubChallengeExchange is on (issue #229). This runs on every sync-loop
        // iteration, so toggling the setting on while started drops the subscription without a restart.
        const disabledTopic = communityChallengePubsubTopic(community);
        if (disabledTopic && subscribedTopics.has(disabledTopic)) {
            await community._clientsManager.pubsubUnsubscribe(disabledTopic, community.handleChallengeExchange);
            if (community._subscribedChallengePubsubTopic === disabledTopic) community._subscribedChallengePubsubTopic = undefined;
            log(`_listenToIncomingRequests: Challenge exchange is disabled, unsubscribed from pubsub topic (${disabledTopic})`);
        }
        await unsubscribeStaleTopicIfNeeded(undefined);
        return;
    }
    // A community can change its pubsubTopic while started. Drop the topic we joined for the previous
    // one, otherwise kubo keeps delivering requests to a handler on a topic we no longer advertise and
    // the subscription leaks for the lifetime of the node.
    await unsubscribeStaleTopicIfNeeded(topic);
    if (!subscribedTopics.has(topic)) {
        await community._clientsManager.pubsubUnsubscribe(topic, community.handleChallengeExchange); // Make sure it's not hanging
        await community._clientsManager.pubsubSubscribe(topic, community.handleChallengeExchange);
        if (kuboPubsubClient) community._clientsManager.updateKuboRpcPubsubState("waiting-challenge-requests", kuboPubsubClient.url);
        else if (libp2pJsClient) community._clientsManager.updateLibp2pJsClientState("waiting-challenge-requests", libp2pJsClient.key);
        log(`_listenToIncomingRequests: Waiting for publications on pubsub topic (${topic})`);
    }
    community._subscribedChallengePubsubTopic = topic;
}

export async function providePubsubTopicRoutingCidsIfNeeded(community: LocalCommunity, force = false) {
    const log = community._log;
    const reprovideIntervalMs = 1 * 60 * 60 * 1000; // re-provide the pubsub-topic routing CIDs hourly so their HTTP-router records keep fresh addresses
    const now = Date.now();
    if (!force && community._lastPubsubTopicRoutingProvideAt && now - community._lastPubsubTopicRoutingProvideAt < reprovideIntervalMs)
        return;

    // A read-only community has no challenge topic to advertise; the IPNS-over-pubsub record topic is
    // a separate derivation and keeps being provided so replication is unaffected (issue #229).
    const pubsubTopic = challengeExchangePubsubTopic(community);
    const topics = [pubsubTopic, community.ipnsPubsubTopic].filter((topic): topic is string => typeof topic === "string");
    if (topics.length === 0) return;

    community._lastPubsubTopicRoutingProvideAt = now;
    await getCommunityIpfsBackend(community).storePubsubTopicRoutingBlocks({ community, log, pubsubTopics: topics });
}
