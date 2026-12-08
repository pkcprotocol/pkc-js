import { mockPKC, createSubWithNoChallenge } from "../../../dist/node/test/test-util.js";
import { describe, beforeAll, afterAll, it, expect } from "vitest";
import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";

// A community instance serialized before the rename kept its record under raw.subplebbitIpfs. createCommunity refuses
// that key by name (issue #669), on every path a serialized instance can take: here the JSON of a community that is
// local, which createCommunity hands to the local loader (or, over RPC, to the RPC local branch) instead of the remote
// one. Runs under RPC too: there the JSON goes through the RPC client's own createCommunity.
describe("createCommunity refuses raw.subplebbitIpfs in the JSON of a local community", () => {
    let pkc: PKC;
    let community: LocalCommunity | RpcLocalCommunity;

    beforeAll(async () => {
        pkc = await mockPKC();
        community = await createSubWithNoChallenge({}, pkc);
    });

    afterAll(async () => {
        await community?.delete();
        await pkc?.destroy();
    });

    it("throws ERR_CREATE_COMMUNITY_OPTIONS_USE_REMOVED_RAW_SUBPLEBBIT_IPFS and names the key to use", async () => {
        const json = JSON.parse(JSON.stringify(community));
        json.raw = { ...json.raw, subplebbitIpfs: {} };
        await expect(pkc.createCommunity(json)).rejects.toMatchObject({
            code: "ERR_CREATE_COMMUNITY_OPTIONS_USE_REMOVED_RAW_SUBPLEBBIT_IPFS",
            details: { useInstead: "raw.communityIpfs" }
        });
    });

    it("still rehydrates the same JSON without that key", async () => {
        const json = JSON.parse(JSON.stringify(community));
        const recreated = await pkc.createCommunity(json);
        expect(recreated.address).to.equal(community.address);
    });
});
