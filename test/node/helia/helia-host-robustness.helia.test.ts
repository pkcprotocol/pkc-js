import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";
import { Key } from "interface-datastore";
import { multiaddr } from "@multiformats/multiaddr";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { createIPNSRecord, marshalIPNSRecord } from "ipns";
import PKC from "../../../dist/node/index.js";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import {
    heliaCommunityIpfsBackend as backend,
    reprovideOwnedBlocks
} from "../../../dist/node/runtime/node/community/ipfs-backend/helia-backend.js";
import { ipnsNameToIpnsOverPubsubTopic, pubsubTopicToDhtKey } from "../../../dist/node/util.js";
import { providePubsubTopicRoutingCidsIfNeeded } from "../../../dist/node/runtime/node/community/local-community/pubsub.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { InputPKCOptions } from "../../../dist/node/types.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";

// What a Helia community host does when something around it fails or changes (issue #708). No network beyond loopback,
// no test server.
//
// Skipped under RPC: this drives the PKC's own libp2p-js node, which an RPC client does not have.

type Libp2pOptions = NonNullable<InputPKCOptions["libp2pJsClientsOptions"]>[number]["libp2pOptions"];

describeSkipIfRpc("A Helia community host", () => {
    const dataPaths: string[] = [];
    const pkcs = new Set<PKCType>();
    let router: MockHttpRouter;

    const newDataPath = () => {
        const dataPath = path.resolve(".tmp", `helia-host-robustness-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        dataPaths.push(dataPath);
        return dataPath;
    };
    const makePkc = async (opts: { key?: string; routerUrl?: string; dataPath?: string; libp2pOptions?: Libp2pOptions } = {}) => {
        const pkc = await PKC({
            kuboRpcClientsOptions: [],
            pubsubKuboRpcClientsOptions: [],
            libp2pJsClientsOptions: [
                {
                    key: opts.key ?? `robustness-${Math.random().toString(36).slice(2)}`,
                    libp2pOptions: opts.libp2pOptions ?? {
                        addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] },
                        connectionGater: { denyDialMultiaddr: async () => false }
                    }
                }
            ],
            httpRoutersOptions: [opts.routerUrl ?? router.url],
            dataPath: opts.dataPath ?? newDataPath()
        });
        pkcs.add(pkc);
        return pkc;
    };
    const destroyPkc = async (pkc: PKCType) => {
        pkcs.delete(pkc);
        await pkc.destroy();
    };
    const clientOf = (pkc: PKCType) => Object.values(pkc.clients.libp2pJsClients)[0];
    const newCommunity = async (pkc: PKCType) => (await pkc.createCommunity({ title: "robustness" })) as LocalCommunity;
    const rawCid = async (label: string) => CID.createV1(raw.code, await sha256.digest(new TextEncoder().encode(label)));

    beforeAll(async () => {
        router = new MockHttpRouter({ verifySignatures: true });
        await router.start();
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        for (const pkc of [...pkcs]) await destroyPkc(pkc);
    });

    afterAll(async () => {
        await router.destroy();
        for (const dataPath of dataPaths) fs.rmSync(dataPath, { recursive: true, force: true });
    });

    it("listens on nothing unless the caller gives it addresses", async () => {
        const pkc = await makePkc({ libp2pOptions: {} });
        expect(clientOf(pkc)._host).toBeDefined();
        expect(clientOf(pkc)._helia.libp2p.getMultiaddrs()).toEqual([]);
    });

    it("keeps its blocks out of the reach of another client's block cache, whatever the two keys are", async () => {
        const dataPath = newDataPath();
        const host = await makePkc({ key: "main", dataPath });
        const cid = await rawCid("owned by main");
        await clientOf(host)._host!.blockstore.putOwned(cid, new TextEncoder().encode("owned by main"));
        const other = await makePkc({ key: "main-owned", dataPath });
        expect(await clientOf(other)._host!.blockstore.cache.has(cid)).toBe(false);
    });

    it("cancels the scheduled full reprovide when the PKC is destroyed", async () => {
        const realSetTimeout = globalThis.setTimeout as (
            run: () => unknown,
            ms?: number,
            ...args: unknown[]
        ) => ReturnType<typeof setTimeout>;
        const longTimers: { run: () => unknown; timer: ReturnType<typeof setTimeout> }[] = [];
        vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => unknown, ms?: number, ...args: unknown[]) => {
            const timer = realSetTimeout(run, ms, ...args);
            // Due 22h after the node's first start, which is a moment ago
            if (ms !== undefined && Math.abs(ms - 22 * 60 * 60 * 1000) < 60_000) longTimers.push({ run, timer });
            return timer;
        }) as typeof setTimeout);
        const cleared = vi.spyOn(globalThis, "clearTimeout");
        const pkc = await makePkc();
        const community = await newCommunity(pkc);
        await backend.isPinned({ community, cid: (await rawCid("any")).toString(), log: community._log });
        expect(longTimers.length).toBe(1);

        await destroyPkc(pkc);
        expect(cleared.mock.calls.some(([timer]) => timer === longTimers[0].timer)).toBe(true);
        // Even if it had been running already: the datastore it reads is closed, and nothing may reject
        await expect(Promise.resolve(longTimers[0].run())).resolves.toBeUndefined();
    });

    it("re-announces every community's topics when the node's addresses change, not only the first one's", async () => {
        const pkc = await makePkc();
        const communities = [await newCommunity(pkc), await newCommunity(pkc)];
        const topicCids = await Promise.all(communities.map(async (_, i) => (await rawCid(`address change topic ${i}`)).toString()));
        communities.forEach((community, i) => (community.pubsubTopicRoutingCid = topicCids[i]));
        for (const community of communities) await backend.reprovideOnAddressChangeIfDue({ community });
        expect(topicCids.map((cid) => router.hasProvidersFor(cid))).toEqual([false, false]);

        vi.spyOn(clientOf(pkc)._helia.libp2p, "getMultiaddrs").mockReturnValue([multiaddr("/ip4/127.0.0.1/tcp/4555")]);
        for (const community of communities) await backend.reprovideOnAddressChangeIfDue({ community });
        expect(topicCids.map((cid) => router.hasProvidersFor(cid))).toEqual([true, true]);
    });

    it("a full reprovide that reached no router is not recorded as done", async () => {
        const gone = new MockHttpRouter();
        await gone.start();
        const routerUrl = gone.url;
        await gone.destroy();
        const pkc = await makePkc({ routerUrl });
        const community = await newCommunity(pkc);
        const host = clientOf(pkc)._host!;
        await host.blockstore.putOwned(await rawCid("failed reprovide"), new TextEncoder().encode("failed reprovide"));
        await backend.isPinned({ community, cid: (await rawCid("any")).toString(), log: community._log });
        const lastKey = new Key("/pkc/last-full-reprovide-at");
        host.storage.datastore.put(lastKey, new TextEncoder().encode("1000"));

        expect((await reprovideOwnedBlocks({ community })).failures).toBe(1);
        expect(new TextDecoder().decode(host.storage.datastore.get(lastKey))).toBe("1000");
    });

    it("adding content with a background announcement never waits for a router, however much is queued", async () => {
        const hanging = http.createServer(() => {}); // never answers
        await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
        try {
            const pkc = await makePkc({ routerUrl: `http://127.0.0.1:${(hanging.address() as AddressInfo).port}` });
            const community = await newCommunity(pkc);
            const addAll = (async () => {
                for (let i = 0; i < 150; i++)
                    await backend.addContent({
                        community,
                        content: `background ${i}`,
                        pin: true,
                        provide: "background",
                        log: community._log
                    });
                return "added" as const;
            })();
            const timedOut = new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 10_000));
            expect(await Promise.race([addAll, timedOut])).toBe("added");
            hanging.closeAllConnections();
            await addAll;
            await destroyPkc(pkc);
        } finally {
            hanging.closeAllConnections();
            await new Promise((resolve) => hanging.close(resolve));
        }
    });

    it("announces the bucket that removing a post leaves behind", async () => {
        const pkc = await makePkc();
        const community = await newCommunity(pkc);
        const postCids = await Promise.all(["kept post", "removed post"].map(async (label) => (await rawCid(label)).toString()));
        const posts = postCids.map((postCid) => ({ postCid, updateFileBytes: new TextEncoder().encode(JSON.stringify({ postCid })) }));
        community._postUpdatesBuckets = [86400];
        await backend.writePostUpdatesBucket({ community, bucketPath: `/${community.address}/postUpdates/86400`, posts });
        const before = (await backend.calculatePostUpdates({ community }))!["86400"];

        community._mfsPathsToRemove.add(`/${community.address}/postUpdates/86400/${postCids[1]}/update`);
        await backend.removeQueuedTreePaths({ community });
        const after = (await backend.calculatePostUpdates({ community }))!["86400"];
        expect(after).not.toBe(before);
        await vi.waitFor(() => expect(router.hasProvidersFor(after)).toBe(true), { timeout: 5_000 });
    });

    describe("serving a record someone else signed (an anchor)", () => {
        const recordOf = async (privateKey: Awaited<ReturnType<typeof generateKeyPair>>, target: string, sequence: bigint) =>
            marshalIPNSRecord(
                await createIPNSRecord(privateKey, `/ipfs/${target}`, sequence, 60 * 60 * 1000, { ttlNs: BigInt(60_000_000_000) })
            );
        const resolveName = async (pkc: PKCType, ipnsName: string, nocache: boolean) => {
            for await (const value of clientOf(pkc).heliaWithKuboRpcClientFunctions.name.resolve(ipnsName, { nocache })) return value;
        };

        it("serves the record it holds when nobody else has the name", async () => {
            const privateKey = await generateKeyPair("Ed25519");
            const ipnsName = privateKey.publicKey.toString();
            const pkc = await makePkc();
            const community = await newCommunity(pkc);
            const target = (await rawCid("only holder")).toString();
            await backend.putForeignIpnsRecord({ community, ipnsName, recordBytes: await recordOf(privateKey, target, 3n) });
            expect(await resolveName(pkc, ipnsName, true)).toBe(`/ipfs/${target}`);
            expect((await backend.getIpnsRecord({ community, ipnsName })).sequence).toBe(3n);
        });

        it("announces the name's topic, again when the node's addresses change, so readers find this host", async () => {
            const privateKey = await generateKeyPair("Ed25519");
            const ipnsName = privateKey.publicKey.toString();
            const topicCid = pubsubTopicToDhtKey(ipnsNameToIpnsOverPubsubTopic(ipnsName));
            const pkc = await makePkc();
            const community = (await pkc.createCommunity({ anchor: { publicKey: ipnsName } })) as LocalCommunity;
            const recordBytes = await recordOf(privateKey, (await rawCid("anchored")).toString(), 0n);
            await backend.putForeignIpnsRecord({ community, ipnsName, recordBytes });
            await providePubsubTopicRoutingCidsIfNeeded(community, true); // as start() does
            expect(router.getProvidersFor(topicCid).map((p) => p.ID)).toEqual([clientOf(pkc)._helia.libp2p.peerId.toString()]);

            await backend.reprovideOnAddressChangeIfDue({ community });
            vi.spyOn(clientOf(pkc)._helia.libp2p, "getMultiaddrs").mockReturnValue([multiaddr("/ip4/127.0.0.1/tcp/4556")]);
            const announcedBefore = router.acceptedProviderPublishCount;
            await backend.reprovideOnAddressChangeIfDue({ community });
            expect(router.acceptedProviderPublishCount).toBe(announcedBefore + 1);
            expect(JSON.parse(router.requests.filter((r) => r.method === "PUT").at(-1)!.body).Providers[0].Payload.Keys).toContain(
                topicCid
            );
        });

        it("finds the newer record another host serves, instead of answering with its own old copy", async () => {
            const privateKey = await generateKeyPair("Ed25519");
            const ipnsName = privateKey.publicKey.toString();
            const [oldTarget, newTarget] = (await Promise.all([rawCid("old binding"), rawCid("new binding")])).map(String);
            const [staleHost, currentHost] = [await makePkc(), await makePkc()];
            const staleCommunity = await newCommunity(staleHost);
            const currentCommunity = (await currentHost.createCommunity({ anchor: { publicKey: ipnsName } })) as LocalCommunity;
            await backend.putForeignIpnsRecord({
                community: staleCommunity,
                ipnsName,
                recordBytes: await recordOf(privateKey, oldTarget, 0n)
            });
            await backend.putForeignIpnsRecord({
                community: currentCommunity,
                ipnsName,
                recordBytes: await recordOf(privateKey, newTarget, 20n)
            });
            await providePubsubTopicRoutingCidsIfNeeded(currentCommunity, true); // as start() does
            expect(await resolveName(staleHost, ipnsName, true)).toBe(`/ipfs/${newTarget}`);
            expect((await backend.getIpnsRecord({ community: staleCommunity, ipnsName })).sequence).toBe(20n);
            // and the newer host is not talked back by the older one
            expect(await resolveName(currentHost, ipnsName, true)).toBe(`/ipfs/${newTarget}`);
        });
    });
});
