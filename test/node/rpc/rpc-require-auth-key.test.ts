// Issue #684: the RPC server trusts connections from its own machine without the auth key. A client behind a reverse
// proxy or tunnel on that machine looks the same, unless the proxy adds X-Forwarded-For, and so does any other local
// process. requireAuthKey is the operator's opt-in to ask every connection for the key, like Kubo's API.Authorizations.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { connect as netConnect, createServer, type AddressInfo, type Server } from "node:net";
import { once } from "node:events";
import WebSocket from "ws";
import PKC from "../../../dist/node/index.js";
import PKCWsServer from "../../../dist/node/rpc/src/index.js";
import { createInProcessRpcServer, uniqueTmpDataPath, type PKCWsServerType } from "../../helpers/rpc-server-harness.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";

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
    it.each([[undefined], [""]])("refuses to start with authKey: %j", async (authKey) => {
        await expect(PKCWsServer.PKCWsServer({ port: 0, authKey, requireAuthKey: true })).rejects.toMatchObject({
            code: "ERR_INVALID_CREATE_PKC_WS_SERVER_OPTIONS_SCHEMA"
        });
    });
});
