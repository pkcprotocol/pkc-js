// A request to a Kubo RPC node of this process that failed at the connection: it could not connect, the connection
// broke, or Kubo did not answer in time (issue #584). The HTTP dispatcher (polyfill.ts) marks such an error with the Kubo
// node's origin when it sees it. The mark is how a caller knows the failure was Kubo's and not that of another request
// that fails the same way, a name resolver or a thumbnail fetch: the error message and code are the same for all of them.
//
// Dependency-free, so both polyfill.ts and the code that reads the mark can import it.

import { TRANSIENT_NETWORK_ERROR_CODES } from "../../transient-network-error-codes.js";

const KUBO_RPC_ORIGIN = Symbol.for("pkc-js.kuboRpcConnectionFailureOrigin");

// An error whose own code, or the code of an error it aggregates, is a transient socket-level one. Node reports a connect
// that tried every address of a host (127.0.0.1 and ::1) as an AggregateError holding one error per address.
export function isConnectionFailure(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_NETWORK_ERROR_CODES.has(code)) return true;
    return error instanceof AggregateError && error.errors.some(isConnectionFailure);
}

export function markAsKuboRpcConnectionFailure(error: Error, kuboRpcOrigin: string): void {
    Object.defineProperty(error, KUBO_RPC_ORIGIN, { value: kuboRpcOrigin, enumerable: false, configurable: true });
}

// The origin of the Kubo node whose connection failed, when `error` is, or was caused by, such a failure. fetch() throws
// `TypeError: fetch failed` with the dispatcher's error as its cause, and callers wrap errors in turn.
//
// pubsubSubscribe() and pubsubPublish() try every provider and throw one error that holds each provider's error in
// details.providerToError. That is a Kubo blip only when every provider failed at its Kubo connection: a provider that
// failed for any other reason makes it a failure like any other.
export function kuboRpcOriginOfConnectionFailure(error: unknown, depth = 0): string | undefined {
    if (depth > 10 || !(error instanceof Error)) return undefined;
    const origin = (error as { [KUBO_RPC_ORIGIN]?: unknown })[KUBO_RPC_ORIGIN];
    if (typeof origin === "string") return origin;
    const providerToError = (error as { details?: { providerToError?: unknown } }).details?.providerToError;
    if (providerToError && typeof providerToError === "object") {
        const origins = Object.values(providerToError).map((providerError) => kuboRpcOriginOfConnectionFailure(providerError, depth + 1));
        if (origins.length > 0 && origins.every((providerOrigin) => providerOrigin !== undefined)) return origins[0];
        return undefined;
    }
    return kuboRpcOriginOfConnectionFailure((error as { cause?: unknown }).cause, depth + 1);
}
