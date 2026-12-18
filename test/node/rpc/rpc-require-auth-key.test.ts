// Issue #684: the RPC server trusts connections from its own machine without the auth key. A client behind a reverse
// proxy or tunnel on that machine looks the same, unless the proxy adds X-Forwarded-For, and so does any other local
// process. requireAuthKey is the operator's opt-in to ask every connection for the key, like Kubo's API.Authorizations.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { connect as netConnect, createServer, type AddressInfo, type Server } from "node:net";
import { once } from "node:events";
import { createRequire } from "node:module";
import WebSocket from "ws";
import { createLogger } from "@pkcprotocol/pkc-logger";
import PKC from "../../../dist/node/index.js";
import PKCWsServer from "../../../dist/node/rpc/src/index.js";
import { rpcUrlWithoutAuthKey } from "../../../dist/node/clients/rpc-client/rpc-url.js";
import { createInProcessRpcServer, pollUntil, uniqueTmpDataPath, type PKCWsServerType } from "../../helpers/rpc-server-harness.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";

const debugModule: { enable: (namespaces: string) => void; disable: () => string } = createRequire(import.meta.url)("debug");

const AUTH_KEY = "test-rpc-require-auth-key";

// Resolves with 101 when the upgrade succeeds, or the HTTP status the server refused it with
const connect = (url: string, origin?: string) =>
    new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(url, origin === undefined ? {} : { origin });
        ws.once("open", () => {
            ws.close();
            resolve(101);
        });
        ws.once("unexpected-response", (req, res) => {
            res.resume();
            req.destroy();
            resolve(res.statusCode ?? 0);
        });
        ws.once("error", (error) => {
            if (ws.readyState !== WebSocket.CLOSED) reject(error);
        });
    });

describe.each([
    { requireAuthKey: true, keyless: 403 },
    { requireAuthKey: false, keyless: 101 },
    { requireAuthKey: undefined, keyless: 101 }
])("RPC server with requireAuthKey: $requireAuthKey", ({ requireAuthKey, keyless }) => {
    let rpcServer: PKCWsServerType;
    let serverPKC: PKCType;
    let proxy: Server;
    let port: number;
    let proxyPort: number;

    beforeAll(async () => {
        serverPKC = await PKC({ dataPath: uniqueTmpDataPath("pkc-rpc-require-auth-key"), httpRoutersOptions: [] });
        ({ rpcServer, port } = await createInProcessRpcServer({ serverPKC, authKey: AUTH_KEY, requireAuthKey }));
        // Forwards bytes, so like an SSH tunnel it has no way to add X-Forwarded-For
        proxy = createServer((socket) => {
            const upstream = netConnect(port, "127.0.0.1");
            socket.on("error", () => upstream.destroy());
            upstream.on("error", () => socket.destroy());
            socket.pipe(upstream).pipe(socket);
        });
        proxy.listen(0, "127.0.0.1");
        await once(proxy, "listening");
        proxyPort = (proxy.address() as AddressInfo).port;
    });

    afterAll(async () => {
        if (rpcServer) await rpcServer.destroy();
        if (proxy) await new Promise((resolve) => proxy.close(resolve));
        if (serverPKC && !serverPKC.destroyed) await serverPKC.destroy();
    });

    it.each([
        ["no Origin header", undefined],
        ["a desktop app's file:// page", "file://"],
        ["a page on localhost", "http://localhost:3000"]
    ])(`answers a keyless localhost connection with ${keyless}: %s`, async (_name, origin) => {
        expect(await connect(`ws://127.0.0.1:${port}/`, origin)).toBe(keyless);
    });

    it(`answers a keyless connection through a local proxy with ${keyless}`, async () => {
        expect(await connect(`ws://127.0.0.1:${proxyPort}/`)).toBe(keyless);
    });

    it(`answers a wrong key on localhost with ${keyless}`, async () => {
        expect(await connect(`ws://127.0.0.1:${port}/wrong-key`)).toBe(keyless);
    });

    it("accepts the auth key on localhost, through the proxy, and from a remote web page", async () => {
        expect(await connect(`ws://127.0.0.1:${port}/${AUTH_KEY}`)).toBe(101);
        expect(await connect(`ws://127.0.0.1:${proxyPort}/${AUTH_KEY}`)).toBe(101);
        expect(await connect(`ws://127.0.0.1:${port}/${AUTH_KEY}`, "https://evil.example")).toBe(101);
    });
});

