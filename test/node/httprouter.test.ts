import { beforeAll, afterAll } from "vitest";
import path from "path";
import PKC from "../../dist/node/index.js";
import { create as createKuboRpcClient } from "@pkcprotocol/kubo-rpc-client";
import { createSubWithNoChallenge, resolveWhenConditionIsTrue } from "../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../helpers/conditional-tests.js";
import { MockHttpRouter } from "../../dist/node/runtime/node/test/mock-http-router.js";
import { createAnchorIpnsRecord } from "../../dist/node/signer/index.js";
import { ipnsNameToIpnsOverPubsubTopic, pubsubTopicToDhtKey } from "../../dist/node/util.js";
import type { PKC as PKCType } from "../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../dist/node/runtime/node/community/local-community.js";

// Skipped under RPC: the whole suite is about the local Kubo node's own `Routing` config, which only
// the PKC that owns that node can read or write. An RPC client talks to a remote PKC and has no
// kuboRpcClientsOptions of its own, so there is no Kubo config for it to assert against.
// pkc used to put a loopback AddressesRewriterProxyServer between Kubo and every HTTP router, because
// Kubo dropped the browser-dialable transports from the provider records it PUT to a delegated
// router (ipfs/kubo#11369). Kubo 0.43.0 fixed that (ipfs/kubo#11394), the proxy is gone (#262), and
// Kubo's Routing.Routers now hold the router URLs verbatim. This file pins that down: the config
// Kubo ends up with, and the fact that the records reaching the router are usable.
describeSkipIfRpc(`Testing HTTP router settings`, async () => {
    const kuboNodeForHttpRouter = "http://localhost:15006/api/v0";
    let mockHttpRouter: MockHttpRouter;
    let httpRouterUrls: string[] = [];

    let pkc: PKCType;

    beforeAll(async () => {
        // Verifying like pkc-http-router does: the records Kubo signs must pass the same check the Helia host's
        // announcer is tested against (issue #708)
        mockHttpRouter = new MockHttpRouter({ verifySignatures: true });
        await mockHttpRouter.start();
        httpRouterUrls = [mockHttpRouter.url];
    });

    afterAll(async () => {
        try {
            await pkc.destroy();
        } catch {}
        if (mockHttpRouter) {
            await mockHttpRouter.destroy();
        }
    });

    it(`PKC({kuboRpcClientsOptions, httpRoutersOptions}) will change config of ipfs node`, async () => {
        pkc = await PKC({ kuboRpcClientsOptions: [kuboNodeForHttpRouter], httpRoutersOptions: httpRouterUrls });
        pkc.on("error", (err) => {
            console.log("Received an error on PKC instance", err);
        });
        await new Promise((resolve) => setTimeout(resolve, 5000)); // wait unti pkc is done changing config and restarting
        expect(pkc.httpRoutersOptions).to.deep.equal(httpRouterUrls);
        const kuboRpcClient = pkc.clients.kuboRpcClients[kuboNodeForHttpRouter]._client;
        const configValueType = await kuboRpcClient.config.get("Routing.Type");
        expect(configValueType).to.equal("custom");

        const configValueMethods = (await kuboRpcClient.config.get("Routing.Methods")) as Record<string, object> | undefined;
        expect(configValueMethods?.["find-peers"]).to.be.a("object");

        const configValueRouters = (await kuboRpcClient.config.get("Routing.Routers")) as
            | Record<string, { Parameters: { Endpoint: string } }>
            | undefined;
        expect(configValueRouters?.["HttpRouter1"]).to.be.a("object");
    });

    it(`Routing.Routers point directly at the http routers, with no proxy in between`, async () => {
        const kuboRpcClient = pkc.clients.kuboRpcClients[kuboNodeForHttpRouter]._client;
        const configValueRouters = (await kuboRpcClient.config.get("Routing.Routers")) as Record<
            string,
            { Parameters: { Endpoint: string } }
        >;
        for (let i = 0; i < httpRouterUrls.length; i++) {
            const endpoint = configValueRouters[`HttpRouter${i + 1}`].Parameters.Endpoint;
            expect(endpoint).to.equal(httpRouterUrls[i]);
        }
    });

    it(`Can create another pkc instance with same configs with no problem`, async () => {
        const anotherInstance = await PKC({
            kuboRpcClientsOptions: [kuboNodeForHttpRouter],
            httpRoutersOptions: httpRouterUrls,
            dataPath: pkc.dataPath
        });
        anotherInstance.on("error", (err) => {
            console.log("Received an error on PKC instance", err);
        });
        const kuboRpcClient = anotherInstance.clients.kuboRpcClients[kuboNodeForHttpRouter]._client;
        const configValueRouters = (await kuboRpcClient.config.get("Routing.Routers")) as Record<
            string,
            { Parameters: { Endpoint: string } }
        >;
        for (let i = 0; i < httpRouterUrls.length; i++) {
            const endpoint = configValueRouters[`HttpRouter${i + 1}`].Parameters.Endpoint;
            expect(endpoint).to.equal(httpRouterUrls[i]);
        }

        await anotherInstance.destroy();
    });

    it(`Kubo publishes usable provider records to the http router`, async () => {
        const community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity; // an online community

        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

        expect(community.updateCid).to.be.a("string");
        expect(community.pubsubTopicRoutingCid).to.be.a("string");
        expect(community.ipnsPubsubTopicRoutingCid).to.be.a("string");
        const provideToTestAgainst = [
            { label: "community.updateCid", cid: community.updateCid! },
            { label: "community.pubsubTopicRoutingCid", cid: community.pubsubTopicRoutingCid! },
            { label: "community.ipnsPubsubTopicRoutingCid", cid: community.ipnsPubsubTopicRoutingCid! }
        ];

        const providerStatuses = provideToTestAgainst.map(({ cid, label }) => ({
            label,
            cid,
            hasProviders: mockHttpRouter.hasProvidersFor(cid)
        }));
        expect(
            providerStatuses.every(({ hasProviders }) => hasProviders),
            providerStatuses.map(({ label, cid, hasProviders }) => `${label} (${cid}): ${hasProviders ? "provided" : "missing"}`).join(", ")
        ).to.be.true;

        for (const httpRouterUrl of httpRouterUrls) {
            // why does community.ipnsPubsubDhtKey fails here?
            for (const { cid: resourceToProvide } of provideToTestAgainst) {
                const providersUrl = `${httpRouterUrl}/routing/v1/providers/${resourceToProvide}`;
                const res = await fetch(providersUrl, { method: "GET" });
                expect(res.status).to.equal(
                    200,
                    "http router " + httpRouterUrl + " has responded with wrong status code, did it provide correctly?"
                );
                const resJson = (await res.json()) as {
                    Providers: Array<{ Schema: string; ID: string; Addrs: string[]; Protocols?: string[] }>;
                };
                expect(resJson["Providers"]).to.be.a("array");
                expect(resJson["Providers"].length).to.be.at.least(1);
                for (const provider of resJson["Providers"]) {
                    expect(provider.Schema).to.equal("peer");
                    expect(provider.ID).to.be.a("string").and.to.have.length.greaterThan(0);
                    const providerAddrs = provider.Addrs;
                    expect(providerAddrs.length).to.be.at.least(1);
                    for (const providerAddr of providerAddrs) {
                        expect(providerAddr).to.be.a.string;
                        expect(providerAddr).to.not.include("0.0.0.0");
                    }
                    if (provider.Protocols) {
                        expect(provider.Protocols).to.be.an("array");
                    }
                }
            }
        }

        const hasPutRequest = mockHttpRouter.requests
            .filter((request) => request.method === "PUT")
            .some((request) => request.url.startsWith("/routing/v1/providers"));
        expect(hasPutRequest).to.be.true;
        expect(mockHttpRouter.rejectedProviderPublishCount).to.equal(0);

        await community.delete();
    });

    // Replays an outage seen in production (PR #697). Kubo advertises a pubsub topic to the routers once,
    // when it joins it, and again 3 hours later. It would retry a failed advertise after 2 minutes, but
    // pkc-js sets IgnoreErrors on its http routers, so kubo is told the provide succeeded. Readers look up
    // the providers of the anchor's topic first, so a delegated community whose first advertise was lost
    // could not be found for 3 hours, unless pkc-js announces that topic itself.
    // Needs the node to run with --enable-namesys-pubsub (test-server.js): without it kubo never joins the
    // anchor's topic and has no advertise to lose.
    it(`A delegated community is announced for its anchor's topic at start(), after the router lost kubo's own advertise of it`, async () => {
        const anchorSigner = await pkc.createSigner();
        const community = (await createSubWithNoChallenge({ anchor: { publicKey: anchorSigner.address } }, pkc)) as LocalCommunity;
        const anchorTopicRoutingCid = pubsubTopicToDhtKey(ipnsNameToIpnsOverPubsubTopic(anchorSigner.address));
        const pollUntil = async (condition: () => boolean, timeoutMs: number) => {
            const deadline = Date.now() + timeoutMs;
            while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
            return condition();
        };

        try {
            // Publishing the anchor record subscribes kubo to the anchor's topic, and joining it is what makes
            // kubo advertise it. The router refuses that advertise
            mockHttpRouter.rejectProviderPublishes = true;
            await community.publishAnchorRecord(
                await createAnchorIpnsRecord({ anchorSigner, minterIpnsName: community.signer.address, sequence: 0 })
            );
            expect(
                await pollUntil(() => mockHttpRouter.wasProviderPublishRejectedFor(anchorTopicRoutingCid), 60_000),
                "kubo did not advertise the anchor's topic when it joined it, so this test replays nothing"
            ).to.be.true;
            mockHttpRouter.rejectProviderPublishes = false;
            expect(mockHttpRouter.hasProvidersFor(anchorTopicRoutingCid)).to.be.false;

            await community.start();
            expect(
                await pollUntil(() => mockHttpRouter.hasProvidersFor(anchorTopicRoutingCid), 30_000),
                "the router has no provider for the anchor's topic after start()"
            ).to.be.true;
        } finally {
            mockHttpRouter.rejectProviderPublishes = false;
            await community.delete();
        }
    });

    it(`pkc.destroy() does not wait out the router-setup backoff when the kubo node is unreachable`, async () => {
        // Router setup retries forever with an exponential backoff (factor 2, capped at 60s). When the
        // kubo node never answers, destroy() awaits that setup promise, so without cancelling the retry
        // schedule it blocks for whatever is left of the current backoff window. Let a few attempts
        // fail first so the pending window is several seconds wide, then assert destroy() returns
        // without waiting for it.
        const unreachableKuboUrl = "http://localhost:15111/api/v0"; // nothing listens here
        const pkcWithUnreachableKubo = await PKC({
            kuboRpcClientsOptions: [unreachableKuboUrl],
            httpRoutersOptions: httpRouterUrls,
            dataPath: path.join(process.cwd(), ".tmp", "httprouter-destroy-cancels-backoff")
        });
        pkcWithUnreachableKubo.on("error", () => {}); // setup failures are expected here

        // attempts fail at t=0/1s/3s/7s, so by t=8s the pending retry is the 8s one (fires at t=15s)
        await new Promise((resolve) => setTimeout(resolve, 8000));

        const destroyStartedAt = Date.now();
        await pkcWithUnreachableKubo.destroy();
        expect(Date.now() - destroyStartedAt).to.be.lessThan(3000);
    });

    it(`pkc.destroy() leaves the kubo node's Routing config pointing at the http router`, async () => {
        await pkc.destroy();
        // destroy() closed pkc's own client, so read the config through a new one
        const kuboRpcClient = createKuboRpcClient({ url: kuboNodeForHttpRouter });
        const configValueRouters = (await kuboRpcClient.config.get("Routing.Routers")) as Record<
            string,
            { Parameters: { Endpoint: string } }
        >;
        await kuboRpcClient.close();
        for (let i = 0; i < httpRouterUrls.length; i++)
            expect(configValueRouters[`HttpRouter${i + 1}`].Parameters.Endpoint).to.equal(httpRouterUrls[i]);
    });
});
