// A kubo node's pubsub subscription list, shared by everything in this process that asks the same node (issue #576).
//
// `pubsub.ls()` returns the node's whole list, and every started community used to call it at the start of every
// cycle to check on its own topic: N calls per publishInterval, each decoding N topic names. Here overlapping
// callers join one request, and a result is reused for `maxAgeMs`. The list is handed out as a Set, built once per
// request: each caller looks its own topic up in it, and scanning an array of N names from N callers is N² again.
//
// What this process does to the node's subscriptions is applied to the list, not answered by reading it again
// (issue #607). A community that starts unsubscribes its topic and then subscribes it, so dropping the list on each
// of those made every start read and decode the whole list: N starts, N lists of up to N topics.
//   - a subscribe that succeeded adds its topic (noteSubscribedPubsubTopic);
//   - an unsubscribe of a topic the list does not have changes nothing the list says (noteUnsubscribedPubsubTopic);
//   - an unsubscribe of a topic the list has drops the list: another handler of this process, or another process,
//     may hold the topic too, and only kubo knows whether it is still subscribed;
//   - a subscribe or unsubscribe that failed drops the list (invalidateSharedPubsubTopicList): what it left on the
//     node is not known.
// A request that is out while one of these happens gets the same treatment when it answers, so its answer never
// says less than this process knows. Without that a community that had just subscribed could be told its topic is
// missing, and would tear its subscription down to subscribe again. A list that is stale the other way (kubo lost a
// subscription on its own, e.g. it restarted) is noticed at most `maxAgeMs` late.
//
// Dependency-free on purpose: the client manager, which the browser build includes, imports it.

// How long a read that every community of a node waits on may take. The kubo client's own timeout is an hour, and one
// request that never answers would hold the publish loop of every community that joined it for that long. A read
// each community made for itself held up only that community.
export const SHARED_KUBO_READ_TIMEOUT_MS = 60_000;

type PubsubTopicLister = { pubsub: { ls: (options?: { timeout?: number }) => Promise<string[]> } };

type InFlightRead = {
    // what this process did to the node while the request was out, the last word per topic
    changes: Map<string, "subscribed" | "unsubscribed">;
    // set when the answer cannot be trusted at all: it is handed to those already waiting, kept for no one
    abandoned: boolean;
};

type SharedPubsubTopicList = {
    stored?: { topics: Set<string>; fetchedAtMs: number };
    inFlight?: { read: InFlightRead; promise: Promise<ReadonlySet<string>> };
};

const sharedListByClient = new WeakMap<object, SharedPubsubTopicList>();

function sharedListOf(client: object): SharedPubsubTopicList {
    let shared = sharedListByClient.get(client);
    if (!shared) {
        shared = {};
        sharedListByClient.set(client, shared);
    }
    return shared;
}

export async function listSubscribedPubsubTopicsShared({
    client,
    maxAgeMs
}: {
    client: PubsubTopicLister;
    maxAgeMs: number;
}): Promise<ReadonlySet<string>> {
    const shared = sharedListOf(client);
    const stored = shared.stored;
    if (stored && Date.now() - stored.fetchedAtMs < maxAgeMs) return stored.topics;
    if (shared.inFlight && !shared.inFlight.read.abandoned) return shared.inFlight.promise;

    const read: InFlightRead = { changes: new Map(), abandoned: false };
    const promise = client.pubsub
        .ls({ timeout: SHARED_KUBO_READ_TIMEOUT_MS })
        .then((topicList): ReadonlySet<string> => {
            const topics = new Set(topicList);
            if (read.abandoned) return topics;
            // The answer was built at some point while the request was out, so a change made meanwhile may or may
            // not be in it. A topic subscribed meanwhile is subscribed: add it. A topic unsubscribed meanwhile that
            // the answer still has may be gone or held by someone else: hand the answer out, keep it for no one.
            let keep = true;
            for (const [topic, change] of read.changes) {
                if (change === "subscribed") topics.add(topic);
                else if (topics.has(topic)) keep = false;
            }
            if (keep) shared.stored = { topics, fetchedAtMs: Date.now() };
            return topics;
        })
        .finally(() => {
            if (shared.inFlight?.promise === promise) shared.inFlight = undefined;
        });
    shared.inFlight = { read, promise };
    return promise;
}

// Called after a subscribe this process sent to the client succeeded.
export function noteSubscribedPubsubTopic({ client, topic }: { client: object; topic: string }): void {
    const shared = sharedListByClient.get(client);
    if (!shared) return;
    shared.stored?.topics.add(topic);
    shared.inFlight?.read.changes.set(topic, "subscribed");
}

// Called after an unsubscribe this process sent to the client succeeded. It removes one handler, so whether the
// node is still subscribed to the topic is not known here.
export function noteUnsubscribedPubsubTopic({ client, topic }: { client: object; topic: string }): void {
    const shared = sharedListByClient.get(client);
    if (!shared) return;
    if (shared.stored?.topics.has(topic)) shared.stored = undefined;
    shared.inFlight?.read.changes.set(topic, "unsubscribed");
}

// Called after a subscribe or unsubscribe this process sent to the client failed: what it left on the node is not
// known, so nothing read before it may be acted on.
export function invalidateSharedPubsubTopicList(client: object): void {
    const shared = sharedListByClient.get(client);
    if (!shared) return;
    shared.stored = undefined;
    if (shared.inFlight) shared.inFlight.read.abandoned = true;
}
