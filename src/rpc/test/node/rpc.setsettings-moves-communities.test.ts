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
    publishRandomReply,
    generateMockPost,
    resolveWhenConditionIsTrue,
    isHeliaHostTestMode
} from "../../../../dist/node/test/test-util.js";
import { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import { Comment } from "../../../../dist/node/publications/comment/comment.js";
import { findUpdatingComment } from "../../../../dist/node/pkc/tracked-instance-registry-util.js";
import { PKCError } from "../../../../dist/node/pkc-error.js";
import { kuboOptionsUnlessHeliaHost } from "../../../../test/helpers/community-host.js";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { RpcLocalCommunity } from "../../../../dist/node/community/rpc-local-community.js";

const { PKCWsServer: createPKCWsServer, setPKCJs } = PKCWsServerModule;
type PKCWsServerType = Awaited<ReturnType<typeof createPKCWsServer>>;

interface ServerPrivateAccess {
    _startedCommunities: Record<string, LocalCommunity | "pending">;
    _internalStartCommunity: (address: string) => Promise<LocalCommunity>;
    _trackedCommunityListeners: WeakMap<LocalCommunity, Map<string, Set<() => void>>>;
    _addressChangeListeners: WeakMap<LocalCommunity, () => void>;
    _exportCommunityInstances: Map<string, LocalCommunity>;
    _retirePKCIfNeeded: (pkc: PKCType) => Promise<void>;
    _postStoppingOrDeleting: (community: LocalCommunity) => Promise<void>;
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
                pkcOptions: {
                    ...kuboOptionsUnlessHeliaHost(defaultKuboUrl),
                    dataPath,
                    ...(options || {}),
                    pkcRpcClientsOptions: undefined
                },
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
        const swapPkcAndRetireOldOne = async ({
            kuboRpcClientsOptions,
            retire = "destroy"
        }: {
            kuboRpcClientsOptions?: string[];
            // "as-the-server-does": the server's own check, which keeps a pkc that still has a publication on it
            retire?: "destroy" | "as-the-server-does";
        } = {}) => {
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
            if (retire === "destroy") {
                await oldPKC.destroy();
                expect(oldPKC.destroyed).to.equal(true);
            } else await privateServer._retirePKCIfNeeded(oldPKC);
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

    it("an update subscription to a started community keeps receiving its updates after the swap", async () => {
        // update(), not start(): the server binds this subscription to the instance it is running
        const { community, remote, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
        await community.update();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        await swapPkcAndRetireOldOne();

        let updatesAfterPublish = 0;
        const post = await publishRandomPost({ communityAddress: community.address, pkc: remote });
        community.on("update", () => updatesAfterPublish++);
        // the post reaching the community's pages is an update only the instance that runs now can produce
        await pollUntil(() => JSON.stringify(community.raw.communityIpfs?.posts ?? "").includes(post.cid!), {
            timeoutMs: 60_000,
            message: `the update subscriber must receive the record that lists the new post (updates since the publish: ${updatesAfterPublish})`
        });
    }, 300_000);

    // The subscriptions below are not to a community this server runs. setSettings moves them by assigning _pkc on the
    // instance they already have, which is the pattern that broke started communities (#537)
    it("an update subscription to a community another node runs keeps receiving its updates after the swap", async () => {
        const { client, remote, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
        const otherNode = await mockPKC({ dataPath: temporaryDirectory(), ...kuboOptionsUnlessHeliaHost(defaultKuboUrl) });
        pkcsToDestroy.push(otherNode);
        const otherCommunity = await createSubWithNoChallenge({}, otherNode);
        await otherCommunity.start();
        await resolveWhenConditionIsTrue({ toUpdate: otherCommunity, predicate: async () => typeof otherCommunity.updatedAt === "number" });

        const subscribed = await client.createCommunity({ address: otherCommunity.address });
        await subscribed.update();
        await resolveWhenConditionIsTrue({ toUpdate: subscribed, predicate: async () => typeof subscribed.updatedAt === "number" });
        await swapPkcAndRetireOldOne();

        const post = await publishRandomPost({ communityAddress: otherCommunity.address, pkc: remote });
        await pollUntil(() => JSON.stringify(subscribed.raw.communityIpfs?.posts ?? "").includes(post.cid!), {
            timeoutMs: 90_000,
            message: `the update subscriber must receive the record that lists the new post (updatingState: ${subscribed.updatingState})`
        });
    }, 300_000);

    it("a comment update subscription keeps receiving updates after the swap", async () => {
        const { client, community, remote, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
        const post = await publishRandomPost({ communityAddress: community.address, pkc: remote });
        const subscribed = await client.createComment({ cid: post.cid! });
        await subscribed.update();
        await resolveWhenConditionIsTrue({ toUpdate: subscribed, predicate: async () => typeof subscribed.updatedAt === "number" });
        await swapPkcAndRetireOldOne();

        await publishRandomReply({ parentComment: post as Parameters<typeof publishRandomReply>[0]["parentComment"], pkc: remote });
        await pollUntil(() => (subscribed.replyCount ?? 0) >= 1, {
            timeoutMs: 90_000,
            message: `the comment subscriber must receive the update that counts the new reply (updatingState: ${subscribed.updatingState})`
        });
    }, 300_000);

    it("a comment update subscription under a community another node runs keeps receiving updates after the swap", async () => {
        const { client, remote, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
        const otherNode = await mockPKC({ dataPath: temporaryDirectory(), ...kuboOptionsUnlessHeliaHost(defaultKuboUrl) });
        pkcsToDestroy.push(otherNode);
        const otherCommunity = await createSubWithNoChallenge({}, otherNode);
        await otherCommunity.start();
        await resolveWhenConditionIsTrue({ toUpdate: otherCommunity, predicate: async () => typeof otherCommunity.updatedAt === "number" });

        const post = await publishRandomPost({ communityAddress: otherCommunity.address, pkc: remote });
        const subscribed = await client.createComment({ cid: post.cid! });
        await subscribed.update();
        await resolveWhenConditionIsTrue({ toUpdate: subscribed, predicate: async () => typeof subscribed.updatedAt === "number" });
        await swapPkcAndRetireOldOne();

        await publishRandomReply({ parentComment: post as Parameters<typeof publishRandomReply>[0]["parentComment"], pkc: remote });
        await pollUntil(() => (subscribed.replyCount ?? 0) >= 1, {
            timeoutMs: 90_000,
            message: `the comment subscriber must receive the update that counts the new reply (updatingState: ${subscribed.updatingState})`
        });
    }, 300_000);

    // "rename-midway" holds the edit after it stopped the community for the rename and before it renamed the database
    for (const kind of ["title", "rename", "rename-midway"] as const)
        it(`an editCommunity (${kind}) in progress when setSettings runs is not lost, and the community keeps running`, async () => {
            const { server, privateServer, client, community, rpcUrl, startedCommunity } = await setup({ startedBy: "client" });
            const publicKey = community.publicKey!;
            const running = () => {
                const entry = Object.values(privateServer._startedCommunities).find(
                    (candidate) => candidate instanceof LocalCommunity && candidate.publicKey === publicKey
                );
                return entry instanceof LocalCommunity ? entry : undefined;
            };

            // Hold the edit of the started instance once the server has handed it the call
            const before = startedCommunity();
            // (on the instance: a community binds its methods when it is constructed)
            const editCommunity = before.edit.bind(before);
            let heldEdits = 0;
            let releaseEdit!: () => void;
            const editReleased = new Promise<void>((resolve) => (releaseEdit = resolve));
            if (kind === "rename-midway") {
                const dbHandler = before._dbHandler;
                const changeDbFilename = dbHandler.changeDbFilename.bind(dbHandler);
                dbHandler.changeDbFilename = async (...args: Parameters<typeof changeDbFilename>) => {
                    heldEdits++;
                    await editReleased;
                    return changeDbFilename(...args);
                };
            } else
                before.edit = async (...args: Parameters<LocalCommunity["edit"]>) => {
                    heldEdits++;
                    await editReleased;
                    return editCommunity(...args);
                };

            const newTitle = `edited during setSettings ${Date.now()}`;
            const newAddress = `edited-during-setsettings-${Date.now()}.bso`;
            const clientEdit = (kind === "title" ? community.edit({ title: newTitle }) : community.edit({ address: newAddress })).then(
                (): undefined => undefined,
                (error: unknown) => error
            );
            await pollUntil(() => heldEdits === 1, { timeoutMs: 20_000, message: "the edit must reach the started community" });

            const rpcClient = client.clients.pkcRpcClients[rpcUrl];
            const current = rpcClient.settings!.pkcOptions;
            const oldPKC = server.pkc;
            const settingsCall = rpcClient.setSettings({
                pkcOptions: {
                    resolveAuthorNames: current.resolveAuthorNames,
                    validatePages: current.validatePages,
                    publishInterval: current.publishInterval,
                    updateInterval: current.updateInterval,
                    noData: current.noData,
                    httpRoutersOptions: current.httpRoutersOptions,
                    userAgent: `edit-during-setsettings-${kind}`
                }
            });
            // long enough for setSettings to go ahead with the move if it does not wait for the edit
            await new Promise((resolve) => setTimeout(resolve, 1500));
            releaseEdit();
            await settingsCall;
            const editError = await clientEdit;
            if (!oldPKC.destroyed) await oldPKC.destroy(); // what the server's 60s timer does

            expect(editError, `the edit must succeed: ${String(editError)}`).to.equal(undefined);
            const now = running();
            expect(now, "the community must still be filed as started").to.be.instanceOf(LocalCommunity);
            expect(now!.started, "and must be running").to.equal(true);
            expect(now!._pkc, "on the pkc setSettings switched to").to.equal(server.pkc);
            const duplicates = Object.values(privateServer._startedCommunities).filter(
                (candidate) => candidate instanceof LocalCommunity && candidate.publicKey === publicKey
            );
            expect(duplicates.length, "filed once").to.equal(1);
            // .state, not .started: `started` says the community runs somewhere, on whichever instance
            expect(before === now || before.state !== "started", "the instance that was replaced must not be running too").to.equal(true);
            if (kind === "title") expect(now!.title, "the edit must not be lost").to.equal(newTitle);
            else {
                expect(now!.address, "the rename must not be lost").to.equal(newAddress);
                expect(Object.keys(privateServer._startedCommunities), "filed under its new address").to.include(newAddress);
            }
        }, 300_000);

    it("a client that opened a community after it was started can still export it after the swap", async () => {
        // Its export calls reach the server after the start, so the instance the server keeps for exports is the started
        // community itself, which the swap stops and replaces
        const { privateServer, community, rpcUrl, startedCommunity, swapPkcAndRetireOldOne } = await setup({ startedBy: "client" });
        const lateClient = await mockPKC({ pkcRpcClientsOptions: [rpcUrl], dataPath: undefined });
        pkcsToDestroy.push(lateClient);
        // exports are cached per address on first use: drop what the owner's own subscription cached before the start
        privateServer._exportCommunityInstances.clear();
        const opened = (await lateClient.createCommunity({ address: community.address })) as RpcLocalCommunity;
        expect(privateServer._exportCommunityInstances.get(community.address), "the exports instance is the started community").to.equal(
            startedCommunity()
        );
        const exportDone = async (exportId: string) =>
            pollUntil(() => opened.exports.some((record) => record.exportId === exportId && record.progress === 1), {
                timeoutMs: 60_000,
                message: `export ${exportId} must complete: ${JSON.stringify(opened.exports)}`
            });
        await exportDone((await opened.export()).exportId); // control

        await swapPkcAndRetireOldOne();
        expect(privateServer._exportCommunityInstances.get(community.address), "exports must run on the community that runs now").to.equal(
            startedCommunity()
        );
        await exportDone((await opened.export()).exportId);
        expect(opened.exports.length, "the export made before the swap must still be listed").to.equal(2);
        expect(startedCommunity().exports.length, "the running community must hold both exports").to.equal(2);
    }, 300_000);

    it("an exports subscription still reports exports after a restart that failed in setSettings", async () => {
        const { server, privateServer, client, community, rpcUrl, startedCommunity } = await setup({ startedBy: "client" });
        const lateClient = await mockPKC({ pkcRpcClientsOptions: [rpcUrl], dataPath: undefined });
        pkcsToDestroy.push(lateClient);
        // as in the test above: the exports instance is the started community itself
        privateServer._exportCommunityInstances.clear();
        const opened = (await lateClient.createCommunity({ address: community.address })) as RpcLocalCommunity;
        expect(privateServer._exportCommunityInstances.get(community.address)).to.equal(startedCommunity());
        // a listener keeps the client's exports subscription open across the settings change; without one the client
        // subscribes again for each export() and would not notice
        opened.on("exportschange", () => {});
        await pollUntil(() => Object.values(server.subscriptionCleanups).flatMap((cleanups) => Object.keys(cleanups)).length >= 4, {
            timeoutMs: 10_000,
            message: "the exports subscription must be open on the server"
        });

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
                userAgent: "exports-after-failed-restart"
            }
        });
        expect(community.address in privateServer._startedCommunities, "the restart must have failed").to.equal(false);

        const { exportId } = await opened.export();
        await pollUntil(() => opened.exports.some((record) => record.exportId === exportId && record.progress === 1), {
            timeoutMs: 30_000,
            message: `the subscriber must see the export complete: ${JSON.stringify(opened.exports)}`
        });
    }, 300_000);

    it("a comment subscription the client ends while setSettings is re-binding it stays ended", async () => {
        const { server, client, community, remote, rpcUrl } = await setup({ startedBy: "auto-start" });
        const post = await publishRandomPost({ communityAddress: community.address, pkc: remote });

        // Holds the stop() of the server's comment, which is what both the re-bind and the unsubscribe wait for. Installed
        // before the comment exists: a comment binds its methods when it is constructed
        const oldPKC = server.pkc;
        const stopComment = Comment.prototype.stop;
        let holding = false;
        let heldStops = 0;
        let releaseStops!: () => void;
        const stopsReleased = new Promise<void>((resolve) => (releaseStops = resolve));
        vi.spyOn(Comment.prototype, "stop").mockImplementation(async function (this: Comment) {
            if (holding && this._pkc === oldPKC && this.cid === post.cid) {
                heldStops++;
                await stopsReleased;
            }
            return stopComment.call(this);
        });

        const subscribed = await client.createComment({ cid: post.cid! });
        await subscribed.update();
        await resolveWhenConditionIsTrue({ toUpdate: subscribed, predicate: async () => typeof subscribed.updatedAt === "number" });
        holding = true;

        const rpcClient = client.clients.pkcRpcClients[rpcUrl];
        const current = rpcClient.settings!.pkcOptions;
        const settingsCall = rpcClient.setSettings({
            pkcOptions: {
                resolveAuthorNames: current.resolveAuthorNames,
                validatePages: current.validatePages,
                publishInterval: current.publishInterval,
                updateInterval: current.updateInterval,
                noData: current.noData,
                httpRoutersOptions: current.httpRoutersOptions,
                userAgent: "unsubscribe-during-rebind"
            }
        });
        await pollUntil(() => heldStops === 1, { timeoutMs: 20_000, message: "setSettings must reach the comment's re-bind" });
        const clientStop = subscribed.stop(); // the client unsubscribes while the server is in the middle of the re-bind
        await pollUntil(() => heldStops === 2, { timeoutMs: 20_000, message: "the unsubscribe must reach the server" });
        releaseStops();
        await Promise.all([settingsCall, clientStop]);

        expect(server.pkc).to.not.equal(oldPKC);
        // give a wrongly re-bound comment the time to show up
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(
            findUpdatingComment(server.pkc, { cid: post.cid! }),
            "no comment may keep updating on the server for a subscription the client ended"
        ).to.equal(undefined);
        const leftoverCleanups = Object.values(server.subscriptionCleanups).flatMap((cleanups) => Object.keys(cleanups));
        expect(leftoverCleanups.length, `cleanups left: ${leftoverCleanups.join(", ")}`).to.be.lessThanOrEqual(2); // communities + settings
    }, 300_000);

    it("a comment subscription the client ends while setSettings is creating its new comment stays ended", async () => {
        const { server, client, community, remote, rpcUrl } = await setup({ startedBy: "auto-start" });
        const post = await publishRandomPost({ communityAddress: community.address, pkc: remote });
        const subscribed = await client.createComment({ cid: post.cid! });
        await subscribed.update();
        await resolveWhenConditionIsTrue({ toUpdate: subscribed, predicate: async () => typeof subscribed.updatedAt === "number" });

        // Holds the createComment of the pkc setSettings switches to: the re-bind has run the old cleanup by then and has
        // not registered the new one yet
        const oldPKC = server.pkc;
        const serverPkcClass = Object.getPrototypeOf(oldPKC) as { createComment: PKCType["createComment"] };
        const createComment = serverPkcClass.createComment;
        let heldCreates = 0;
        let releaseCreate!: () => void;
        const createReleased = new Promise<void>((resolve) => (releaseCreate = resolve));
        vi.spyOn(serverPkcClass, "createComment").mockImplementation(async function (this: PKCType, options) {
            const cid = (options as { cid?: string } | undefined)?.cid;
            if (this !== oldPKC && this !== client && this !== remote && cid === post.cid) {
                heldCreates++;
                await createReleased;
            }
            return createComment.call(this, options);
        });

        const rpcClient = client.clients.pkcRpcClients[rpcUrl];
        const current = rpcClient.settings!.pkcOptions;
        const settingsCall = rpcClient.setSettings({
            pkcOptions: {
                resolveAuthorNames: current.resolveAuthorNames,
                validatePages: current.validatePages,
                publishInterval: current.publishInterval,
                updateInterval: current.updateInterval,
                noData: current.noData,
                httpRoutersOptions: current.httpRoutersOptions,
                userAgent: "unsubscribe-during-bind"
            }
        });
        await pollUntil(() => heldCreates === 1, { timeoutMs: 20_000, message: "setSettings must reach the creation of the new comment" });
        await subscribed.stop(); // the unsubscribe is answered while the server is still binding
        releaseCreate();
        await settingsCall;

        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(
            findUpdatingComment(server.pkc, { cid: post.cid! }),
            "no comment may keep updating on the server for a subscription the client ended"
        ).to.equal(undefined);
        const leftoverCleanups = Object.values(server.subscriptionCleanups).flatMap((cleanups) => Object.keys(cleanups));
        expect(leftoverCleanups.length, `cleanups left: ${leftoverCleanups.join(", ")}`).to.be.lessThanOrEqual(2); // communities + settings
    }, 300_000);

    it("a community can still be exported after the swap", async () => {
        const { community, swapPkcAndRetireOldOne } = await setup({ startedBy: "client" });
        const exportDone = async (exportId: string) =>
            pollUntil(() => community.exports.some((record) => record.exportId === exportId && record.progress === 1), {
                timeoutMs: 60_000,
                message: `export ${exportId} must complete: ${JSON.stringify(community.exports)}`
            });
        await exportDone((await community.export()).exportId); // control, and it makes the server cache its instance
        await swapPkcAndRetireOldOne();
        await exportDone((await community.export()).exportId);
        expect(community.exports.length, "the exports made before the swap must still be listed").to.equal(2);
    }, 300_000);

    it("setSettings keeps the server's own data path, whatever the client sends", async () => {
        const { server, client, community, remote, rpcUrl, startedCommunity } = await setup({ startedBy: "client" });
        const rpcClient = client.clients.pkcRpcClients[rpcUrl];
        const current = rpcClient.settings!.pkcOptions;
        const serverDataPath = server.pkc.dataPath;
        expect(serverDataPath).to.be.a("string");
        const optionsWith = (extra: { dataPath: string; userAgent: string }) => ({
            pkcOptions: {
                resolveAuthorNames: current.resolveAuthorNames,
                validatePages: current.validatePages,
                publishInterval: current.publishInterval,
                updateInterval: current.updateInterval,
                noData: current.noData,
                httpRoutersOptions: current.httpRoutersOptions,
                ...kuboOptionsUnlessHeliaHost(defaultKuboUrl),
                ...extra
            }
        });

        // another option changes too, so the settings are applied: the data path is not
        const oldPKC = server.pkc;
        await rpcClient.setSettings(optionsWith({ dataPath: temporaryDirectory(), userAgent: "data-path-test" }));
        expect(server.pkc).to.not.equal(oldPKC);
        expect(server.pkc.dataPath, "the server must keep its own data path").to.equal(serverDataPath);
        await pollUntil(() => rpcClient.settings?.pkcOptions.userAgent === "data-path-test", {
            timeoutMs: 10_000,
            message: "the settings subscribers must be told"
        });
        expect(rpcClient.settings!.pkcOptions.dataPath).to.equal(serverDataPath);
        await oldPKC.destroy();
        expect(startedCommunity().started, "the community must still run, under the same data path").to.equal(true);
        await publishRandomPost({ communityAddress: community.address, pkc: remote });

        // The settings the server reports, sent back with only the data path changed: nothing to apply, so the pkc is
        // not swapped and nothing restarts
        const pkcBefore = server.pkc;
        type SetSettingsParam = Parameters<typeof rpcClient.setSettings>[0];
        const reportedWithAnotherDataPath = {
            pkcOptions: { ...rpcClient.settings!.pkcOptions, dataPath: temporaryDirectory() }
        } as unknown as SetSettingsParam;
        await rpcClient.setSettings(reportedWithAnotherDataPath);
        expect(server.pkc, "a call that differs only in dataPath must change nothing").to.equal(pkcBefore);
    }, 300_000);

    it("setSettings completes when a restart fails and telling the subscribers fails too", async () => {
        const { server, privateServer, client, community, rpcUrl } = await setup({ startedBy: "client" });
        const rpcClient = client.clients.pkcRpcClients[rpcUrl];
        const current = rpcClient.settings!.pkcOptions;
        const oldPKC = server.pkc;

        vi.spyOn(LocalCommunity.prototype, "start").mockRejectedValueOnce(new Error("restart on the new pkc failed"));
        vi.spyOn(privateServer, "_postStoppingOrDeleting").mockRejectedValueOnce(new Error("telling the subscribers failed"));
        await rpcClient.setSettings({
            pkcOptions: {
                resolveAuthorNames: current.resolveAuthorNames,
                validatePages: current.validatePages,
                publishInterval: current.publishInterval,
                updateInterval: current.updateInterval,
                noData: current.noData,
                httpRoutersOptions: current.httpRoutersOptions,
                userAgent: "failed-restart-and-failed-notify"
            }
        });

        expect(server.pkc, "setSettings must have swapped the server pkc").to.not.equal(oldPKC);
        expect(community.address in privateServer._startedCommunities).to.equal(false);
        await pollUntil(() => rpcClient.settings?.pkcOptions.userAgent === "failed-restart-and-failed-notify", {
            timeoutMs: 10_000,
            message: "the settings subscribers must still be told"
        });
    }, 300_000);

    describe("publications", () => {
        const questionChallenge = { settings: { challenges: [{ name: "question", options: { question: "1+1=?", answer: "2" } }] } };

        // Publishes over RPC, runs `betweenChallengeAndAnswer` once the challenge arrived, then answers it
        const publishAnsweringTheChallenge = async ({
            client,
            communityAddress,
            betweenChallengeAndAnswer
        }: {
            client: PKCType;
            communityAddress: string;
            betweenChallengeAndAnswer: () => Promise<unknown>;
        }) => {
            const post = await generateMockPost({ communityAddress, pkc: client });
            const errors: string[] = [];
            post.on("error", (error) => errors.push(String((error as Error)?.message || error)));
            let challengeSuccess: boolean | undefined;
            let reason: string | undefined;
            post.on("challengeverification", (verification) => {
                challengeSuccess = verification.challengeSuccess;
                reason = verification.reason;
            });
            const challengeArrived = new Promise<void>((resolve) => post.once("challenge", () => resolve()));
            await post.publish();
            await challengeArrived;
            await betweenChallengeAndAnswer();
            await post.publishChallengeAnswers({ challengeAnswers: { "0": "2" } }).catch((e: unknown) => errors.push(String(e)));
            await pollUntil(() => challengeSuccess !== undefined || post.publishingState === "failed", {
                timeoutMs: 100_000,
                message: `the publication must end, one way or the other (publishingState: ${post.publishingState}, errors: ${JSON.stringify(errors)})`
            }).catch((e: Error) => errors.push(e.message));
            return { challengeSuccess, reason, publishingState: post.publishingState, errors };
        };

        it("a publication made over RPC after the swap succeeds", async () => {
            const { client, community, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
            await swapPkcAndRetireOldOne();
            await publishRandomPost({ communityAddress: community.address, pkc: client });
        }, 300_000);

        it("a publication to another node's community that is waiting for its challenge answer survives the swap", async () => {
            const { client, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
            const otherNode = await mockPKC({ dataPath: temporaryDirectory(), ...kuboOptionsUnlessHeliaHost(defaultKuboUrl) });
            pkcsToDestroy.push(otherNode);
            const otherCommunity = await otherNode.createCommunity({});
            await otherCommunity.edit(questionChallenge);
            await otherCommunity.start();
            await resolveWhenConditionIsTrue({
                toUpdate: otherCommunity,
                predicate: async () => typeof otherCommunity.updatedAt === "number"
            });

            const outcome = await publishAnsweringTheChallenge({
                client,
                communityAddress: otherCommunity.address,
                betweenChallengeAndAnswer: () => swapPkcAndRetireOldOne({ retire: "as-the-server-does" })
            });
            expect(outcome, JSON.stringify(outcome)).to.include({ challengeSuccess: true });
        }, 300_000);

        it("a publication to this server's own community that is waiting for its challenge answer is answered, not left hanging", async () => {
            const { client, community, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
            await community.edit(questionChallenge);

            const outcome = await publishAnsweringTheChallenge({
                client,
                communityAddress: community.address,
                betweenChallengeAndAnswer: () => swapPkcAndRetireOldOne({ retire: "as-the-server-does" })
            });
            // The community instance that issued the challenge was stopped by the swap, so the exchange cannot be
            // completed. What the publisher must get is an answer, not silence
            expect(outcome.challengeSuccess, `the publication must be answered: ${JSON.stringify(outcome)}`).to.be.a("boolean");
            if (outcome.challengeSuccess === false) expect(outcome.reason, JSON.stringify(outcome)).to.be.a("string");
        }, 300_000);
    });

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

    // A Helia host has no Kubo provider to change: its node is the PKC's own, and a swap with the same options reuses it
    (isHeliaHostTestMode() ? it.skip : it)(
        "a setSettings that changes the kubo provider moves the community to that provider",
        async () => {
            const { community, remote, startedCommunity, swapPkcAndRetireOldOne } = await setup({ startedBy: "auto-start" });
            const { newPKC } = await swapPkcAndRetireOldOne({ kuboRpcClientsOptions: [otherKuboUrl] });
            expect(Object.keys(newPKC.clients.kuboRpcClients)).to.deep.equal([otherKuboUrl]);

            const started = startedCommunity();
            expect(started._clientsManager.getDefaultKuboRpcClient()).to.equal(newPKC.clients.kuboRpcClients[otherKuboUrl]);
            expect(Object.keys(started.clients.kuboRpcClients), "the community's own client states").to.deep.equal([otherKuboUrl]);

            await publishRandomPost({ communityAddress: community.address, pkc: remote });
        },
        300_000
    );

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
