// import this file at the very top of index.ts to polyfill
// stuff for browsers

// nothing to polyfill in node
import { setGlobalDispatcher, Agent, WebSocket } from "undici";

// Add Promise.withResolvers polyfill for Node.js < 22
import "@enhances/with-resolvers";

// A kubo pubsub subscription (`pubsub/sub`) is a request whose response never ends: it keeps one connection busy for
// as long as the topic is subscribed. An undici pool finds a free connection by walking its clients in order, so with
// subscriptions in the same pool as everything else, each request to a kubo node with N subscribed communities stepped
// over N busy clients first. At 10,000 started communities that walk was 56% of the main thread (issue #607).
// Subscriptions therefore get an agent of their own, and the agent of every other request holds only the connections
// those requests use.
const isKuboPubsubSubscription = (path: unknown): boolean => typeof path === "string" && /\/pubsub\/sub(\?|$)/.test(path);

// We need to change the timeout of the body globally
// Should be removed at some point once kubo-rpc-client fixes their problem with node 18+
// undici 8 negotiates HTTP/2 by default, and setGlobalDispatcher mirrors this agent onto Node's
// built-in fetch; keep HTTP/1.1 so gateway, router and kubo-rpc-client fetches behave as before
const agentOptions = { bodyTimeout: Number.MAX_SAFE_INTEGER, allowH2: false };

// Exported for the tests, which read the connection counts of each
export const httpDispatchers = {
    ordinary: new Agent(agentOptions),
    pubsubSubscriptions: new Agent(agentOptions)
};

setGlobalDispatcher(
    httpDispatchers.ordinary.compose(
        (dispatch) => (options, handler) =>
            isKuboPubsubSubscription(options.path)
                ? httpDispatchers.pubsubSubscriptions.dispatch(options, handler)
                : dispatch(options, handler)
    )
);

if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
    Reflect.set(globalThis as object, "WebSocket", WebSocket);
}

// must export a function and call it or this file isn't read
export default () => {};
