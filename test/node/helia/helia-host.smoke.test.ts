import { afterAll, beforeAll, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
    createSubWithNoChallenge,
    mockPKCV2,
    publishRandomPost,
    resolveWhenConditionIsTrue,
    waitTillPostInCommunityPages
} from "../../../dist/node/test/test-util.js";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import { getCommunityIpfsBackend } from "../../../dist/node/runtime/node/community/ipfs-backend/index.js";
import { unpinStaleCids } from "../../../dist/node/runtime/node/community/local-community/cleanup.js";
import { CID } from "multiformats/cid";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";

// A community hosted on the PKC's own libp2p-js (Helia) node, with no Kubo at all (issue #708), read and published to
// by a reader on another libp2p-js node that finds it only through the HTTP router the host announces to.
//
// Skipped under RPC: the host is a LocalCommunity on this process's libp2p-js node, and an RPC client has no node of
// its own to host on. The RPC server runs its communities on its own configuration.
describeSkipIfRpc("A community hosted on Helia, no Kubo", () => {
    let router: MockHttpRouter;
    let hostPKC: PKCType;
    let readerPKC: PKCType;
    let community: LocalCommunity;
    let dataPath: string;

    const allowLoopbackDials = { connectionGater: { denyDialMultiaddr: async () => false } };

    beforeAll(async () => {
        router = new MockHttpRouter({ verifySignatures: true });
        await router.start();
        dataPath = path.resolve(".tmp", `helia-host-smoke-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        fs.mkdirSync(dataPath, { recursive: true });
        hostPKC = await mockPKCV2({
            pkcOptions: {
                kuboRpcClientsOptions: [],
                pubsubKuboRpcClientsOptions: [],
                pkcRpcClientsOptions: undefined,
                httpRoutersOptions: [router.url],
                libp2pJsClientsOptions: [
                    {
                        key: `helia-host-${Math.random()}`,
                        libp2pOptions: { ...allowLoopbackDials, addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] } }
                    }
                ],
                dataPath
            }
        });
        readerPKC = await mockPKCV2({
            pkcOptions: {
                kuboRpcClientsOptions: [],
                pubsubKuboRpcClientsOptions: [],
                pkcRpcClientsOptions: undefined,
                httpRoutersOptions: [router.url],
                libp2pJsClientsOptions: [{ key: `helia-reader-${Math.random()}`, libp2pOptions: allowLoopbackDials }],
                dataPath: undefined
            }
        });
        community = (await createSubWithNoChallenge({}, hostPKC)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
    });

    afterAll(async () => {
        await community?.delete().catch((): void => undefined);
        await readerPKC?.destroy();
        await hostPKC?.destroy();
        await router?.destroy();
        fs.rmSync(dataPath, { recursive: true, force: true });
    });

    it("hosts on the Helia backend and publishes a record", async () => {
        expect(getCommunityIpfsBackend(community).kind).toBe("helia");
        expect(community.updateCid).toBeTypeOf("string");
        expect(community.state).toBe("started");
    });

    it("announces the record and the pubsub topic routing blocks to the router, with records the router verifies", async () => {
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () =>
                router.hasProvidersFor(community.updateCid!) && router.hasProvidersFor(community.ipnsPubsubTopicRoutingCid!)
        });
        expect(router.hasProvidersFor(community.pubsubTopicRoutingCid!)).toBe(true);
        expect(router.rejectedProviderPublishCount).toBe(0);
        expect(router.acceptedProviderPublishCount).toBeGreaterThan(0);
    });

    it("a reader on another libp2p-js node loads the community through the router", async () => {
        const remote = (await readerPKC.createCommunity({ address: community.address })) as RemoteCommunity;
        await remote.update();
        await resolveWhenConditionIsTrue({ toUpdate: remote, predicate: async () => typeof remote.updatedAt === "number" });
        expect(remote.address).toBe(community.address);
        await remote.stop();
    });

    it("a reader publishes a post through the challenge exchange, and it reaches the community's pages", async () => {
        const post = await publishRandomPost({ communityAddress: community.address, pkc: readerPKC });
        expect(post.cid).toBeTypeOf("string");
        await waitTillPostInCommunityPages({ cid: post.cid!, communityAddress: community.address }, hostPKC);
    });

    it("deletes superseded versions as it publishes, and a new reader still loads every post", async () => {
        const { owned } = Object.values(hostPKC.clients.libp2pJsClients)[0]._host!.storage;
        // As if the hour after which an unneeded block goes had passed
        const deleteOldVersions = () => owned.collect({ now: Date.now() + 2 * 60 * 60 * 1000 });
        const publishedSince = async (updateCid: string | undefined) =>
            resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.updateCid !== updateCid });

        const posts = [];
        for (let i = 0; i < 3; i++) posts.push(await publishRandomPost({ communityAddress: community.address, pkc: readerPKC }));
        for (const post of posts) await waitTillPostInCommunityPages({ cid: post.cid!, communityAddress: community.address }, hostPKC);

        const firstUpdateCid = community.updateCid!;
        const blocksAfterDeleting: number[] = [];
        for (let i = 0; i < 6; i++) {
            const before = community.updateCid;
            await community.edit({ title: `version ${i}`, description: "x".repeat(500) });
            await publishedSince(before);
            // what a cycle replaced is unpinned by pkc-js once its own grace period for readers is over
            await unpinStaleCids(community, { bypassGracePeriod: true });
            await deleteOldVersions();
            blocksAfterDeleting.push(owned.stats().blocks);
        }
        expect(await owned.has(CID.parse(firstUpdateCid))).toBe(false);
        expect(await owned.has(CID.parse(community.updateCid!))).toBe(true);
        // six more versions, no more blocks
        expect(Math.max(...blocksAfterDeleting.slice(1)) - blocksAfterDeleting[0]).toBeLessThanOrEqual(2);

        const newReader = await mockPKCV2({
            pkcOptions: {
                kuboRpcClientsOptions: [],
                pubsubKuboRpcClientsOptions: [],
                pkcRpcClientsOptions: undefined,
                httpRoutersOptions: [router.url],
                libp2pJsClientsOptions: [{ key: `new-reader-${Date.now()}`, libp2pOptions: allowLoopbackDials }],
                dataPath: undefined
            }
        });
        try {
            const loaded = (await newReader.createCommunity({ address: community.address })) as RemoteCommunity;
            await loaded.update();
            await resolveWhenConditionIsTrue({ toUpdate: loaded, predicate: async () => loaded.title === "version 5" });
            await loaded.stop();
            for (const { cid } of posts) {
                const post = await newReader.createComment({ cid: cid! });
                await post.update();
                await resolveWhenConditionIsTrue({ toUpdate: post, predicate: async () => typeof post.updatedAt === "number" });
                expect(post.content).toBeTypeOf("string");
                await post.stop();
            }
        } finally {
            await newReader.destroy();
        }
    });
});
