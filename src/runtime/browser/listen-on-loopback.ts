// The RPC server only runs on Node
export const DEFAULT_LISTEN_ADDRESS = "localhost";

export function listenOnLoopback(): { close: () => Promise<void> } {
    throw Error("listenOnLoopback should not be called in browser");
}
