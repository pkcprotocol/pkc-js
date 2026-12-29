// setSettings binds a communityUpdate subscription to a started community again, on the instance that replaces it. A
// subscription made by name only, to a community that was renamed since, must still find it: binding again by the name
// the subscription was made with missed the community and left the subscriber with nothing (#519).
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { temporaryDirectory } from "tempy";
import { v4 as uuidV4 } from "uuid";

import PKCWsServerModule from "../../../../dist/node/rpc/src/index.js";
import { restorePKCJs } from "../../../../dist/node/rpc/src/lib/pkc-js/index.js";
import {
    mockPKC,
    mockPKCV2,
    mockPKCNoDataPathWithOnlyKuboClient,
    mockRpcServerForTests,
    createMockNameResolver,
    publishRandomPost,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { RpcLocalCommunity } from "../../../../dist/node/community/rpc-local-community.js";
import { kuboOptionsUnlessHeliaHost } from "../../../../test/helpers/community-host.js";

const { PKCWsServer: createPKCWsServer, setPKCJs } = PKCWsServerModule;
type PKCWsServerType = Awaited<ReturnType<typeof createPKCWsServer>>;

interface ServerPrivateAccess {
    _startedCommunities: Record<string, LocalCommunity | "pending">;
    _onSettingsChange: Record<string, Record<string, unknown>>;
}
interface Notification {
    method: string;
    params: { subscription: number; event: string; result: unknown };
}

const pollUntil = async (predicate: () => boolean, { timeoutMs, message }: { timeoutMs: number; message: string }) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(message);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
};

describe("setSettings and a name-only update subscription to a renamed community", () => {
    let rpcServer: PKCWsServerType | undefined;
    let dataPath: string;
    const pkcsToDestroy: PKCType[] = [];
    const nameRecords = new Map<string, string | undefined>();
    const nameResolvers = () => [createMockNameResolver({ includeDefaultRecords: true, records: nameRecords })];

    beforeAll(() => {
        setPKCJs(async (options: Record<string, unknown>) =>
            mockPKCV2({
                pkcOptions: {
                    ...kuboOptionsUnlessHeliaHost(),
                    dataPath,
                    nameResolvers: nameResolvers(),
                    ...(options || {}),
                    pkcRpcClientsOptions: undefined
                },
                mockResolve: false,
                forceMockPubsub: true,
                remotePKC: false,
                stubStorage: false
            })
        );
    });
    afterAll(() => restorePKCJs());
    afterEach(async () => {
        for (const pkc of pkcsToDestroy.splice(0)) await pkc.destroy().catch(() => {});
        await rpcServer?.destroy().catch((e: unknown) => console.error("rpc.setsettings-renamed-community destroy error", e));
        rpcServer = undefined;
    });

    it("keeps receiving the community's updates after setSettings", async () => {
        dataPath = temporaryDirectory();
        const port = 19561;
        const rpcUrl = `ws://localhost:${port}`;
        rpcServer = await createPKCWsServer({ port });
        mockRpcServerForTests(rpcServer);
        const server = rpcServer;
        const privateServer = rpcServer as unknown as ServerPrivateAccess;

        const client = await mockPKC({ pkcRpcClientsOptions: [rpcUrl], dataPath: undefined });
        pkcsToDestroy.push(client);
        const community = (await client.createCommunity({})) as RpcLocalCommunity;
        const publicKey = community.signer!.address;
        const oldName = `rename-old-${uuidV4()}.bso`;
        const newName = `rename-new-${uuidV4()}.bso`;
        nameRecords.set(oldName, publicKey);
        nameRecords.set(newName, publicKey);
        await community.edit({ address: oldName, settings: { challenges: [] } });
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        expect(Object.keys(privateServer._startedCommunities)).to.include(oldName);

        const publisher = await mockPKCNoDataPathWithOnlyKuboClient({ pkcOptions: { nameResolvers: nameResolvers() }, mockResolve: false });
        pkcsToDestroy.push(publisher);

        // A subscriber that names the community by its name only, the way a client's communityUpdateSubscribe arrives
        const connectionId = "name-only-subscriber";
        const notifications: Notification[] = [];
        server.subscriptionCleanups[connectionId] = {};
        server.connections[connectionId] = {
            send: (message: string) => notifications.push(JSON.parse(message) as Notification)
        } as unknown as PKCWsServerType["connections"][string];
        privateServer._onSettingsChange[connectionId] = {};
        const { subscriptionId } = await server.communityUpdateSubscribe([{ name: oldName }], connectionId);
        const updatesListing = (cid: string) =>
            notifications.filter(
                (n) =>
                    n.params.subscription === subscriptionId && n.params.event === "update" && JSON.stringify(n.params.result).includes(cid)
            ).length;

        // rename while started
        await community.edit({ address: newName });
        await pollUntil(() => newName in privateServer._startedCommunities, {
            timeoutMs: 30_000,
            message: "the server must re-file the community"
        });

        // A publisher loads the community by its new name and refuses a record that still claims the old one, so wait
        // until a loader by the new name has a record
        const waitUntilLoadableByNewName = async () => {
            const loader = await publisher.createCommunity({ address: newName });
            loader.on("error", () => {});
            await loader.update();
            await pollUntil(() => typeof loader.updatedAt === "number", {
                timeoutMs: 90_000,
                message: "a record that claims the new name must become loadable"
            });
            await loader.stop();
        };
        await waitUntilLoadableByNewName();

        // control: after the rename and before any setSettings, the subscriber still hears the community
        const postBefore = await publishRandomPost({ communityAddress: newName, pkc: publisher });
        await pollUntil(() => updatesListing(postBefore.cid!) > 0, {
            timeoutMs: 60_000,
            message: "control failed: the name-only subscriber must receive updates after the rename"
        });

        const rpcClient = client.clients.pkcRpcClients[rpcUrl];
        await resolveWhenConditionIsTrue({ toUpdate: rpcClient, predicate: async () => Boolean(rpcClient.settings?.pkcOptions) });
        const current = rpcClient.settings!.pkcOptions;
        const oldPKC = server.pkc;
        await rpcClient.setSettings({
            pkcOptions: {
                resolveAuthorNames: current.resolveAuthorNames,
                validatePages: current.validatePages,
                publishInterval: current.publishInterval,
                updateInterval: current.updateInterval,
                noData: current.noData,
                httpRoutersOptions: current.httpRoutersOptions,
                userAgent: "rename-repro"
            }
        });
        expect(server.pkc).to.not.equal(oldPKC);
        await oldPKC.destroy();
        expect(Object.keys(privateServer._startedCommunities), "the community must still be filed under its new name").to.include(newName);

        await waitUntilLoadableByNewName();
        const postAfter = await publishRandomPost({ communityAddress: newName, pkc: publisher });
        await pollUntil(() => updatesListing(postAfter.cid!) > 0, {
            timeoutMs: 60_000,
            message: "the name-only subscriber must still receive the community's updates after setSettings"
        });
    }, 400_000);
});
