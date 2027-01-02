import PKC from "../../../dist/node/index.js";
import { describe, it } from "vitest";
import {
    createSubWithNoChallenge,
    publishRandomPost,
    mockPKC,
    mockPKCNoDataPathWithOnlyKuboClient,
    resolveWhenConditionIsTrue,
    expectCommunityListed
} from "../../../dist/node/test/test-util.js";
import { itIfRpc, itSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";

// example of node only tests

describe("await pkc()", () => {
    it("has default pkc options", async () => {
        const pkc = await PKC({ httpRoutersOptions: [] });
        expect(Object.keys(pkc.clients.ipfsGateways).sort()).to.deep.equal(
            ["https://ipfsgateway.xyz", "https://gateway.routing.lol", "https://gateway.routerofbitsocial.xyz"].sort()
        );
        expect(Object.keys(pkc.clients.pubsubKuboRpcClients)).to.deep.equal([
            "https://pubsubprovider.xyz/api/v0",
            "https://pubsub.routing.lol/api/v0"
        ]);
        expect(pkc.clients.kuboRpcClients).to.deep.equal({});
        expect(pkc.kuboRpcClientsOptions).to.be.undefined;
        expect(pkc.nameResolvers).to.be.undefined;

        expect(pkc.dataPath).to.match(/\.pkc$/);

        JSON.stringify(pkc); // Will throw an error if circular json

        await pkc.destroy();
    });
});

describe.concurrent(`pkc.communities`, async () => {
    it(`pkc.communities updates after creating a new community`, async () => {
        const pkc = await mockPKC();
        const newCommunity = await pkc.createCommunity({
            signer: await pkc.createSigner()
        });
        // A new community should be created, and its SQLite db file be listed under pkc.dataPath/communities
        expectCommunityListed({ pkc: pkc, publicKey: newCommunity.publicKey!, address: newCommunity.address, name: newCommunity.name });

        JSON.stringify(pkc); // Will throw an error if circular json
        await pkc.destroy();
    });

    itSkipIfRpc(`pkc.communities should be defined after creating PKC instance (NodeJS/IPFS-P2P)`, async () => {
        const pkc = await mockPKC(); // mockPKC will set up a nodejs pkc or RPC pkc
        expect(pkc.communities).to.be.a("array");
        expect(pkc.communities).to.have.length.of.at.least(1);
        await pkc.destroy();
    });

    itIfRpc(`pkc.communities is defined after emitting rpcstatechange with rpcState=connected (RPC client)`, async () => {
        const pkc = await mockPKC(); // mockPKC will set up a RPC pkc
        await new Promise((resolve) => pkc.once("communitieschange", resolve));
        const defaultRpcClient = pkc.clients.pkcRpcClients[Object.keys(pkc.clients.pkcRpcClients)[0]];
        expect(defaultRpcClient.state).to.equal("connected");
        expect(pkc.communities).to.be.a("array");
        expect(pkc.communities).to.have.length.of.at.least(1);
        expect(defaultRpcClient.communities).to.deep.equal(pkc.communities);
        await pkc.destroy();
        expect(defaultRpcClient.state).to.equal("stopped");
    });
});

describe(`pkc.settings.challenges`, async () => {
    it(`contains the default challenges, as built-ins`, async () => {
        const pkc = await PKC({ httpRoutersOptions: [], dataPath: undefined });
        expect(Object.keys(pkc.settings.challenges)).to.deep.equal([
            "text-math",
            "fail",
            "blacklist",
            "whitelist",
            "question",
            "publication-match"
        ]);
        expect(Object.values(pkc.settings.challenges).every((entry) => entry.source === "built-in")).to.be.true;
        await pkc.destroy();
    });
});

describe.concurrent(`pkc.destroy()`, async () => {
    itSkipIfRpc(`pkc.destroy() should stop running local sub`, async () => {
        const pkc = await mockPKC();
        const community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        expect(community.state).to.equal("started");
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        await pkc.destroy();
        expect(community.state).to.equal("stopped");
    });

    it(`pkc.destroy() should stop updating local subs`, async () => {
        const pkc = await mockPKC();
        const community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity | RpcLocalCommunity;

        await community.update();
        expect(pkc._updatingCommunities[community.address]).to.exist;
        expect(pkc._startedCommunities[community.address]).to.not.exist;

        let calledUpdate = false;
        await pkc.destroy();

        community._setUpdatingStateNoEmission = community._setUpdatingStateWithEventEmissionIfNewState = () => {
            calledUpdate = true;
        };
        await new Promise((resolve) => setTimeout(resolve, 1000));
        expect(pkc._updatingCommunities[community.address]).to.not.exist;
        expect(pkc._startedCommunities[community.address]).to.not.exist;

        expect(calledUpdate).to.be.false;
    });

    itIfRpc(`pkc.destroy() should not stop running local communities (RPC client)`, async () => {
        const pkc = await mockPKC();
        const community = (await createSubWithNoChallenge({}, pkc)) as RpcLocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        expect(community.state).to.equal("started");
        await pkc.destroy();

        const remotePKC = await mockPKCNoDataPathWithOnlyKuboClient();
        await publishRandomPost({ communityAddress: community.address, pkc: remotePKC }); // if we can publish a post, the community is running

        await remotePKC.destroy();
    });
});
