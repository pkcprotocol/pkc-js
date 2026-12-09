// Dependency-free, so that modules which must not import util.ts (the HTTP dispatcher in runtime/node/polyfill.ts) can
// use the same list.

// Socket-level codes that mean "the peer/daemon could not be reached right now", as opposed to the
// request itself being bad. Node's net codes plus undici's own wrappers (a connect timeout is
// UND_ERR_CONNECT_TIMEOUT with ETIMEDOUT nested one level below it).
export const TRANSIENT_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
    "ETIMEDOUT",
    "ECONNREFUSED",
    "ECONNRESET",
    "EPIPE",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT"
]);
