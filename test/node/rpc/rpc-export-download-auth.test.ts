// Issue #743: GET /exports/<exportId> asked for no auth key, so requireAuthKey (#684) did not cover community backups,
// and neither did the rule that another machine needs the key. The download now follows the rule of the WebSocket
// connection, with the key in an Authorization header so that it stays out of URLs.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { request, type IncomingHttpHeaders } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import PKC from "../../../dist/node/index.js";
import { createInProcessRpcServer, uniqueTmpDataPath, type PKCWsServerType } from "../../helpers/rpc-server-harness.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";

const AUTH_KEY = "test-rpc-export-download-auth";
const bearer = { authorization: `Bearer ${AUTH_KEY}` };

type Answer = { status: number; headers: IncomingHttpHeaders; bytes: number };

const get = (port: number, urlPath: string, headers: Record<string, string> = {}, method = "GET") =>
    new Promise<Answer>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path: urlPath, headers, method }, (res) => {
            let bytes = 0;
            res.on("data", (chunk: Buffer) => (bytes += chunk.length));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes }));
            res.on("error", reject);
        });
        req.on("error", reject);
        req.end();
    });

describe.each([
    { requireAuthKey: true, keyless: 401 },
    { requireAuthKey: false, keyless: 200 },
    { requireAuthKey: undefined, keyless: 200 }
])("export download with requireAuthKey: $requireAuthKey", ({ requireAuthKey, keyless }) => {
    let rpcServer: PKCWsServerType;
    let serverPKC: PKCType;
    let port: number;
    let dataPath: string;

    // A finished backup whose community is not loaded, which the server serves from <dataPath>/exports/<exportId>.sqlite
    const makeExport = () => {
        const exportId = randomUUID();
        const filePath = path.join(dataPath, "exports", `${exportId}.sqlite`);
        mkdirSync(path.dirname(filePath), { recursive: true });
        const db = new Database(filePath);
        db.exec("CREATE TABLE keyv (key TEXT PRIMARY KEY, value TEXT)");
        db.close();
        return { exportId, filePath, url: `/exports/${exportId}` };
    };

    // The server reads the address of the other end from here, so this is a request from another machine
    const fromAnotherMachine = async <T>(run: () => Promise<T>) => {
        const server = rpcServer as unknown as { _getIpFromConnectionRequest: (req: unknown) => string };
        const original = server._getIpFromConnectionRequest;
        server._getIpFromConnectionRequest = () => "::ffff:192.168.1.80";
        try {
            return await run();
        } finally {
            server._getIpFromConnectionRequest = original;
        }
    };

    const expectRefused = (answer: Answer, filePath: string) => {
        expect(answer.status).toBe(401);
        expect(answer.headers["www-authenticate"]).toBe("Bearer");
        expect(answer.bytes).toBe(0);
        expect(existsSync(filePath)).toBe(true);
    };

    const expectServed = (answer: Answer) => {
        expect(answer.status).toBe(200);
        expect(answer.bytes).toBeGreaterThan(0);
    };

    beforeAll(async () => {
        dataPath = uniqueTmpDataPath("pkc-rpc-export-download-auth");
        serverPKC = await PKC({ dataPath, httpRoutersOptions: [] });
        ({ rpcServer, port } = await createInProcessRpcServer({ serverPKC, authKey: AUTH_KEY, requireAuthKey }));
    });

    afterAll(async () => {
        if (rpcServer) await rpcServer.destroy();
        if (serverPKC && !serverPKC.destroyed) await serverPKC.destroy();
    });

    it(`answers a keyless download from this machine with ${keyless}`, async () => {
        const { url, filePath } = makeExport();
        const answer = await get(port, url);
        if (keyless === 401) expectRefused(answer, filePath);
        else expectServed(answer);
    });

    it(`answers a wrong key from this machine with ${keyless}`, async () => {
        const { url, filePath } = makeExport();
        const answer = await get(port, url, { authorization: `Bearer ${AUTH_KEY}-typo` });
        if (keyless === 401) expectRefused(answer, filePath);
        else expectServed(answer);
    });

    it.each([
        ["behind a proxy that adds X-Forwarded-For", { "x-forwarded-for": "203.0.113.7" }],
        ["from a remote web page", { origin: "https://evil.example" }],
        ["from a sandboxed page, whose Origin is null", { origin: "null" }]
    ])("refuses a keyless download %s", async (_name, headers) => {
        const { url, filePath } = makeExport();
        expectRefused(await get(port, url, headers), filePath);
        expectRefused(await get(port, url, { ...headers, authorization: `Bearer ${AUTH_KEY}-typo` }), filePath);
        expectServed(await get(port, url, { ...headers, ...bearer }));
    });

    it("refuses a keyless download from another machine", async () => {
        const { url, filePath } = makeExport();
        await fromAnotherMachine(async () => {
            expectRefused(await get(port, url), filePath);
            expectRefused(await get(port, url, { authorization: `Bearer ${AUTH_KEY}-typo` }), filePath);
            expectServed(await get(port, url, bearer));
        });
    });

    it("takes the key only from the Authorization header, never from the URL", async () => {
        const { exportId, url, filePath } = makeExport();
        await fromAnotherMachine(async () => {
            expectRefused(await get(port, `${url}?authKey=${AUTH_KEY}`), filePath);
            expectRefused(await get(port, `${url}?${AUTH_KEY}`), filePath);
            expectRefused(await get(port, url, { authorization: AUTH_KEY }), filePath);
            expectRefused(await get(port, url, { authorization: `Basic ${AUTH_KEY}` }), filePath);
            expect((await get(port, `/${AUTH_KEY}/exports/${exportId}`)).status).toBe(404);
            expect(existsSync(filePath)).toBe(true);
        });
    });

    it("accepts the key from this machine, and the scheme in any letter case", async () => {
        expectServed(await get(port, makeExport().url, bearer));
        expectServed(await get(port, makeExport().url, { authorization: `bearer ${AUTH_KEY}` }));
    });

    it("does not tell a refused request whether the export exists", async () => {
        const unknown = `/exports/${randomUUID()}`;
        await fromAnotherMachine(async () => {
            const answer = await get(port, unknown);
            expect(answer.status).toBe(401);
            expect(answer.headers["www-authenticate"]).toBe("Bearer");
        });
        expect((await get(port, unknown, bearer)).status).toBe(404);
    });

    it("deletes the file after a download with the key, as before", async () => {
        const { url, filePath } = makeExport();
        expectServed(await get(port, url, bearer));
        await expect.poll(() => existsSync(filePath)).toBe(false);
    });
});
