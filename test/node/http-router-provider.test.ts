import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";
import { HttpRouterProvider, addrsForProviderRecord, buildSignedProvidersBody } from "@pkcprotocol/http-router-provider";
import { MockHttpRouter, extractRawProviderPayloads } from "../../dist/node/runtime/node/test/mock-http-router.js";

// The provider announcer a Helia host uses instead of Kubo's (issue #708), @pkcprotocol/http-router-provider, against
// pkc-js's MockHttpRouter with signature verification on, the router the other Helia host tests announce to. The
// package's own suite covers interop with the real pkc-http-router. No network beyond loopback, no test server.

const makeCids = async (count: number) =>
    Promise.all(
        Array.from({ length: count }, async (_, i) =>
            CID.createV1(raw.code, await sha256.digest(new TextEncoder().encode(`http-router-provider ${i}`))).toString()
        )
    );

describe("HttpRouterProvider", () => {
    const routers: MockHttpRouter[] = [];
    let privateKey: Awaited<ReturnType<typeof generateKeyPair>>;
    let peerId: string;
    const addrs = ["/ip4/127.0.0.1/tcp/4002", "/ip4/127.0.0.1/tcp/4003/ws"];

    beforeAll(async () => {
        for (let i = 0; i < 2; i++) {
            const router = new MockHttpRouter({ verifySignatures: true });
            await router.start();
            routers.push(router);
        }
        privateKey = await generateKeyPair("Ed25519");
        peerId = peerIdFromPrivateKey(privateKey).toString();
    });

    afterAll(async () => {
        await Promise.all(routers.map((router) => router.destroy()));
    });

    it("sends the record Kubo sends: bitswap schema, transport-bitswap protocol, AdvisoryTTL in nanoseconds", async () => {
        const body = await buildSignedProvidersBody(
            { peerId, addrs, keys: ["bafkqaaa"], timestampMs: 1_700_000_000_000, advisoryTtlMs: 24 * 60 * 60 * 1000 },
            privateKey
        );
        const parsed = JSON.parse(body);
        expect(parsed.Providers).toHaveLength(1);
        const [record] = parsed.Providers;
        expect(record.Schema).toBe("bitswap");
        expect(record.Protocol).toBe("transport-bitswap");
        expect(record.Signature.startsWith("m")).toBe(true);
        // boxo's struct order, which is what a byte-exact verifier sees
        expect(Object.keys(record.Payload)).toEqual(["Keys", "Timestamp", "AdvisoryTTL", "ID", "Addrs"]);
        expect(record.Payload.AdvisoryTTL).toBe(86_400_000_000_000);
        expect(record.Payload.Timestamp).toBe(1_700_000_000_000);
        expect(extractRawProviderPayloads(body)).toEqual([JSON.stringify(record.Payload)]);
    });

    it("announces to every router, 100 keys per request, and each router accepts and serves the records", async () => {
        const provider = new HttpRouterProvider({ signer: privateKey, peerId, getAddrs: () => addrs, routers: routers.map((r) => r.url) });
        const cids = await makeCids(250);
        const result = await provider.provide(cids);

        expect(result.failures).toEqual([]);
        expect(result.keys).toBe(250);
        expect(result.requests).toBe(6); // 3 chunks x 2 routers
        for (const router of routers) {
            expect(router.rejectedProviderPublishCount).toBe(0);
            const puts = router.requests.filter((request) => request.method === "PUT");
            expect(puts.map((put) => JSON.parse(put.body).Providers[0].Payload.Keys.length)).toEqual([100, 100, 50]);
            expect(puts.every((put) => put.url === "/routing/v1/providers/")).toBe(true);
            for (const cid of [cids[0], cids[149], cids[249]]) {
                const providers = router.getProvidersFor(cid);
                expect(providers.map((p) => p.ID)).toEqual([peerId]);
                expect(providers[0].Addrs).toEqual(addrs);
            }
        }
    });

    it("a router that verifies refuses a record whose payload was changed after signing", async () => {
        const router = routers[0];
        const before = router.rejectedProviderPublishCount;
        const body = await buildSignedProvidersBody(
            { peerId, addrs, keys: (await makeCids(1)).slice(0, 1), timestampMs: Date.now(), advisoryTtlMs: 1000 },
            privateKey
        );
        const tampered = body.replace("/tcp/4002", "/tcp/4009");
        const res = await fetch(`${router.url}/routing/v1/providers/`, { method: "PUT", body: tampered });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "invalid_signature" });
        expect(router.rejectedProviderPublishCount).toBe(before + 1);
    });

    it("a router that verifies refuses a record signed by another key than its peer id", async () => {
        const otherKey = await generateKeyPair("Ed25519");
        const body = await buildSignedProvidersBody(
            { peerId, addrs, keys: (await makeCids(1)).slice(0, 1), timestampMs: Date.now(), advisoryTtlMs: 1000 },
            otherKey
        );
        const res = await fetch(`${routers[1].url}/routing/v1/providers/`, { method: "PUT", body });
        expect(res.status).toBe(403);
    });

    it("reports a router it cannot reach without throwing, and still announces to the others", async () => {
        // Started and shut down again: its port refuses connections. (The mock's fault modes apply to GETs only.)
        const gone = new MockHttpRouter();
        await gone.start();
        const goneUrl = gone.url;
        await gone.destroy();
        const provider = new HttpRouterProvider({ signer: privateKey, peerId, getAddrs: () => addrs, routers: [goneUrl, routers[0].url] });
        const cids = await makeCids(3);
        const result = await provider.provide(cids);
        expect(result.failures.map((failure) => failure.router)).toEqual([goneUrl]);
        expect(provider.requestsSent).toEqual({ ok: 1, failed: 1 });
        expect(routers[0].getProvidersFor(cids[2]).map((p) => p.ID)).toEqual([peerId]);
    });
});

describe("addrsForProviderRecord", () => {
    const peerId = "12D3KooWDpJ7As7BWAwRMfu1VU2WCqNjvq387JEYKDBj4kx6nXTN";

    it("keeps public and DNS addresses when there are any, and drops the /p2p suffix", () => {
        expect(
            addrsForProviderRecord(
                [
                    `/ip4/203.0.113.7/tcp/4002/p2p/${peerId}`,
                    "/ip4/192.168.1.5/tcp/4002",
                    "/dns4/abc.libp2p.direct/tcp/4003/tls/ws",
                    "/ip4/127.0.0.1/tcp/4002"
                ],
                peerId
            )
        ).toEqual(["/ip4/203.0.113.7/tcp/4002", "/dns4/abc.libp2p.direct/tcp/4003/tls/ws"]);
    });

    it("turns private interface addresses into unspecified-address sentinels when nothing public is known", () => {
        expect(addrsForProviderRecord(["/ip4/192.168.1.5/tcp/4002", "/ip4/127.0.0.1/tcp/4002"], peerId)).toEqual(["/ip4/0.0.0.0/tcp/4002"]);
    });

    it("announces loopback addresses when that is all the node listens on", () => {
        expect(addrsForProviderRecord(["/ip4/127.0.0.1/tcp/4002"], peerId)).toEqual(["/ip4/127.0.0.1/tcp/4002"]);
    });
});
