// import this file at the very top of index.ts to polyfill
// stuff for browsers

// nothing to polyfill in node
import { setGlobalDispatcher, getGlobalDispatcher, Agent, Client, WebSocket, type Dispatcher } from "undici";

// Add Promise.withResolvers polyfill for Node.js < 22
import "@enhances/with-resolvers";

// A kubo pubsub subscription (`pubsub/sub`) is a request whose response never ends: it keeps one connection busy for
// as long as the topic is subscribed. With subscriptions in the same undici pool as everything else, a kubo node with
// N subscribed communities has N busy clients in that pool, and undici goes over all of them in two places: when it
// looks for a client to send a request on, and, costlier, each time a connection of the pool closes, where the agent
// counts the pool's connected clients to decide whether the pool is still in use. At 10,000 started communities that
// was 56% of the main thread (issue #607).
//
// A subscription needs no pool: it is one request on one connection for the whole life of that connection. So each
// gets a Client of its own, which is undici's single connection, made for the request and destroyed when its
// response ends or fails. Sending one costs the same however many are open, and the agent of every other request
// holds only the connections those requests use.
//
// The dispatcher below is the one of the whole process, so it also sees the requests of whatever application pkc-js
// is embedded in. Only a request to a kubo node this process made a client for is taken for a subscription: the same
// path on any other origin is somebody else's request and goes the ordinary way.
const kuboRpcOrigins = new Set<string>();

const originOf = (url: string | URL): string | undefined => {
    try {
        return new URL(url).origin;
    } catch {
        return undefined;
    }
};

// Called for every kubo RPC client this process creates (createKuboRpcClient)
export function registerKuboRpcOrigin(url: string | URL): void {
    const origin = originOf(url);
    if (origin) kuboRpcOrigins.add(origin);
}

const isKuboPubsubSubscription = (options: Dispatcher.DispatchOptions): boolean => {
    if (!options.origin || typeof options.path !== "string" || !/\/pubsub\/sub(\?|$)/.test(options.path)) return false;
    const origin = originOf(options.origin);
    return origin !== undefined && kuboRpcOrigins.has(origin);
};

// We need to change the timeout of the body globally
// Should be removed at some point once kubo-rpc-client fixes their problem with node 18+
// undici 8 negotiates HTTP/2 by default, and setGlobalDispatcher mirrors this agent onto Node's
// built-in fetch; keep HTTP/1.1 so gateway, router and kubo-rpc-client fetches behave as before
const connectionOptions = { bodyTimeout: Number.MAX_SAFE_INTEGER, allowH2: false };

const ordinaryRequestsAgent = new Agent(connectionOptions);
const pubsubSubscriptionClients = new Set<Client>();

function dispatchPubsubSubscriptionOnItsOwnClient(
    origin: string | URL,
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler
): boolean {
    const client = httpDispatchers.newPubsubSubscriptionClient(origin);
    pubsubSubscriptionClients.add(client);
    const release = () => {
        if (!pubsubSubscriptionClients.delete(client)) return;
        // not from inside the client's own callback
        queueMicrotask(() => void client.destroy().catch(() => {}));
    };
    return client.dispatch(options, {
        onRequestStart: (controller, context) => handler.onRequestStart?.(controller, context),
        onRequestUpgrade: (controller, statusCode, headers, socket) => handler.onRequestUpgrade?.(controller, statusCode, headers, socket),
        onResponseStart: (controller, statusCode, headers, statusMessage) =>
            handler.onResponseStart?.(controller, statusCode, headers, statusMessage),
        onResponseData: (controller, chunk) => handler.onResponseData?.(controller, chunk),
        onResponseStarted: () => handler.onResponseStarted?.(),
        onBodySent: (chunk) => handler.onBodySent?.(chunk),
        onRequestSent: () => handler.onRequestSent?.(),
        onResponseEnd: (controller, trailers) => {
            try {
                handler.onResponseEnd?.(controller, trailers);
            } finally {
                release();
            }
        },
        onResponseError: (controller, error) => {
            try {
                handler.onResponseError?.(controller, error);
            } finally {
                release();
            }
        }
    });
}

export const httpDispatchers = {
    ordinary: ordinaryRequestsAgent,
    openPubsubSubscriptions: () => pubsubSubscriptionClients.size,
    // undici's single connection, one per subscription
    newPubsubSubscriptionClient: (origin: string | URL): Client => new Client(origin, connectionOptions)
};

const dispatcherOfThisProcess = ordinaryRequestsAgent.compose(
    (dispatch) => (options, handler) =>
        options.origin && isKuboPubsubSubscription(options)
            ? dispatchPubsubSubscriptionOnItsOwnClient(options.origin, options, handler)
            : dispatch(options, handler)
);
setGlobalDispatcher(dispatcherOfThisProcess);

// undici has one global dispatcher per process, and anything that calls setGlobalDispatcher() after pkc-js was
// imported takes the routing above away without a sign: every subscription is back in one pool with everything else,
// and the cost that grows with the square of the started communities is back with it. Nothing can be done about it
// from here, so it is said once, when a subscription is made.
let routingReplacementReported = false;
export function reportIfPubsubSubscriptionRoutingWasReplaced(log: { error: (...args: unknown[]) => void }): void {
    if (routingReplacementReported || getGlobalDispatcher() === dispatcherOfThisProcess) return;
    routingReplacementReported = true;
    log.error(
        "The global undici dispatcher that pkc-js installed was replaced (setGlobalDispatcher() was called after pkc-js was imported). Kubo pubsub subscriptions now share one connection pool with every other request, which gets slower with every started community (issue #607)"
    );
}

if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
    Reflect.set(globalThis as object, "WebSocket", WebSocket);
}

// must export a function and call it or this file isn't read
export default () => {};
