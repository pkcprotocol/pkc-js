/** An RPC URL for log lines. Its path is the server's auth key, which gives full control of the server's communities. */
export function rpcUrlWithoutAuthKey(rpcUrl: string): string {
    let url: URL;
    try {
        url = new URL(rpcUrl);
    } catch {
        return "[invalid RPC url]";
    }
    const hasAuthKey = url.pathname.length > 1 || Boolean(url.search);
    return `${url.protocol}//${url.host}${hasAuthKey ? "/[auth key redacted]" : ""}`;
}