describe("RPC server with requireAuthKey and no usable authKey", () => {
    // A URL changes these, so no client could ever present them
    it.each([["a b"], ["a#b"], ["a?b"], ["é"], [".."]])("refuses to start with authKey: %j, which a URL changes", async (authKey) => {
        await expect(PKCWsServer.PKCWsServer({ port: 0, authKey, requireAuthKey: true })).rejects.toMatchObject({
            code: "ERR_INVALID_CREATE_PKC_WS_SERVER_OPTIONS_SCHEMA"
        });
    });

    it("does not put the refused key in the error", async () => {
        const authKey = "my secret key";
        const error: Error & { details?: unknown } = await PKCWsServer.PKCWsServer({ port: 0, authKey, requireAuthKey: true }).then(
            () => Promise.reject(new Error("should have refused the key")),
            (e) => e
        );
        expect(error).toMatchObject({ code: "ERR_INVALID_CREATE_PKC_WS_SERVER_OPTIONS_SCHEMA" });
        expect(`${error.stack}${JSON.stringify(error)}${JSON.stringify(error.details)}`).not.toContain(authKey);
    });

    it.each([[undefined], [""]])("refuses to start with authKey: %j", async (authKey) => {
        await expect(PKCWsServer.PKCWsServer({ port: 0, authKey, requireAuthKey: true })).rejects.toMatchObject({
            code: "ERR_INVALID_CREATE_PKC_WS_SERVER_OPTIONS_SCHEMA"
        });
    });
});

describe("the auth key stays out of the logs", () => {
    it.each([
        ["ws://localhost:9138", "ws://localhost:9138"],
        ["ws://localhost:9138/", "ws://localhost:9138"],
        ["wss://example.com/my-key", "wss://example.com/[auth key redacted]"],
        ["ws://[::1]:9138/a/b", "ws://[::1]:9138/[auth key redacted]"],
        ["ws://localhost:9138/?my-key", "ws://localhost:9138/[auth key redacted]"],
        ["not a url with my-key", "[invalid RPC url]"]
    ])("rpcUrlWithoutAuthKey(%s) is %s", (rpcUrl, expected) => {
        expect(rpcUrlWithoutAuthKey(rpcUrl)).toBe(expected);
    });

    it("neither the server nor a client logs it, with the right key or a mistyped one", async () => {
        const previousNamespaces = debugModule.disable();
        debugModule.enable("pkc-js*");
        const root = createLogger({ buffer: { maxBytes: 8 * 1024 * 1024 } });
        const serverPKC = await PKC({
            dataPath: uniqueTmpDataPath("pkc-rpc-auth-key-logs"),
            httpRoutersOptions: [],
            logger: { instance: root }
        });
        const { rpcServer, rpcUrl } = await createInProcessRpcServer({ serverPKC, authKey: AUTH_KEY, requireAuthKey: true });
        try {
            for (const key of [AUTH_KEY, `${AUTH_KEY}-typo`]) {
                const errors: unknown[] = [];
                let connected = false;
                const client = await PKC({
                    pkcRpcClientsOptions: [`${rpcUrl}/${key}`],
                    httpRoutersOptions: [],
                    logger: { instance: root }
                });
                client.on("error", (error) => errors.push(error));
                client.once("communitieschange", () => (connected = true));
                await pollUntil(() => connected || errors.length > 0);
                expect(connected).toBe(key === AUTH_KEY);
                expect(root.getLogs({ regex: { source: "auth key redacted" } }).entries.length).toBeGreaterThan(0);
                expect(root.getLogs({ regex: { source: AUTH_KEY } }).entries).toEqual([]);
                await client.destroy();
            }
        } finally {
            await rpcServer.destroy();
            if (!serverPKC.destroyed) await serverPKC.destroy();
            debugModule.enable(previousNamespaces);
        }
    });
});
