import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createKuboRpcClient, importSignerIntoKuboNode as importInNode } from "../../../dist/node/runtime/node/util.js";
import { importSignerIntoKuboNode as importInBrowser } from "../../../dist/browser/runtime/browser/util.js";
import type { PKCError } from "../../../dist/node/pkc-error.js";

type Log = Parameters<typeof createKuboRpcClient>[1];
const log = Object.assign(() => {}, { trace: () => {}, error: () => {} }) as unknown as Log;
const ipfsKey = new Uint8Array([8, 1, 18, 2, 0, 255]);

type ReceivedRequest = { url: URL; headers: http.IncomingHttpHeaders; body: Buffer };
type Answer = { status: number; body: object } | "drop-connection";

// Issue #725: signers are imported with the Kubo client's key.import. The server stands in for Kubo so that a test can
// choose the answer. The error messages are the ones Kubo 0.43.2 sends, all of them with HTTP 500.
describe("importSignerIntoKuboNode", () => {
    let server: http.Server;
    let kuboRpcClient: Parameters<typeof importInNode>[0]["kuboRpcClient"];
    let requests: ReceivedRequest[];
    let answers: Answer[];

    const kuboError = (Message: string): Answer => ({ status: 500, body: { Message, Code: 0, Type: "error" } });
    const imported = (Name: string): Answer => ({ status: 200, body: { Name, Id: "12D3KooWTest" } });

    beforeEach(async () => {
        requests = [];
        answers = [];
        server = http.createServer((req, res) => {
            const url = new URL(req.url!, "http://localhost");
            const chunks: Buffer[] = [];
            req.on("data", (chunk: Buffer) => chunks.push(chunk));
            req.on("end", () => {
                if (!url.pathname.endsWith("/key/import")) return void res.writeHead(404).end();
                requests.push({ url, headers: req.headers, body: Buffer.concat(chunks) });
                const answer = answers.shift();
                if (!answer) return void res.writeHead(400).end("unexpected request");
                if (answer === "drop-connection") return void req.socket.destroy();
                res.writeHead(answer.status, { "Content-Type": "application/json" }).end(JSON.stringify(answer.body));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`;
        kuboRpcClient = { url, _client: await createKuboRpcClient({ url, headers: { authorization: "Bearer test" } }, log) };
    });

    afterEach(async () => {
        await kuboRpcClient._client.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    for (const { runtime, importSigner } of [
        { runtime: "node", importSigner: importInNode },
        { runtime: "browser", importSigner: importInBrowser as unknown as typeof importInNode }
    ]) {
        describe(`${runtime} runtime`, () => {
            it("sends the key through the client, with the name encoded", async () => {
                const ipnsKeyName = "a name&ipns-base=base36";
                answers = [imported(ipnsKeyName)];
                const result = await importSigner({ ipnsKeyName, ipfsKey, kuboRpcClient, log });
                expect(result).to.deep.equal({ id: "12D3KooWTest", name: ipnsKeyName });
                expect(requests).to.have.length(1);
                expect(requests[0].url.searchParams.getAll("arg")).to.deep.equal([ipnsKeyName]);
                expect(requests[0].url.searchParams.getAll("ipns-base")).to.deep.equal(["b58mh"]);
                expect(requests[0].headers.authorization).to.equal("Bearer test");
                expect(requests[0].body.includes(Buffer.from(ipfsKey))).to.equal(true);
            });

            it("returns undefined when Kubo already has the key", async () => {
                answers = [kuboError("key with name 'my-key' already exists")];
                expect(await importSigner({ ipnsKeyName: "my-key", ipfsKey, kuboRpcClient, log })).to.equal(undefined);
            });

            it("throws ERR_FAILED_TO_IMPORT_IPFS_KEY on any other HTTP 500, without asking again", async () => {
                const message = "cannot import key with name 'self'";
                answers = [kuboError(message)];
                const error = await importSigner({ ipnsKeyName: "self", ipfsKey, kuboRpcClient, log }).then(
                    (): undefined => undefined,
                    (e: unknown) => e as PKCError
                );
                expect(error?.code).to.equal("ERR_FAILED_TO_IMPORT_IPFS_KEY");
                expect(error?.details).to.include({ status: 500, kuboErrorMessage: message, ipnsKeyName: "self" });
                expect(requests).to.have.length(1);
            });
        });
    }

    it("asks again in node when the connection broke before Kubo answered", async () => {
        answers = ["drop-connection", imported("my-key")];
        const result = await importInNode({ ipnsKeyName: "my-key", ipfsKey, kuboRpcClient, log });
        expect(result).to.deep.equal({ id: "12D3KooWTest", name: "my-key" });
        expect(requests).to.have.length(2);
    });

    it("rejects an empty key at once in node, without retrying", async () => {
        const errorLog = vi.fn();
        const spiedLog = Object.assign(() => {}, { trace: () => {}, error: errorLog }) as unknown as Log;
        await expect(importInNode({ ipnsKeyName: "my-key", ipfsKey: new Uint8Array(), kuboRpcClient, log: spiedLog })).rejects.toThrow(
            "ipfsKey needs to be defined"
        );
        expect(errorLog).not.toHaveBeenCalled(); // logged once per failed attempt
        expect(requests).to.have.length(0);
    });
});
