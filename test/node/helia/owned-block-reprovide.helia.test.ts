import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";
import PKC from "../../../dist/node/index.js";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import {
    fullReprovideDueInMs,
    fullReprovideRetryInMs,
    reprovideOwnedBlocks
} from "../../../dist/node/runtime/node/community/ipfs-backend/helia-backend.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";

// The 22h full reprovide of a Helia host (issue #708): it lists the blocks the node owns from an index kept as they are
// stored, instead of reading every block back, announces them a page at a time, and is first due 22h after the node's
// first start, since every block was announced when it was stored.
//
// Skipped under RPC: this drives the PKC's own libp2p-js node, which an RPC client does not have.
describeSkipIfRpc("Full reprovide of the blocks a Helia host owns", () => {
    const blockCount = 250;
    let router: MockHttpRouter;
    let dataPath: string;
    let pkc: PKCType;
    let community: LocalCommunity;
    let cids: CID[];

    const makePkc = () =>
        PKC({
            kuboRpcClientsOptions: [],
            pubsubKuboRpcClientsOptions: [],
            libp2pJsClientsOptions: [{ key: "owned-block-reprovide", libp2pOptions: { addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] } } }],
            httpRoutersOptions: [router.url],
            dataPath
        });
    const hostOf = (instance: PKCType) => Object.values(instance.clients.libp2pJsClients)[0]._host!;

    beforeAll(async () => {
        router = new MockHttpRouter({ verifySignatures: true });
        await router.start();
        dataPath = path.resolve(".tmp", `owned-block-reprovide-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        pkc = await makePkc();
        community = (await pkc.createCommunity({ title: "owned block reprovide" })) as LocalCommunity;
        cids = [];
        for (let i = 0; i < blockCount; i++) {
            const bytes = new TextEncoder().encode(`owned block ${i}`);
            const cid = CID.createV1(raw.code, await sha256.digest(bytes));
            await hostOf(pkc).blockstore.putOwned(cid, bytes);
            hostOf(pkc).storage.owned.hold({ owner: "test", cid });
            cids.push(cid);
        }
    });

    afterAll(async () => {
        await community?.delete().catch((): void => undefined);
        await pkc?.destroy();
        await router?.destroy();
        fs.rmSync(dataPath, { recursive: true, force: true });
    });

    it("announces every owned block, 100 per request, from the index", async () => {
        expect(hostOf(pkc).storage.owned.stats().blocks).toBe(blockCount);
        const result = await reprovideOwnedBlocks({ community });
        expect(result).toMatchObject({ cids: blockCount, failures: 0 });
        const keysPerRequest = router.requests
            .filter((request) => request.method === "PUT")
            .map((request) => JSON.parse(request.body).Providers[0].Payload.Keys.length);
        expect(keysPerRequest.sort((a, b) => b - a)).toEqual([100, 100, 50]);
        expect(router.rejectedProviderPublishCount).toBe(0);
        for (const cid of [cids[0], cids[124], cids[249]]) expect(router.hasProvidersFor(cid.toString())).toBe(true);
    });

    it("a block deleted from the owned tier leaves the index", async () => {
        await hostOf(pkc).blockstore.delete(cids[0]);
        expect(hostOf(pkc).storage.owned.stats().blocks).toBe(blockCount - 1);
        expect((await reprovideOwnedBlocks({ community })).cids).toBe(blockCount - 1);
    });

    it("the index survives a restart of the node", async () => {
        await pkc.destroy();
        pkc = await makePkc();
        community = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
        expect(hostOf(pkc).storage.owned.stats().blocks).toBe(blockCount - 1);
    });
});

describe("fullReprovideDueInMs", () => {
    const hour = 60 * 60 * 1000;
    const now = 1_800_000_000_000;

    it("is due 22h after the last full reprovide (or the node's first start)", () => {
        expect(fullReprovideDueInMs({ lastFullReprovideAt: now, now })).toBe(22 * hour);
        expect(fullReprovideDueInMs({ lastFullReprovideAt: now - hour, now })).toBe(21 * hour);
    });

    it("after a failure is retried soon, then less and less often, but several times within the routers' 24h", () => {
        const minutes = [1, 2, 3, 4, 5, 6, 7, 20].map((failed) => fullReprovideRetryInMs(failed) / 60_000);
        expect(minutes).toEqual([10, 20, 40, 80, 160, 320, 360, 360]);
    });

    it("is never sooner than a minute after a start, however overdue", () => {
        expect(fullReprovideDueInMs({ lastFullReprovideAt: now - 30 * hour, now })).toBe(60 * 1000);
    });
});
