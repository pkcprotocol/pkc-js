import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";
import PKC from "../../../dist/node/index.js";
import { MockHttpRouter, extractRawProviderPayloads } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { ProvideToRoutersOptions } from "../../../dist/node/helia/helia-for-pkc.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";

// How a pkc-js node announces blocks (issue #708): libp2p's contentRouting.provide(), which our fork of the delegated
// routing client implements, against MockHttpRouters that verify records the way pkc-http-router does. The fork's own
// suite covers interop with the real pkc-http-router. No network beyond loopback, no test server.
//
// Skipped under RPC: this drives the PKC's own libp2p-js node, which an RPC client does not have.

const makeCids = async (label: string, count: number) =>
    Promise.all(
        Array.from({ length: count }, async (_, i) =>
            CID.createV1(raw.code, await sha256.digest(new TextEncoder().encode(`provide-to-routers ${label} ${i}`)))
        )
    );

describeSkipIfRpc("contentRouting.provide() of a pkc-js node", () => {
    const dataPaths: string[] = [];
    const pkcs: PKCType[] = [];
    const routers: MockHttpRouter[] = [];
    let goneUrl: string;

    const makePkc = async (key: string, httpRoutersOptions: string[]) => {
        const dataPath = path.resolve(".tmp", `provide-to-routers-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        dataPaths.push(dataPath);
        const pkc = await PKC({
            kuboRpcClientsOptions: [],
            pubsubKuboRpcClientsOptions: [],
            libp2pJsClientsOptions: [{ key, libp2pOptions: { addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] } } }],
            httpRoutersOptions,
            dataPath
        });
        pkcs.push(pkc);
        return pkc;
    };
    const libp2pOf = (pkc: PKCType) => Object.values(pkc.clients.libp2pJsClients)[0]._helia.libp2p;
    const putsOf = (router: MockHttpRouter) => router.requests.filter((request) => request.method === "PUT");

    beforeAll(async () => {
        for (let i = 0; i < 2; i++) {
            const router = new MockHttpRouter({ verifySignatures: true });
            await router.start();
            routers.push(router);
        }
        // Started and shut down again: its port refuses connections. (The mock's fault modes apply to GETs only.)
        const gone = new MockHttpRouter();
        await gone.start();
        goneUrl = gone.url;
        await gone.destroy();
    });

    afterAll(async () => {
        for (const pkc of pkcs) await pkc.destroy();
        for (const router of routers) await router.destroy();
        for (const dataPath of dataPaths) fs.rmSync(dataPath, { recursive: true, force: true });
    });

    it("sends nothing until provide() is called", async () => {
        const libp2p = libp2pOf(await makePkc("provide-nothing", [routers[0].url]));
        expect(libp2p.status).toBe("started");
        expect(putsOf(routers[0])).toEqual([]);
    });

    it("announces to every router, 100 cids per request, in the record Kubo sends, and the routers serve it", async () => {
        const libp2p = libp2pOf(await makePkc("provide-all", [routers[0].url, routers[1].url]));
        const cids = await makeCids("all", 250);
        await Promise.all(cids.map((cid) => libp2p.contentRouting.provide(cid)));

        const addrs = libp2p.getMultiaddrs().map((addr) => addr.toString().replace(/\/p2p\/.*$/, ""));
        for (const router of routers) {
            expect(router.rejectedProviderPublishCount).toBe(0);
            const records = putsOf(router).map((put) => JSON.parse(put.body).Providers[0]);
            expect(records.map((record) => record.Payload.Keys.length).sort((a, b) => b - a)).toEqual([100, 100, 50]);
            for (const record of records) {
                expect(record).toMatchObject({ Schema: "bitswap", Protocol: "transport-bitswap" });
                // boxo's struct order, which is what a byte-exact verifier sees; the TTL is 24h in nanoseconds
                expect(Object.keys(record.Payload)).toEqual(["Keys", "Timestamp", "AdvisoryTTL", "ID", "Addrs"]);
                expect(record.Payload.AdvisoryTTL).toBe(86_400_000_000_000);
            }
            for (const cid of [cids[0], cids[149], cids[249]]) {
                const providers = router.getProvidersFor(cid.toString());
                expect(providers.map((provider) => provider.ID)).toEqual([libp2p.peerId.toString()]);
                expect(providers[0].Addrs).toEqual(addrs);
            }
        }
    });

    it("a router that verifies refuses the record once its payload, or the peer it names, is changed", async () => {
        const router = new MockHttpRouter({ verifySignatures: true });
        await router.start();
        routers.push(router);
        const libp2p = libp2pOf(await makePkc("provide-tampered", [router.url]));
        const otherPeerId = libp2pOf(await makePkc("provide-other-peer", [router.url])).peerId.toString();
        await libp2p.contentRouting.provide((await makeCids("tampered", 1))[0]);
        const body = putsOf(router)[0].body;
        const payload = JSON.parse(body).Providers[0].Payload;
        expect(extractRawProviderPayloads(body)).toEqual([JSON.stringify(payload)]);
        const put = (sent: string) => fetch(`${router.url}/routing/v1/providers/`, { method: "PUT", body: sent });
        for (const tampered of [body.replace("/ip4/127.0.0.1/", "/ip4/127.0.0.2/"), body.replace(payload.ID, otherPeerId)]) {
            expect(tampered).not.toBe(body);
            expect((await put(tampered)).status).toBe(403);
        }
        // the same request unchanged is accepted, so it was the change that was refused
        expect((await put(body)).status).toBe(200);
        expect([router.acceptedProviderPublishCount, router.rejectedProviderPublishCount]).toEqual([2, 2]);
        // a request that is no provider publish is neither accepted nor refused for its signature
        for (const notAPublish of ["{}", "null"]) expect((await put(notAPublish)).status).toBe(400);
        expect([router.acceptedProviderPublishCount, router.rejectedProviderPublishCount]).toEqual([2, 2]);
    });

    describe("with one router down", () => {
        let libp2p: ReturnType<typeof libp2pOf>;
        beforeAll(async () => {
            libp2p = libp2pOf(await makePkc("provide-one-down", [goneUrl, routers[1].url]));
        });

        it("onRouterFailure names the router that is down, and provide() waits until the other has the record", async () => {
            const [cid] = await makeCids("one-down", 1);
            const failures: string[] = [];
            const options: ProvideToRoutersOptions = { onRouterFailure: ({ routerUrl }) => failures.push(routerUrl) };
            await libp2p.contentRouting.provide(cid, options);
            expect(failures).toEqual([goneUrl]);
            expect(routers[1].hasProvidersFor(cid.toString())).toBe(true);
        });

        it("without onRouterFailure it rejects, as libp2p's provide() does", async () => {
            const [cid] = await makeCids("one-down-rejects", 1);
            await expect(libp2p.contentRouting.provide(cid)).rejects.toThrow();
        });
    });
});
