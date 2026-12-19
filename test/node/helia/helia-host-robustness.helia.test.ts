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
import { resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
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

    it("re-announces every running community's topics soon after the node's addresses change", async () => {
        const pkc = await makePkc();
        const { libp2p } = clientOf(pkc)._helia;
        const communities = [await newCommunity(pkc), await newCommunity(pkc), await newCommunity(pkc)];
        const topics = communities.map((_, i) => `address change topic ${i}`);
        for (const [i, community] of communities.entries())
            await backend.storePubsubTopicRoutingBlocks({ community, pubsubTopics: [topics[i]], log: community._log });
        const stopped = communities[2];
        await backend.cancelIpnsPubsubSubscriptions({ community: stopped, ipnsNames: [] }); // as stop() does
        const addrsAnnouncedFor = (topic: string) =>
            router.getProvidersFor(pubsubTopicToDhtKey(topic)).flatMap((provider) => provider.Addrs as string[]);
        const newAddr = "/ip4/127.0.0.1/tcp/4555";
        expect(topics.map((topic) => addrsAnnouncedFor(topic).includes(newAddr))).toEqual([false, false, false]);

        vi.spyOn(libp2p, "getMultiaddrs").mockReturnValue([multiaddr(newAddr)]);
        libp2p.dispatchEvent(new CustomEvent("self:peer:update"));
        // the announcement itself takes its addresses from the node, which really listens elsewhere: count the announcements
        const before = router.acceptedProviderPublishCount;
        await vi.waitFor(() => expect(router.acceptedProviderPublishCount).toBe(before + 1), { timeout: 5_000 });
        const keys = JSON.parse(router.requests.filter((request) => request.method === "PUT").at(-1)!.body).Providers[0].Payload.Keys;
        expect(keys.sort()).toEqual(topics.slice(0, 2).map(pubsubTopicToDhtKey).sort());

        for (const community of communities) await backend.reprovideOnAddressChangeIfDue({ community }); // nothing new to say
        expect(router.acceptedProviderPublishCount).toBe(before + 1);
    });

    // A node waits for a peer before it subscribes to a topic it does not host. Nobody can be on the new topic yet: the
    // record that names it is published by the cycle that was waiting, so every cycle failed from then on
    it("listens on a pubsub topic it changes to while it runs, and announces it at once", async () => {
        const pkc = await makePkc();
        const community = await newCommunity(pkc);
        await community.edit({ settings: { challenges: [], disablePubsubChallengeExchange: true } });
        const errors: Error[] = [];
        community.on("error", (error) => errors.push(error));
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

        const listensAndAnnounces = async (topic: string) => {
            await resolveWhenConditionIsTrue({
                toUpdate: community,
                predicate: async () => community.raw.communityIpfs?.pubsubTopic === topic
            });
            // An edit that lands during a cycle is in that cycle's record, and subscribed to by the next cycle
            await vi.waitFor(() => expect(clientOf(pkc)._helia.libp2p.services.pubsub.getTopics()).to.include(topic), { timeout: 5_000 });
            expect(router.hasProvidersFor(pubsubTopicToDhtKey(topic)), `${topic} was not announced`).to.be.true;
        };
        await community.edit({ pubsubTopic: "first-topic-708", settings: { challenges: [], disablePubsubChallengeExchange: false } });
        await listensAndAnnounces("first-topic-708");
        await community.edit({ pubsubTopic: "second-topic-708" });
        await listensAndAnnounces("second-topic-708");
        expect(clientOf(pkc)._helia.libp2p.services.pubsub.getTopics()).to.not.include("first-topic-708");
        expect(errors).to.deep.equal([]);
    });

    it("looks for a community's peers again once it no longer hosts it, as after a move to another node", async () => {
        const [formerHost, newHost] = [await makePkc(), await makePkc()];
        const [former, moved] = [await newCommunity(formerHost), await newCommunity(newHost)];
        const topic = "moved community's challenge topic";
        const store = (community: LocalCommunity) =>
            backend.storePubsubTopicRoutingBlocks({ community, pubsubTopics: [topic], log: community._log });
        const connectedToNewHost = () =>
            clientOf(formerHost)
                ._helia.libp2p.getPeers()
                .some((peer) => peer.equals(clientOf(newHost)._helia.libp2p.peerId));
        const { pubsub } = clientOf(formerHost).heliaWithKuboRpcClientFunctions;
        const onMessage = () => {};

        await store(former);
        await store(moved);
        clientOf(newHost)._helia.libp2p.services.pubsub.subscribe(topic);
        await pubsub.subscribe(topic, onMessage);
        expect(connectedToNewHost()).toBe(false); // hosting it: the only peers to look for would be itself
        await pubsub.unsubscribe(topic, onMessage);

        await backend.cancelIpnsPubsubSubscriptions({ community: former, ipnsNames: [] }); // as stop() does
        await pubsub.subscribe(topic, onMessage);
        await vi.waitFor(() => expect(connectedToNewHost()).toBe(true), { timeout: 10_000 });
        await pubsub.unsubscribe(topic, onMessage);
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
        host.storage.owned.hold({ owner: "test", cid: await rawCid("failed reprovide") });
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

    describe("deleting what its communities no longer need", () => {
        const twoHours = 2 * 60 * 60 * 1000;
        const collectLater = (pkc: PKCType) => clientOf(pkc)._host!.storage.owned.collect({ now: Date.now() + twoHours });
        const add = async (community: LocalCommunity, content: string) =>
            (await backend.addContent({ community, content, pin: true, provide: "background", log: community._log })).cid;
        const isStored = (pkc: PKCType, cid: CID | string) =>
            clientOf(pkc)._host!.blockstore.owned.has(typeof cid === "string" ? CID.parse(cid) : cid);
        const read = async (pkc: PKCType, ipfsPath: string) => {
            const chunks: Uint8Array[] = [];
            for await (const chunk of clientOf(pkc).heliaWithKuboRpcClientFunctions.cat(ipfsPath)) chunks.push(chunk);
            return Buffer.concat(chunks).toString();
        };
        const rows = (entries: Record<string, string>) =>
            Object.entries(entries).map(([postCid, update]) => ({ postCid, updateFileBytes: new TextEncoder().encode(update) }));

        it("deletes unpinned content after an hour, not before, and not what another community still has pinned", async () => {
            const pkc = await makePkc();
            const [one, two] = [await newCommunity(pkc), await newCommunity(pkc)];
            const [old, current, shared] = [await add(one, "old record"), await add(one, "new record"), await add(one, "shared")];
            await add(two, "shared");
            for (const cid of [old, shared]) expect(await backend.unpin({ community: one, cid: cid.toString() })).toBe("unpinned");
            expect(await backend.unpin({ community: one, cid: old.toString() })).toBe("not-pinned");
            expect(await backend.isPinned({ community: one, cid: shared.toString(), log: one._log })).toBe(false);
            expect(await backend.isPinned({ community: two, cid: shared.toString(), log: two._log })).toBe(true);

            await clientOf(pkc)._host!.storage.owned.collect();
            expect(await isStored(pkc, old)).toBe(true);
            await collectLater(pkc);
            expect(await Promise.all([old, current, shared].map((cid) => isStored(pkc, cid)))).toEqual([false, true, true]);
        });

        it("keeps the current postUpdates buckets whole, deletes superseded ones, also across a restart and a rename", async () => {
            const [key, dataPath] = ["tree-retention", newDataPath()];
            let pkc = await makePkc({ key, dataPath });
            let community = await newCommunity(pkc);
            const posts = (await Promise.all(["a", "b"].map(rawCid))).map(String);
            community._postUpdatesBuckets = [86400];
            const bucketPath = `/${community.address}/postUpdates/86400`;
            const write = (entries: Record<string, string>) =>
                backend.writePostUpdatesBucket({ community, bucketPath: `/${community.address}/postUpdates/86400`, posts: rows(entries) });
            await write({ [posts[0]]: "a1", [posts[1]]: "b1" });
            const first = (await backend.calculatePostUpdates({ community }))!["86400"];
            await write({ [posts[0]]: "a2" });
            const second = (await backend.calculatePostUpdates({ community }))!["86400"];
            await collectLater(pkc);
            expect([await isStored(pkc, first), await isStored(pkc, second)]).toEqual([false, true]);
            expect(await read(pkc, `${second}/${posts[0]}/update`)).toBe("a2");
            expect(await read(pkc, `${second}/${posts[1]}/update`)).toBe("b1"); // shared with the deleted version

            const address = community.address;
            await destroyPkc(pkc);
            pkc = await makePkc({ key, dataPath });
            community = (await pkc.createCommunity({ address })) as LocalCommunity;
            community._postUpdatesBuckets = [86400];
            await backend.moveCommunityTree({ community, oldAddress: address, newAddress: "renamed.bso" });
            await collectLater(pkc);
            expect(await read(pkc, `${second}/${posts[1]}/update`)).toBe("b1");
            expect(bucketPath).toContain(address);
        });

        it("the publish cycle's clean up deletes in the background, and does nothing until it is due", async () => {
            const pkc = await makePkc();
            const community = await newCommunity(pkc);
            const cid = await add(community, "long gone");
            clientOf(pkc)._host!.storage.owned.release({
                owner: `community:${community.signer.address}`,
                cid,
                now: Date.now() - twoHours
            });
            const realNow = Date.now.bind(Date);
            vi.spyOn(Date, "now").mockImplementation(() => realNow() + twoHours); // the block itself was stored just now
            await backend.cleanUpRepoIfDue({ community });
            await vi.waitFor(async () => expect(await isStored(pkc, cid)).toBe(false));

            const again = await add(community, "gone too");
            await backend.unpin({ community, cid: again.toString() });
            const collect = vi.spyOn(clientOf(pkc)._host!.storage.owned, "collect");
            await backend.cleanUpRepoIfDue({ community });
            expect(collect).not.toHaveBeenCalled(); // within 10 minutes of the last one
            await backend.cleanUpRepoIfDue({ community, force: true });
            expect(collect).toHaveBeenCalledOnce();
        });

        it("a deleted community leaves nothing behind, and nothing of another community goes with it", async () => {
            const pkc = await makePkc();
            const [going, staying] = [await newCommunity(pkc), await newCommunity(pkc)];
            const post = (await rawCid("post")).toString();
            for (const community of [going, staying]) {
                await add(community, "the same content");
                await backend.writePostUpdatesBucket({
                    community,
                    bucketPath: `/${community.address}/postUpdates/86400`,
                    posts: rows({ [post]: "the same update" })
                });
            }
            const onlyStaying = clientOf(pkc)._host!.storage.owned.stats().blocks;
            await add(going, "only here");
            await going.delete();
            await collectLater(pkc);
            expect(clientOf(pkc)._host!.storage.owned.stats()).toEqual({ blocks: onlyStaying, holds: 2, unreferencedBlocks: 0 });
        });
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
