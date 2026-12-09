// import this file at the very top of index.ts to polyfill
// stuff for browsers

import diagnosticsChannel from "node:diagnostics_channel";
import { WebSocket } from "undici";

// Add Promise.withResolvers polyfill for Node.js < 22
import "@enhances/with-resolvers";
import { isConnectionFailure, markAsKuboRpcConnectionFailure } from "./kubo-rpc-connection-failure.js";

// No global HTTP dispatcher is set here. Every Kubo RPC client has a dispatcher of its own, made by
// @pkcprotocol/kubo-rpc-client: no body timeout, each pubsub subscription on a connection of its own over HTTP/1.1, and
// HTTP/2 to a node that talks it, where subscriptions share connections up to the node's stream limit (issues #607,
// #670). Gateway and HTTP router fetches use Node's defaults.

// The Kubo nodes this process made a client for, by origin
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

// Marks the error of a request to a kubo node of this process that failed at the connection with that node's origin
// (issue #584), so the code that catches it can tell a kubo failure from another request's. The error itself is passed
// on unchanged: whoever reads its message, code or cause sees what they saw before.
//
// undici publishes every failed request here, whatever dispatcher sent it (each Kubo client's own, or the one of Node's
// fetch), with the error it then hands to the request's handler: the same object fetch() puts in the `cause` of its
// `TypeError: fetch failed`. Subscribing only reads: it changes nothing about how requests are sent.
diagnosticsChannel.subscribe("undici:request:error", (message) => {
    const { request, error } = message as { request?: { origin?: string | URL }; error?: unknown };
    if (!request?.origin || !(error instanceof Error) || !isConnectionFailure(error)) return;
    const origin = originOf(request.origin);
    if (origin !== undefined && kuboRpcOrigins.has(origin)) markAsKuboRpcConnectionFailure(error, origin);
});

if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
    Reflect.set(globalThis as object, "WebSocket", WebSocket);
}

// must export a function and call it or this file isn't read
export default () => {};
