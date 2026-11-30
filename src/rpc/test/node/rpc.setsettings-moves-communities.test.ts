// setSettings swaps the server's pkc and destroys the old one a minute later. A started community has to keep doing
// its job on the new pkc: answer publications, feed its start subscriptions, follow renames, serve pages (#518, #537).
//
// These run a real LocalCommunity against the test server's kubo, and the server pkc keeps its REAL storage.
// mockRpcServerPKC stubs pkc._storage.getItem/setItem, which hides every failure that comes from the retired pkc's
// storage being closed: that is how a community that could no longer answer anything went unnoticed.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { temporaryDirectory } from "tempy";

import PKCWsServerModule from "../../../../dist/node/rpc/src/index.js";
import { restorePKCJs } from "../../../../dist/node/rpc/src/lib/pkc-js/index.js";
import {
    mockPKC,
    mockPKCV2,
    mockPKCNoDataPathWithOnlyKuboClient,
    mockRpcServerForTests,
    createSubWithNoChallenge,
    publishRandomPost,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import { PKCError } from "../../../../dist/node/pkc-error.js";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { RpcLocalCommunity } from "../../../../dist/node/community/rpc-local-community.js";

const { PKCWsServer: createPKCWsServer, setPKCJs } = PKCWsServerModule;
type PKCWsServerType = Awaited<ReturnType<typeof createPKCWsServer>>;

interface ServerPrivateAccess {
    _startedCommunities: Record<string, LocalCommunity | "pending">;
    _internalStartCommunity: (address: string) => Promise<LocalCommunity>;
    _trackedCommunityListeners: WeakMap<LocalCommunity, Map<string, Set<() => void>>>;
    _addressChangeListeners: WeakMap<LocalCommunity, () => void>;
}

const defaultKuboUrl = "http://localhost:15001/api/v0";
// The same daemon under another URL: the provider changes as far as pkc-js can tell, and everything still works
const otherKuboUrl = "http://127.0.0.1:15001/api/v0";

const getTestPort = (() => {
    let offset = 0;
    return () => 19480 + ++offset;
})();

const pollUntil = async (predicate: () => boolean, { timeoutMs, message }: { timeoutMs: number; message: string }) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(message);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
};

