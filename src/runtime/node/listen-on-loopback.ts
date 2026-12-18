import net from "net";
import type { Server as HTTPServer } from "http";

export const DEFAULT_LISTEN_ADDRESS = "localhost";

// What binding ::1 fails with on a machine without IPv6
const IPV6_UNAVAILABLE_CODES = ["EADDRNOTAVAIL", "EAFNOSUPPORT"];

// Resolves once the server's last connection has ended, or at once when it is not listening
const closeServer = (server: net.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/**
 * Listens on 127.0.0.1 and on ::1, since "localhost" resolves to either one depending on the machine. One server binds
 * a single address, so a second server listens on ::1 and hands its connections to `httpServer`. It starts and stops
 * listening with `httpServer`. The connections it accepted are its own though, so `httpServer.close()` does not wait
 * for them: use the returned `close()`, which stops both at once and resolves when every connection has ended.
 *
 * Failing to bind 127.0.0.1 emits "error" on `httpServer`. An error of the ::1 server goes to `onIpv6Error` instead, or to
 * `onIpv6Unavailable` on a machine without IPv6: it can arrive during shutdown, when nothing listens to `httpServer`'s
 * errors anymore and emitting one there would crash the process.
 */
export function listenOnLoopback({
    httpServer,
    port,
    onIpv6Unavailable,
    onIpv6Error
}: {
    httpServer: HTTPServer;
    port: number;
    onIpv6Unavailable: (error: NodeJS.ErrnoException) => void;
    onIpv6Error: (error: NodeJS.ErrnoException) => void;
}): { close: () => Promise<void> } {
    // The socket options http.Server creates its own sockets with
    const ipv6Server = net.createServer({ allowHalfOpen: true, noDelay: true }, (socket) => httpServer.emit("connection", socket));
    ipv6Server.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code && IPV6_UNAVAILABLE_CODES.includes(error.code)) onIpv6Unavailable(error);
        else onIpv6Error(error);
    });
    httpServer.on("listening", () => {
        // `port` may be 0, so take the one the OS assigned
        const address = httpServer.address();
        if (address && typeof address === "object") ipv6Server.listen(address.port, "::1");
    });
    httpServer.on("close", () => ipv6Server.close());
    httpServer.listen(port, "127.0.0.1");
    return {
        close: async () => {
            await Promise.all([closeServer(httpServer), closeServer(ipv6Server)]);
        }
    };
}
