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
// The answer of such a request was built before or after the change, and nobody can tell which. So:
//   - a topic subscribed meanwhile is added to the answer, whatever else happened to the request: it is subscribed;
//   - after an unsubscribe or a failure nobody new joins the request. The answer may still have a topic that is gone,
//     and a community that was stopped and is started again must not be told its topic is still subscribed: it
//     would not subscribe. Those who asked before the change are handed the answer; the next caller reads again;
//   - an answer is kept only if it is still the request callers join, and no unsubscribe put one of its topics in
//     doubt: a topic the answer has, or one this process subscribed while the request was out (another handler of
//     this process may still hold it).
//
// Dependency-free on purpose: the client manager, which the browser build includes, imports it.

// How long a read that every community of a node waits on may take. The kubo client's own timeout is an hour, and one
// request that never answers would hold the publish loop of every community that joined it for that long. A read
// each community made for itself held up only that community.
export const SHARED_KUBO_READ_TIMEOUT_MS = 60_000;

type PubsubTopicLister = { pubsub: { ls: (options?: { timeout?: number }) => Promise<string[]> } };

type InFlightRead = {
    // topics this process subscribed while the request was out: they are in the answer handed out, whatever kubo said
    subscribed: Set<string>;
    // topics this process unsubscribed while the request was out
    unsubscribed: Set<string>;
    // set when an unsubscribe left a topic in doubt that the answer cannot settle: the answer is kept for no one
    inDoubt: boolean;
    // set when the answer cannot be trusted at all: it is handed to those already waiting, kept for no one
    abandoned: boolean;
};

type SharedPubsubTopicList = {
    stored?: { topics: Set<string>; fetchedAtMs: number };
    // the request a caller joins. Left out once nobody new may join it, while the request itself is still out
    inFlight?: { read: InFlightRead; promise: Promise<ReadonlySet<string>> };
    // every request that is out, joinable or not: each one's answer gets what this process did meanwhile
    readsOut: Set<InFlightRead>;
};

const sharedListByClient = new WeakMap<object, SharedPubsubTopicList>();

function sharedListOf(client: object): SharedPubsubTopicList {
    let shared = sharedListByClient.get(client);
    if (!shared) {
        shared = { readsOut: new Set() };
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
    if (shared.inFlight) return shared.inFlight.promise;

    const read: InFlightRead = { subscribed: new Set(), unsubscribed: new Set(), inDoubt: false, abandoned: false };
    const promise = client.pubsub
        .ls({ timeout: SHARED_KUBO_READ_TIMEOUT_MS })
        .then((topicList): ReadonlySet<string> => {
            const topics = new Set(topicList);
            // The answer was built at some point while the request was out, so a change made meanwhile may or may
            // not be in it. A topic unsubscribed meanwhile that the answer still has may be gone or held by someone
            // else: hand the answer out, keep it for no one.
            let keep = !read.abandoned && !read.inDoubt && shared.inFlight?.promise === promise;
            for (const topic of read.unsubscribed) if (topics.has(topic)) keep = false;
            for (const topic of read.subscribed) topics.add(topic);
            if (keep) shared.stored = { topics, fetchedAtMs: Date.now() };
            return topics;
        })
        .finally(() => {
            shared.readsOut.delete(read);
            if (shared.inFlight?.promise === promise) shared.inFlight = undefined;
        });
    shared.inFlight = { read, promise };
    shared.readsOut.add(read);
    return promise;
}

// Called after a subscribe this process sent to the client succeeded.
export function noteSubscribedPubsubTopic({ client, topic }: { client: object; topic: string }): void {
    const shared = sharedListByClient.get(client);
    if (!shared) return;
    shared.stored?.topics.add(topic);
    for (const read of shared.readsOut) read.subscribed.add(topic);
}

// Called after an unsubscribe this process sent to the client succeeded. It removes one handler, so whether the
// node is still subscribed to the topic is not known here.
export function noteUnsubscribedPubsubTopic({ client, topic }: { client: object; topic: string }): void {
    const shared = sharedListByClient.get(client);
    if (!shared) return;
    if (shared.stored?.topics.has(topic)) shared.stored = undefined;
    for (const read of shared.readsOut) {
        // subscribed and then left while the request was out: the handler that left may not be the one that
        // subscribed, and the answer says nothing about a topic it was built without
        if (read.subscribed.has(topic)) read.inDoubt = true;
        read.unsubscribed.add(topic);
    }
    // whoever asks from here on asks about the node as it is after this unsubscribe
    shared.inFlight = undefined;
}

// Called after a subscribe or unsubscribe this process sent to the client failed: what it left on the node is not
// known, so nothing read before it may be acted on.
export function invalidateSharedPubsubTopicList(client: object): void {
    const shared = sharedListByClient.get(client);
    if (!shared) return;
    shared.stored = undefined;
    for (const read of shared.readsOut) read.abandoned = true;
    shared.inFlight = undefined;
}
