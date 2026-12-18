// Issue #683: like Kubo's RPC API, the RPC server listens on loopback unless the operator gives it another address.
// "localhost" resolves to 127.0.0.1 or ::1 depending on the machine, so the default has to answer on both.
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:net";
import { get as httpGet, type Server as HTTPServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import WebSocket from "ws";
import PKC from "../../../dist/node/index.js";
import PKCWsServer from "../../../dist/node/rpc/src/index.js";
import { createInProcessRpcServer, pollUntil, uniqueTmpDataPath, type PKCWsServerType } from "../../helpers/rpc-server-harness.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";

const AUTH_KEY = "test-rpc-listen-address";
const interfaces = Object.values(networkInterfaces()).flatMap((addresses) => addresses ?? []);
const lanAddress = interfaces.find((address) => address.family === "IPv4" && !address.internal)?.address;
const hasIpv6Loopback = interfaces.some((address) => address.address === "::1");

describe("RPC server listen address", () => {
    let rpcServer: PKCWsServerType | undefined;
    let serverPKC: PKCType | undefined;
    let blocker: Server | undefined;

    const start = async (opts: { listenAddress?: string; port?: number } = {}) => {
        serverPKC = await PKC({ dataPath: uniqueTmpDataPath("pkc-rpc-listen-address"), httpRoutersOptions: [] });
        const started = await createInProcessRpcServer({ serverPKC, authKey: AUTH_KEY, ...opts });
        rpcServer = started.rpcServer;
        return started.port;
    };

    afterEach(async () => {
        if (rpcServer) await rpcServer.destroy();
        if (serverPKC && !serverPKC.destroyed) await serverPKC.destroy();
        if (blocker) await new Promise((resolve) => blocker!.close(resolve));
        rpcServer = serverPKC = blocker = undefined;
    });

    // Resolves with "open", or the error code of the refused connection
    const connect = (host: string, port: number) =>
        new Promise<string>((resolve) => {
            const ws = new WebSocket(`ws://${host}:${port}/${AUTH_KEY}`);
            ws.once("open", () => {
                ws.close();
                resolve("open");
            });
            ws.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
        });

    const pollConnect = async (host: string, port: number) => {
        let result = await connect(host, port);
        for (let i = 0; i < 20 && result !== "open"; i++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            result = await connect(host, port);
        }
        return result;
    };

    it.each([["by default", undefined] as const, ["with listenAddress: localhost", "localhost"] as const])(
        "listens on loopback only %s",
        async (_name, listenAddress) => {
            const port = await start({ listenAddress });
            expect(await connect("127.0.0.1", port)).toBe("open");
            expect(await connect("localhost", port)).toBe("open");
            if (hasIpv6Loopback) expect(await pollConnect("[::1]", port)).toBe("open");
            if (lanAddress) expect(await connect(lanAddress, port)).toBe("ECONNREFUSED");
        }
    );

    it.runIf(lanAddress)("listens on every IPv4 interface with listenAddress: 0.0.0.0", async () => {
        const port = await start({ listenAddress: "0.0.0.0" });
        expect(await connect("127.0.0.1", port)).toBe("open");
        expect(await connect(lanAddress!, port)).toBe("open");
    });

    it("listens only on the given address", async () => {
        const port = await start({ listenAddress: "127.0.0.1" });
        expect(await connect("127.0.0.1", port)).toBe("open");
        expect(await connect("[::1]", port)).not.toBe("open");
    });

    // Node reads an empty host as every interface
    it("rejects an empty listenAddress", async () => {
        await expect(PKCWsServer.PKCWsServer({ port: 0, listenAddress: "" })).rejects.toMatchObject({
            code: "ERR_INVALID_CREATE_PKC_WS_SERVER_OPTIONS_SCHEMA"
        });
    });

    it.runIf(hasIpv6Loopback)("emits an error when another program holds the port on ::1", async () => {
        blocker = createServer();
        blocker.listen(0, "::1");
        await once(blocker, "listening");
        const port = (blocker.address() as { port: number }).port;

        const errors: NodeJS.ErrnoException[] = [];
        serverPKC = await PKC({ dataPath: uniqueTmpDataPath("pkc-rpc-listen-address"), httpRoutersOptions: [] });
        ({ rpcServer } = await createInProcessRpcServer({
            serverPKC,
            authKey: AUTH_KEY,
            port,
            onCreated: (server) => server.on("error", (error) => errors.push(error))
        }));
        await pollUntil(() => errors.length > 0);
        expect(errors[0]).toMatchObject({ code: "EADDRINUSE", address: "::1" });
        expect(await connect("127.0.0.1", port)).toBe("open");
    });

    // destroy() removes the forwarding of httpServer's errors, and the ::1 bind can still fail after that
    it.runIf(hasIpv6Loopback)("emits the ::1 bind error on the RPC server when destroy() was already called", async () => {
        blocker = createServer();
        blocker.listen(0, "::1");
        await once(blocker, "listening");
        const port = (blocker.address() as { port: number }).port;
        const server = await PKCWsServer.PKCWsServer({
            port,
            authKey: AUTH_KEY,
            pkcOptions: { dataPath: uniqueTmpDataPath("pkc-rpc-listen-address"), httpRoutersOptions: [] }
        });
        const errors: NodeJS.ErrnoException[] = [];
        server.on("error", (error) => errors.push(error));
        await server.destroy();
        await pollUntil(() => errors.length > 0);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({ code: "EADDRINUSE", address: "::1" });
    });

    it("stops listening on every address after destroy()", async () => {
        const port = await start();
        if (hasIpv6Loopback) expect(await pollConnect("[::1]", port)).toBe("open");
        await rpcServer!.destroy();
        expect(await connect("127.0.0.1", port)).toBe("ECONNREFUSED");
        if (hasIpv6Loopback) expect(await connect("[::1]", port)).toBe("ECONNREFUSED");
        rpcServer = undefined;
    });

    // An export download is a plain HTTP request. The sockets accepted on ::1 are not httpServer's own, so
    // httpServer.close() alone does not wait for them and leaves ::1 listening
    it.each(hasIpv6Loopback ? ["127.0.0.1", "::1"] : ["127.0.0.1"])(
        "destroy() waits for a request in progress on %s and accepts no new connection meanwhile",
        async (host) => {
            const port = await start();
            if (host === "::1") expect(await pollConnect("[::1]", port)).toBe("open");
            let response: ServerResponse | undefined;
            (
                rpcServer as unknown as { _handleExportsHttpRequest: (req: unknown, res: ServerResponse) => Promise<void> }
            )._handleExportsHttpRequest = async (_req, res) => void (response = res);
            const requestDone = new Promise<string>((resolve, reject) => {
                httpGet({ host, port, path: "/exports/in-progress", agent: false }, (res) => {
                    let body = "";
                    res.on("data", (chunk) => (body += chunk));
                    res.on("end", () => resolve(body));
                }).on("error", reject);
            });
            await pollUntil(() => response !== undefined);

            let destroyed = false;
            const destroying = rpcServer!.destroy().then(() => (destroyed = true));
            await new Promise((resolve) => setTimeout(resolve, 300));
            const whileDraining = { destroyed, ipv4: await connect("127.0.0.1", port), ipv6: await connect("[::1]", port) };
            response!.end("complete");
            expect(await requestDone).toBe("complete");
            await destroying;
            rpcServer = undefined;
            expect(whileDraining).toEqual({
                destroyed: false,
                ipv4: "ECONNREFUSED",
                ipv6: hasIpv6Loopback ? "ECONNREFUSED" : expect.any(String)
            });
        }
    );

    it("destroy() right after creation releases both addresses", async () => {
        serverPKC = await PKC({ dataPath: uniqueTmpDataPath("pkc-rpc-listen-address"), httpRoutersOptions: [] });
        let httpServer: HTTPServer | undefined;
        let destroyed: Promise<void> | undefined;
        const { port } = await createInProcessRpcServer({
            serverPKC,
            authKey: AUTH_KEY,
            onCreated: (server) => {
                httpServer = (server as unknown as { _httpServer: HTTPServer })._httpServer;
                httpServer.once("listening", () => (destroyed = server.destroy()));
            }
        });
        await pollUntil(() => destroyed !== undefined);
        await destroyed;
        expect(httpServer!.listening).toBe(false);
        if (hasIpv6Loopback) expect(await connect("[::1]", port)).toBe("ECONNREFUSED");
    });
});