describe("setSettings moves started communities to the new pkc", () => {
    let rpcServer: PKCWsServerType | undefined;
    let dataPath: string;
    const pkcsToDestroy: PKCType[] = [];

    beforeAll(() => {
        setPKCJs(async (options: Record<string, unknown>) =>
            mockPKCV2({
                pkcOptions: { kuboRpcClientsOptions: [defaultKuboUrl], dataPath, ...(options || {}), pkcRpcClientsOptions: undefined },
                mockResolve: true,
                forceMockPubsub: true,
                remotePKC: false,
                stubStorage: false // real storage, as in production
            })
        );
    });

    afterAll(() => {
        restorePKCJs();
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        for (const pkc of pkcsToDestroy.splice(0)) await pkc.destroy().catch(() => {});
        await rpcServer?.destroy().catch((e: unknown) => console.error("rpc.setsettings-moves-communities destroy error", e));
        rpcServer = undefined;
    });

    // A server, an RPC client that owns a community with no challenge, and a remote publisher
    const setup = async ({ startedBy }: { startedBy: "client" | "auto-start" }) => {
        dataPath = temporaryDirectory();
        const port = getTestPort();
        const rpcUrl = `ws://localhost:${port}`;
        rpcServer = await createPKCWsServer({ port });
        mockRpcServerForTests(rpcServer);
        const server = rpcServer;
        const privateServer = rpcServer as unknown as ServerPrivateAccess;

        const client = await mockPKC({ pkcRpcClientsOptions: [rpcUrl], dataPath: undefined });
        pkcsToDestroy.push(client);
        const community = (await createSubWithNoChallenge({}, client)) as RpcLocalCommunity;
        if (startedBy === "client") {
            await community.start(); // keeps a startCommunity subscription open
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        } else {
            // what the boot auto-start does: nobody is subscribed to this community
            const started = await privateServer._internalStartCommunity(community.address);
            await resolveWhenConditionIsTrue({ toUpdate: started, predicate: async () => typeof started.updatedAt === "number" });
        }

        const remote = await mockPKCNoDataPathWithOnlyKuboClient();
        pkcsToDestroy.push(remote);

        const rpcClient = client.clients.pkcRpcClients[rpcUrl];
        await resolveWhenConditionIsTrue({ toUpdate: rpcClient, predicate: async () => Boolean(rpcClient.settings?.pkcOptions) });

        const startedCommunity = () => {
            const entry = privateServer._startedCommunities[community.address];
            if (!(entry instanceof LocalCommunity)) throw new Error(`community is not filed as started: ${String(entry)}`);
            return entry;
        };

        let settingsRound = 0;
        // setSettings, then what the server's 60s timer does to the pkc it replaced
        const swapPkcAndRetireOldOne = async ({ kuboRpcClientsOptions }: { kuboRpcClientsOptions?: string[] } = {}) => {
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
                    userAgent: `setsettings-round-${++settingsRound}`,
                    ...(kuboRpcClientsOptions ? { kuboRpcClientsOptions } : {})
                }
            });
            expect(server.pkc, "setSettings must have swapped the server pkc").to.not.equal(oldPKC);
            await oldPKC.destroy();
            expect(oldPKC.destroyed).to.equal(true);
            return { oldPKC, newPKC: server.pkc };
        };

        return { server, privateServer, client, community, remote, rpcUrl, startedCommunity, swapPkcAndRetireOldOne };
    };

    const expectNothingPointsAtOldPkc = ({ started, oldPKC, newPKC }: { started: LocalCommunity; oldPKC: PKCType; newPKC: PKCType }) => {
        expect(started._pkc, "community._pkc").to.equal(newPKC);
        expect(started._clientsManager._pkc, "community._clientsManager._pkc").to.equal(newPKC);
        expect(started.posts._clientsManager._pkc, "community.posts._clientsManager._pkc").to.equal(newPKC);
        expect(started.modQueue._clientsManager._pkc, "community.modQueue._clientsManager._pkc").to.equal(newPKC);
        for (const [name, pkc] of [
            ["community._pkc", started._pkc],
            ["community._clientsManager._pkc", started._clientsManager._pkc],
            ["community.posts._clientsManager._pkc", started.posts._clientsManager._pkc]
        ] as const)
            expect(pkc, name).to.not.equal(oldPKC);
    };

    for (const startedBy of ["auto-start", "client"] as const)
        it(`a community started by ${startedBy} still answers a remote publication after the old pkc is retired`, async () => {
            const { community, remote, startedCommunity, swapPkcAndRetireOldOne } = await setup({ startedBy });
            await publishRandomPost({ communityAddress: community.address, pkc: remote }); // control

            const { oldPKC, newPKC } = await swapPkcAndRetireOldOne();
            const started = startedCommunity();
            expect(started.started, "the community must still be started").to.equal(true);
            expectNothingPointsAtOldPkc({ started, oldPKC, newPKC });

            await publishRandomPost({ communityAddress: community.address, pkc: remote });
        }, 300_000);

    it("a start subscription keeps receiving the community's events after the swap", async () => {
        const { community, remote, swapPkcAndRetireOldOne } = await setup({ startedBy: "client" });
        await swapPkcAndRetireOldOne();

        const updatedAtBefore = community.updatedAt!;
        let verifications = 0;
        community.on("challengeverification", () => verifications++);
        let requests = 0;
        community.on("challengerequest", () => requests++);

        await publishRandomPost({ communityAddress: community.address, pkc: remote });
        await pollUntil(() => requests > 0 && verifications > 0, {
            timeoutMs: 30_000,
            message: `the subscribed client must receive the exchange's events (challengerequest: ${requests}, challengeverification: ${verifications})`
        });
        await pollUntil(() => community.updatedAt! > updatedAtBefore, {
            timeoutMs: 60_000,
            message: "the subscribed client must receive the community's next update"
        });
        expect(community.started).to.equal(true);
    }, 300_000);

    it("unsubscribing and stopCommunity after the swap act on the community that is running now", async () => {
        const { privateServer, community, rpcUrl, startedCommunity, swapPkcAndRetireOldOne } = await setup({ startedBy: "client" });
        const before = startedCommunity();
        await swapPkcAndRetireOldOne();
        const running = startedCommunity();

        // nothing of the server's is left on an instance that was replaced
        if (before !== running) {
            expect(privateServer._trackedCommunityListeners.get(before), "listeners left on the replaced instance").to.equal(undefined);
            expect(before.started, "the replaced instance must be stopped").to.equal(false);
        }
        const updateListeners = () => privateServer._trackedCommunityListeners.get(running)?.get("update")?.size ?? 0;
        expect(updateListeners(), "the open start subscription must listen to the running community").to.equal(1);

        // a second subscriber attaches and leaves
        const secondClient = await mockPKC({ pkcRpcClientsOptions: [rpcUrl], dataPath: undefined });
        const secondCommunity = (await secondClient.createCommunity({ address: community.address })) as RpcLocalCommunity;
        await secondCommunity.start();
        expect(updateListeners()).to.equal(2);
        await secondClient.destroy();
        await pollUntil(() => updateListeners() === 1, {
            timeoutMs: 10_000,
            message: "a subscriber that left must be detached from the running community"
        });

        await community.stop();
        expect(running.started, "stopCommunity must stop the community that is running").to.equal(false);
        expect(community.address in privateServer._startedCommunities).to.equal(false);
        expect(privateServer._trackedCommunityListeners.get(running), "listeners left after stopCommunity").to.equal(undefined);
    }, 300_000);

    it("the community that runs after the swap is the one whose renames the server follows", async () => {
        const { privateServer, startedCommunity, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
        const before = startedCommunity();
        await swapPkcAndRetireOldOne();
        const running = startedCommunity();

        const addressListener = privateServer._addressChangeListeners.get(running);
        expect(addressListener, "the server must follow address changes of the running community").to.be.a("function");
        expect(running.listeners("update")).to.include(addressListener);
        if (before !== running) {
            const oldListener = privateServer._addressChangeListeners.get(before);
            if (oldListener) expect(before.listeners("update")).to.not.include(oldListener);
        }
    }, 300_000);

    it("getCommunityPage after the swap does not fail on the retired pkc", async () => {
        const { server, community, startedCommunity, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
        await swapPkcAndRetireOldOne();
        // The community's own record is not a page, so the call is expected to fail on the content. What it must not
        // do is fail before fetching, on the destroy signal of the pkc that was retired (#537)
        const notAPageCid = startedCommunity().updateCid!;
        let error: unknown;
        try {
            await server.getCommunityPage([
                { cid: notAPageCid, communityPublicKey: community.publicKey, type: "posts", pageMaxSize: 1024 * 1024 }
            ]);
        } catch (e) {
            error = e;
        }
        expect(error, "the community record is not a page, so the fetch itself must be what fails").to.be.instanceOf(Error);
        const code = error instanceof PKCError ? error.code : undefined;
        expect(code, `getCommunityPage failed with ${String(error)}`).to.not.equal("ERR_PKC_IS_DESTROYED");
        expect(String(error)).to.not.include("ERR_PKC_IS_DESTROYED");
        expect(code, "the fetch must get as far as reading the content").to.equal("ERR_INVALID_PAGE_IPFS_SCHEMA");
    }, 300_000);

    it("a setSettings that changes the kubo provider moves the community to that provider", async () => {
        const { community, remote, startedCommunity, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
        const { newPKC } = await swapPkcAndRetireOldOne({ kuboRpcClientsOptions: [otherKuboUrl] });
        expect(Object.keys(newPKC.clients.kuboRpcClients)).to.deep.equal([otherKuboUrl]);

        const started = startedCommunity();
        expect(started._clientsManager.getDefaultKuboRpcClient()).to.equal(newPKC.clients.kuboRpcClients[otherKuboUrl]);
        expect(Object.keys(started.clients.kuboRpcClients), "the community's own client states").to.deep.equal([otherKuboUrl]);

        await publishRandomPost({ communityAddress: community.address, pkc: remote });
    }, 300_000);

    it("a community whose restart fails ends up stopped, unlisted, and its subscriber is told", async () => {
        const { privateServer, client, community, startedCommunity, rpcUrl } = await setup({ startedBy: "client" });
        const before = startedCommunity();
        const rpcClient = client.clients.pkcRpcClients[rpcUrl];
        const current = rpcClient.settings!.pkcOptions;

        vi.spyOn(LocalCommunity.prototype, "start").mockRejectedValueOnce(new Error("restart on the new pkc failed"));
        await rpcClient.setSettings({
            pkcOptions: {
                resolveAuthorNames: current.resolveAuthorNames,
                validatePages: current.validatePages,
                publishInterval: current.publishInterval,
                updateInterval: current.updateInterval,
                noData: current.noData,
                httpRoutersOptions: current.httpRoutersOptions,
                userAgent: "setsettings-failed-restart"
            }
        });

        expect(community.address in privateServer._startedCommunities, "a community that is not running must not be filed").to.equal(false);
        expect(before.started, "the instance that ran before must be stopped").to.equal(false);
        await pollUntil(() => community.started === false, {
            timeoutMs: 20_000,
            message: "the subscribed client must learn that its community is no longer started"
        });

        let stopError: unknown;
        try {
            await client.clients.pkcRpcClients[rpcUrl].stopCommunity({ publicKey: community.publicKey });
        } catch (e) {
            stopError = e;
        }
        expect((stopError as PKCError | undefined)?.code).to.equal("ERR_RPC_CLIENT_TRYING_TO_STOP_COMMUNITY_THAT_IS_NOT_RUNNING");
    }, 300_000);
});
