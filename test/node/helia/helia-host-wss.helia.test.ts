import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPrivateKey } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as x509 from "@peculiar/x509";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { webSockets } from "@libp2p/websockets";
import { Key } from "interface-datastore";
import { mockPKCV2, createSubWithNoChallenge, publishRandomPost, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import { autoTlsIsWanted } from "../../../dist/node/runtime/node/helia-host/auto-tls.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";

// A Helia community host browsers can dial: a WebSocket listener with an AutoTLS certificate (issue #708). The certificate
// is put in the node's datastore beforehand, as after a first run: issuing one takes a public machine and Let's Encrypt.

describe("autoTlsIsWanted", () => {
    const ws = "/ip4/0.0.0.0/tcp/4003/ws";
    it.each([
        ["nothing to listen on", {}, false],
        ["TCP only", { listen: ["/ip4/0.0.0.0/tcp/4002"] }, false],
        ["a WebSocket address", { listen: ["/ip4/0.0.0.0/tcp/4002", ws] }, true],
        ["a WebSocket address over IPv6", { listen: ["/ip6/::/tcp/4003/ws"] }, true],
        ["a loopback WebSocket address", { listen: ["/ip4/127.0.0.1/tcp/4003/ws", "/ip6/::1/tcp/4003/ws"] }, false],
        ["TLS of the operator's own, in front of it", { listen: [ws], announce: ["/dns4/host.example/tcp/443/tls/ws"] }, false],
        ["TLS of the operator's own, appended", { listen: [ws], appendAnnounce: ["/dns4/host.example/tcp/443/wss"] }, false],
        ["a public address stated for it", { listen: [ws], appendAnnounce: ["/ip4/1.2.3.4/tcp/4003/ws"] }, true]
    ])("%s", (_name, addresses, wanted) => {
        expect(autoTlsIsWanted(addresses)).toBe(wanted);
    });
});

// Skipped under RPC: this drives the PKC's own libp2p-js node, which an RPC client does not have.
describeSkipIfRpc("A Helia host with a WebSocket listener and a certificate", () => {
    const publicIp = "1.2.3.4"; // never dialed: what the operator says the machine's address is
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const dataPath = path.resolve(".tmp", `helia-host-wss-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    let router: MockHttpRouter;
    const pkcs: PKCType[] = [];

    const makeHost = async (appendAnnounce: string[]) => {
        const pkc = await mockPKCV2({
            pkcOptions: {
                kuboRpcClientsOptions: [],
                pubsubKuboRpcClientsOptions: [],
                pkcRpcClientsOptions: undefined,
                httpRoutersOptions: [router.url],
                dataPath,
                libp2pJsClientsOptions: [
                    {
                        key: "wss-host",
                        libp2pOptions: {
                            connectionGater: { denyDialMultiaddr: async () => false },
                            addresses: { listen: [`/ip4/0.0.0.0/tcp/${port}/ws`], appendAnnounce }
                        }
                    }
                ]
            }
        });
        pkcs.push(pkc);
        return pkc;
    };
    const clientOf = (pkc: PKCType) => Object.values(pkc.clients.libp2pJsClients)[0];
    const wssAddrsOf = (pkc: PKCType) =>
        clientOf(pkc)
            ._helia.libp2p.getMultiaddrs()
            .map(String)
            .filter((addr) => addr.includes(".libp2p.direct"));

    // What AutoTLS leaves in a node's datastore and keychain once it has its certificate
    const giveCertificate = async (pkc: PKCType) => {
        const { services } = clientOf(pkc)._helia.libp2p as unknown as {
            services: { keychain: { importKey(name: string, key: unknown): Promise<unknown> } };
        };
        const key = await generateKeyPair("RSA", 2048);
        await services.keychain.importKey("auto-tls-certificate-private-key", key);
        const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
        const { subtle } = x509.cryptoProvider.get();
        const pkcs8 = createPrivateKey({ key: Buffer.from(key.raw), format: "der", type: "pkcs1" }).export({
            format: "der",
            type: "pkcs8"
        });
        const privateKey = await subtle.importKey("pkcs8", new Uint8Array(pkcs8), algorithm, true, ["sign"]);
        const { kty, n, e } = await subtle.exportKey("jwk", privateKey);
        const publicKey = await subtle.importKey("jwk", { kty, n, e }, algorithm, true, ["verify"]);
        const day = 24 * 60 * 60 * 1000;
        const certificate = await x509.X509CertificateGenerator.createSelfSigned({
            name: "CN=pkc-js test",
            notBefore: new Date(Date.now() - day),
            notAfter: new Date(Date.now() + 30 * day),
            signingAlgorithm: algorithm,
            keys: { privateKey, publicKey }
        });
        const datastore = clientOf(pkc)._host!.storage.datastore;
        datastore.put(new Key("/libp2p/auto-tls/certificate"), new TextEncoder().encode(certificate.toString("pem")));
    };

    beforeAll(async () => {
        // The reader has to accept a certificate no public authority signed
        vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
        router = new MockHttpRouter({ verifySignatures: true });
        await router.start();
        // A first run, with no public address yet: no certificate is asked for
        const firstRun = await makeHost([]);
        await giveCertificate(firstRun);
        expect(wssAddrsOf(firstRun)).toEqual([]);
        await firstRun.destroy();
        pkcs.pop();
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        for (const pkc of pkcs) await pkc.destroy();
        await router?.destroy();
        fs.rmSync(dataPath, { recursive: true, force: true });
    });

    it("gets a secure address for the public IP it is given, announces it soon after, and a reader connects over it", async () => {
        const host = await makeHost([`/ip4/${publicIp}/tcp/${port}/ws`]);
        const community = (await createSubWithNoChallenge({}, host)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

        await vi.waitFor(() => expect(wssAddrsOf(host).length).toBeGreaterThan(0), { timeout: 30_000 });
        const [wssAddr] = wssAddrsOf(host);
        expect(wssAddr).toContain(`/ip4/${publicIp}/tcp/${port}/tls/sni/1-2-3-4.`);
        // Not at the next publish cycle, which may be 15 minutes away
        const announced = () =>
            router.getProvidersFor(community.ipnsPubsubTopicRoutingCid!).flatMap((provider) => provider.Addrs as string[]);
        await vi.waitFor(() => expect(announced().some((addr) => addr.includes(".libp2p.direct"))).toBe(true), { timeout: 15_000 });

        // The host on this machine, at the address it listens on, over TLS only
        const peerId = clientOf(host)._helia.libp2p.peerId.toString();
        const reader = await mockPKCV2({
            pkcOptions: {
                kuboRpcClientsOptions: [],
                pubsubKuboRpcClientsOptions: [],
                pkcRpcClientsOptions: undefined,
                httpRoutersOptions: [router.url],
                dataPath: undefined,
                libp2pJsClientsOptions: [
                    {
                        key: `wss-reader-${Date.now()}`,
                        libp2pOptions: {
                            transports: [webSockets()],
                            connectionGater: {
                                denyDialMultiaddr: async (addr) =>
                                    !addr.toString().includes("/ip4/127.0.0.1/") || !addr.toString().includes("/tls/")
                            }
                        }
                    }
                ]
            }
        });
        pkcs.push(reader);
        const { multiaddr } = await import("@multiformats/multiaddr");
        const connection = await clientOf(reader)._helia.libp2p.dial(multiaddr(`/ip4/127.0.0.1/tcp/${port}/tls/ws/p2p/${peerId}`));
        expect(connection.remoteAddr.toString()).toContain("/tls/ws");

        const loaded = (await reader.createCommunity({ address: community.address })) as RemoteCommunity;
        await loaded.update();
        await resolveWhenConditionIsTrue({ toUpdate: loaded, predicate: async () => typeof loaded.updatedAt === "number" });
        await loaded.stop();
        const post = await publishRandomPost({ communityAddress: community.address, pkc: reader });
        expect(post.cid).toBeTypeOf("string");
        await community.delete();
    });
});
