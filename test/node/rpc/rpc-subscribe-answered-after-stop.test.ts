import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { WebSocketServer, type WebSocket, type RawData } from "ws";
import { EventEmitter } from "events";
import PKC from "../../../dist/node/index.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import { calculateIpfsCid } from "../../../dist/node/ipfs-cid.js";
import { CommunityIpfsSchema } from "../../../dist/node/community/schema.js";
import { RpcRemoteCommunity } from "../../../dist/node/community/rpc-remote-community.js";
import communityFixture from "../../fixtures/signatures/community/valid_community_ipfs_new_format.json" with { type: "json" };
import { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";
import { findUpdatingCommunity } from "../../../dist/node/pkc/tracked-instance-registry-util.js";
import { pollUntil } from "../../helpers/rpc-server-harness.js";

// A community instance has no subscription id until the server answers its subscribe call, so a stop() in that window
// finds nothing to unsubscribe. The answer used to be taken anyway: the server kept the subscription, the client
// re-issued it on every reconnect, and the stopped instance, which no later stop() reaches, kept its handlers. Likewise
// a second start() while the first was in flight overwrote the first one's subscription id. A stop() even earlier, while
// update() was still creating the instance that subscribes for it, was missed the same way. The server below answers
// subscribe calls only when a test releases them, and records every subscription it hands out and every unsubscribe.

interface JsonRpcRequest {
    jsonrpc: "2.0";
    id?: number;
    method: string;
    params: unknown[];
}

const localCommunityPublicKey = "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR";
const remoteCommunityPublicKey = "12D3KooWG3XbzoVyAE6Y9vHZKF64Yuuu4TjdgQKedk14iYmTEPWu";
// Only the fields RpcLocalCommunity.initRpcInternalCommunityBeforeFirstUpdateNoMerge reads from a createCommunity response
const createdCommunityProps = {
    localCommunity: {
        address: localCommunityPublicKey,
        publicKey: localCommunityPublicKey,
        signer: { type: "ed25519", address: localCommunityPublicKey, publicKey: "dGVzdA" },
        settings: {},
        started: false
    }
};

class HoldingRpcServer {
    wss: WebSocketServer;
    port: number;
    calls: JsonRpcRequest[] = [];
    // The subscription id the server answered to each subscribe call
    subscribed: { method: string; subscriptionId: number }[] = [];
    unsubscribed: number[] = [];
    // Methods whose response waits for release()
    holdMethods = new Set<string>();
    private held: { socket: WebSocket; request: JsonRpcRequest }[] = [];
    private subscriptionCounter = 0;

    private constructor(wss: WebSocketServer, port: number) {
        this.wss = wss;
        this.port = port;
        wss.on("connection", (socket: WebSocket) => {
            socket.on("message", (raw: RawData) => this._handleMessage(socket, raw));
        });
    }

    static async create(): Promise<HoldingRpcServer> {
        const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
        await EventEmitter.once(wss, "listening");
        const address = wss.address();
        if (address === null || typeof address === "string") throw Error("Expected WebSocketServer to listen on a TCP port");
        return new HoldingRpcServer(wss, address.port);
    }

    get url() {
        return `ws://127.0.0.1:${this.port}`;
    }

    callsOf(method: string) {
        return this.calls.filter((call) => call.method === method);
    }

    heldCount(method: string) {
        return this.held.filter(({ request }) => request.method === method).length;
    }

    // Answers the oldest held call of the method with a new subscription id, and returns that id
    release(method: string): number {
        const index = this.held.findIndex(({ request }) => request.method === method);
        if (index === -1) throw Error(`No held ${method} call to release`);
        const [{ socket, request }] = this.held.splice(index, 1);
        return this._respondWithSubscription(socket, request);
    }

    reject(method: string) {
        const index = this.held.findIndex(({ request }) => request.method === method);
        if (index === -1) throw Error(`No held ${method} call to reject`);
        const [{ socket, request }] = this.held.splice(index, 1);
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "subscribe failed" } }));
    }

    private _handleMessage(socket: WebSocket, raw: RawData) {
        const request = JSON.parse(raw.toString()) as JsonRpcRequest;
        if (typeof request.id !== "number") return;
        this.calls.push(request);
        if (this.holdMethods.has(request.method)) {
            this.held.push({ socket, request });
            return;
        }
        if (request.method === "unsubscribe") {
            this.unsubscribed.push((request.params[0] as { subscriptionId: number }).subscriptionId);
            this._respond(socket, request.id, { success: true });
        } else if (request.method === "stopCommunity") this._respond(socket, request.id, { success: true });
        else if (request.method === "createCommunity") this._respond(socket, request.id, createdCommunityProps);
        else {
            const subscriptionId = this._respondWithSubscription(socket, request);
            if (request.method === "communitiesSubscribe")
                this._notify(socket, subscriptionId, "communitieschange", {
                    communities: [{ publicKey: localCommunityPublicKey, started: false }]
                });
            // RpcLocalCommunity waits for the first exports list when it is created
            else if (request.method === "exportsSubscribe") this._notify(socket, subscriptionId, "exportschange", { records: [] });
        }
    }

    subscriptionIdsOf(method: string) {
        return this.subscribed.filter((subscription) => subscription.method === method).map(({ subscriptionId }) => subscriptionId);
    }

    private _respondWithSubscription(socket: WebSocket, request: JsonRpcRequest): number {
        const subscriptionId = ++this.subscriptionCounter;
        this.subscribed.push({ method: request.method, subscriptionId });
        this._respond(socket, request.id!, { subscriptionId });
        return subscriptionId;
    }

    private _respond(socket: WebSocket, id: number, result: unknown) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }

    private _notify(socket: WebSocket, subscriptionId: number, event: string, result: unknown) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", method: "notification", params: { subscription: subscriptionId, event, result } }));
    }

    async destroy() {
        for (const client of this.wss.clients) client.terminate();
        await new Promise<void>((resolve, reject) => this.wss.close((err) => (err ? reject(err) : resolve())));
    }
}

describe("RPC subscriptions answered after the community instance was stopped", () => {
    let server: HoldingRpcServer;
    let pkc: PKCType;

    beforeEach(async () => {
        server = await HoldingRpcServer.create();
        pkc = await PKC({ pkcRpcClientsOptions: [server.url], dataPath: undefined, httpRoutersOptions: [] });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await pkc.destroy();
        await server.destroy();
    });

    const rpcClient = () => pkc.clients.pkcRpcClients[server.url];

    for (const method of ["communityUpdateSubscribe", "commentUpdateSubscribe"]) {
        const create = () =>
            method === "communityUpdateSubscribe"
                ? pkc.createCommunity({ publicKey: remoteCommunityPublicKey })
                : pkc.createComment({ cid: "QmUFu8fzuT1th3jJYgR4oRgGpw3sgRALr4nbenA4pyoCav" });

        it(`${method}: concurrent callers keep one subscription until the last listener stops`, async () => {
            const [a, b] = await Promise.all([create(), create()]);
            server.holdMethods.add(method);
            const updates = Promise.all([a.update(), b.update()]);
            await pollUntil(() => server.heldCount(method) > 0, { intervalMs: 10 });
            await a.stop();
            const id = server.release(method);
            expect(server.callsOf(method)).to.have.length(1);
            await updates;
            expect(b.state).to.equal("updating");
            expect(rpcClient().subscriptionActive(id)).to.be.true;
            await b.stop();
            expect(server.unsubscribed).to.deep.equal([id]);
            expect(rpcClient().subscriptionActive(id)).to.be.false;
            expect(pkc._updatingCommunities.size() + pkc._updatingComments.size()).to.equal(0);
        });

        it(`${method}: a detached caller stops waiting without hiding a later failure from active callers`, async () => {
            const [a, b, c] = await Promise.all([create(), create(), create()]);
            server.holdMethods.add(method);
            const active = a.update();
            const concurrent = b.update();
            await pollUntil(() => server.heldCount(method) === 1, { intervalMs: 10 });
            const joining = c.update();
            const detached = Promise.allSettled([concurrent, joining]);
            await Promise.all([b.stop(), c.stop()]);
            let finished = false;
            detached.then(() => {
                finished = true;
            });
            try {
                await pollUntil(() => finished, { timeoutMs: 1000, intervalMs: 10 });
                expect(finished).to.be.true;
                expect((await detached).map(({ status }) => status)).to.deep.equal(["fulfilled", "fulfilled"]);
            } finally {
                const results = Promise.allSettled([active, b.update()]);
                server.reject(method);
                expect((await results).map(({ status }) => status)).to.deep.equal(["rejected", "rejected"]);
            }
            expect(server.callsOf(method)).to.have.length(1);
            expect(pkc._updatingCommunities.size() + pkc._updatingComments.size()).to.equal(0);
        });

        it(`${method}: every mirror sees a subscribe failure and can retry`, async () => {
            const [a, b, c] = await Promise.all([create(), create(), create()]);
            server.holdMethods.add(method);
            const updates = [a.update(), b.update()];
            await pollUntil(() => server.heldCount(method) > 0, { intervalMs: 10 });
            // Join both during creation and during the subscribe round trip.
            updates.push(c.update());
            const results = Promise.allSettled(updates);
            expect(server.callsOf(method)).to.have.length(1);
            server.holdMethods.delete(method);
            server.reject(method);
            expect((await results).map(({ status }) => status)).to.deep.equal(["rejected", "rejected", "rejected"]);
            expect([a.state, b.state, c.state]).to.deep.equal(["stopped", "stopped", "stopped"]);
            expect(pkc._updatingCommunities.size() + pkc._updatingComments.size()).to.equal(0);
            await Promise.all([a.update(), b.update()]);
            expect(server.callsOf(method)).to.have.length(2);
            await Promise.all([a.stop(), b.stop()]);
            expect(server.unsubscribed).to.deep.equal(server.subscriptionIdsOf(method));
        });
    }

    it("a requested name and the same key alone keep their own server-side record checks", async () => {
        const [byKey, byName] = await Promise.all([
            pkc.createCommunity({ publicKey: remoteCommunityPublicKey }),
            pkc.createCommunity({ name: "named.bso", publicKey: remoteCommunityPublicKey })
        ]);
        await Promise.all([byKey.update(), byName.update()]);
        expect(server.callsOf("communityUpdateSubscribe").map(({ params }) => params[0])).to.have.deep.members([
            { publicKey: remoteCommunityPublicKey },
            { name: "named.bso", publicKey: remoteCommunityPublicKey }
        ]);
        await Promise.all([byKey.stop(), byName.stop()]);
        expect(server.unsubscribed).to.have.members(server.subscriptionIdsOf("communityUpdateSubscribe"));
    });

    it("a caller joining from synchronous replay receives the same startup rejection", async () => {
        // Remote loaders created before the key became hosted. The next createCommunity()
        // returns a local snapshot whose record is replayed while attaching the first mirror.
        const [first, second] = [new RpcRemoteCommunity(pkc), new RpcRemoteCommunity(pkc)];
        for (const caller of [first, second]) {
            caller.setAddress(localCommunityPublicKey);
            caller.initRemoteCommunityPropsNoMerge({ publicKey: localCommunityPublicKey });
        }
        const snapshot = new RpcLocalCommunity(pkc);
        snapshot.setAddress(localCommunityPublicKey);
        snapshot.initCommunityIpfsPropsNoMerge(CommunityIpfsSchema.parse(communityFixture));
        snapshot.updateCid = await calculateIpfsCid(JSON.stringify(communityFixture));
        vi.spyOn(pkc, "createCommunity").mockResolvedValueOnce(snapshot);
        server.holdMethods.add("communityUpdateSubscribe");
        let joining: Promise<void> | undefined;
        first.once("update", () => {
            joining = second.update();
        });
        const active = first.update();
        await pollUntil(() => server.heldCount("communityUpdateSubscribe") === 1, { intervalMs: 10 });
        const results = Promise.allSettled([active, joining]);
        server.reject("communityUpdateSubscribe");
        expect((await results).map(({ status }) => status)).to.deep.equal(["rejected", "rejected"]);
        expect(server.callsOf("communityUpdateSubscribe")).to.have.length(1);
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("a name-only subscribe joins the owner that learned its key while the second entry was being created", async () => {
        const name = "warm.bso";
        const [first, second] = await Promise.all([pkc.createCommunity({ name }), pkc.createCommunity({ name })]);
        const create = pkc.createCommunity.bind(pkc);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(pkc, "createCommunity").mockImplementationOnce(async (...args) => {
            const pending = await create(...args);
            await gate;
            return pending;
        });
        const joining = second.update();
        await first.update();
        const [owner] = pkc._updatingCommunities.values();
        owner.initRemoteCommunityPropsNoMerge({ name, publicKey: remoteCommunityPublicKey });
        expect(owner.publicKey).to.equal(remoteCommunityPublicKey);
        expect(owner.nameResolved).to.be.undefined;
        release();
        await joining;

        expect(server.callsOf("communityUpdateSubscribe")).to.have.length(1);
        await first.stop();
        expect(server.unsubscribed).to.be.empty;
        await second.stop();
        expect(server.unsubscribed).to.deep.equal(server.subscriptionIdsOf("communityUpdateSubscribe"));
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("concurrent requests for one name with different key hints preserve each server request", async () => {
        const name = "named.bso";
        const keys = [remoteCommunityPublicKey, (await pkc.createSigner()).address];
        const communities = await Promise.all(keys.map((publicKey) => pkc.createCommunity({ name, publicKey })));
        await Promise.all(communities.map((community) => community.update()));
        expect(communities.map((community) => community.publicKey)).to.deep.equal(keys);
        expect(server.callsOf("communityUpdateSubscribe").map(({ params }) => params[0])).to.have.deep.members(
            keys.map((publicKey) => ({ name, publicKey }))
        );
        await Promise.all(communities.map((community) => community.stop()));
        expect(server.unsubscribed).to.have.members(server.subscriptionIdsOf("communityUpdateSubscribe"));
    });

    it.each(["abort", "timeout"])("getCommunity detaches on %s while another caller's subscribe is pending", async (reason) => {
        const active = await pkc.createCommunity({ publicKey: remoteCommunityPublicKey });
        server.holdMethods.add("communityUpdateSubscribe");
        const update = active.update();
        await pollUntil(() => server.heldCount("communityUpdateSubscribe") === 1, { intervalMs: 10 });
        const [primary] = pkc._updatingCommunities.values();
        const controller = new AbortController();
        if (reason === "timeout") pkc._timeouts["community-ipns"] = 200;
        const result = pkc.getCommunity({ publicKey: remoteCommunityPublicKey, abortSignal: controller.signal }).catch((e: unknown) => e);
        await pollUntil(() => primary._numOfListenersForUpdatingInstance === 2, { intervalMs: 10 });
        if (reason === "abort") controller.abort();
        try {
            await pollUntil(() => primary._numOfListenersForUpdatingInstance === 1, { timeoutMs: 1000, intervalMs: 10 });
            expect(primary._numOfListenersForUpdatingInstance).to.equal(1);
            expect(await result).toMatchObject({ code: reason === "abort" ? "ERR_GET_COMMUNITY_ABORTED" : "ERR_GET_COMMUNITY_TIMED_OUT" });
        } finally {
            server.release("communityUpdateSubscribe");
            await update;
        }
        expect(active.state).to.equal("updating");
        expect(server.unsubscribed).to.be.empty;
        await active.stop();
    });

    it("a temporary hosted snapshot cannot replace the live subscription for the same key", async () => {
        const active = await pkc.createCommunity({ publicKey: remoteCommunityPublicKey });
        await active.update();
        const [primary] = pkc._updatingCommunities.values();
        // createCommunity() on a hosted key subscribes itself and stops after one update.
        const snapshot = new RpcLocalCommunity(pkc);
        snapshot.setAddress(remoteCommunityPublicKey);
        await snapshot._createAndSubscribeToNewUpdatingCommunity(snapshot);
        snapshot.setAddress(remoteCommunityPublicKey); // snapshot hydration refreshes registry aliases
        const next = await pkc.createCommunity({ publicKey: remoteCommunityPublicKey });
        await next.update();
        await snapshot.stop();
        expect(primary._numOfListenersForUpdatingInstance).to.equal(2);
        expect(server.callsOf("communityUpdateSubscribe")).to.have.length(2);
        await Promise.all([active.stop(), next.stop()]);
        expect(pkc._updatingCommunities.size()).to.equal(0);
    });

    it("update() then stop() before the server answers: the answered subscription is unsubscribed", async () => {
        const community = await pkc.createCommunity({ publicKey: remoteCommunityPublicKey });
        server.holdMethods.add("communityUpdateSubscribe");
        const updatePromise = community.update();
        await pollUntil(() => server.heldCount("communityUpdateSubscribe") === 1, { intervalMs: 10 });

        await community.stop();
        expect(community.state).to.equal("stopped");

        const subscriptionId = server.release("communityUpdateSubscribe");
        await updatePromise;
        // the client lets go of the subscription when the server's answer to the unsubscribe arrives, which is after the
        // server recorded the call
        await pollUntil(() => server.unsubscribed.includes(subscriptionId) && !rpcClient().subscriptionActive(subscriptionId), {
            timeoutMs: 2_000,
            intervalMs: 10
        }).catch(() => {});

        // Checked before pkc.destroy(), which unsubscribes whatever is left
        expect(server.unsubscribed, "the server must not keep a subscription nobody owns").to.include(subscriptionId);
        expect(rpcClient().subscriptionActive(subscriptionId), "nor may the client keep or re-issue it").to.be.false;
        expect(community.state).to.equal("stopped");
    });

    it("update() then stop() before the subscribe is sent: no subscription is left, and the instance mirrors nothing", async () => {
        const community = await pkc.createCommunity({ publicKey: remoteCommunityPublicKey });
        // update() awaits the creation of the instance that subscribes on its behalf before it sends the subscribe, and
        // this stop() lands in that wait, the mount/unmount pattern of React StrictMode
        const updatePromise = community.update();
        await community.stop();
        await updatePromise;

        const isLive = (subscriptionId: number) =>
            !server.unsubscribed.includes(subscriptionId) || rpcClient().subscriptionActive(subscriptionId);
        await pollUntil(() => !server.subscriptionIdsOf("communityUpdateSubscribe").some(isLive), { timeoutMs: 2_000, intervalMs: 10 });

        // Checked before pkc.destroy(), which unsubscribes whatever is left
        for (const subscriptionId of server.subscriptionIdsOf("communityUpdateSubscribe"))
            expect(isLive(subscriptionId), `communityUpdate subscription ${subscriptionId} must not stay live`).to.be.false;
        expect(findUpdatingCommunity(pkc, { publicKey: remoteCommunityPublicKey }), "no updating entry may stay tracked").to.be.undefined;
        const mirrored = (community as unknown as { _updatingRpcCommunityInstanceWithListeners?: unknown })
            ._updatingRpcCommunityInstanceWithListeners;
        expect(mirrored, "the stopped instance must not mirror an updating entry").to.be.undefined;
        expect(community.state).to.equal("stopped");
    });

    // What a stopped instance must look like once the dust settles: no subscription of its own left on the server or in
    // the client, nothing tracked for it, nothing mirrored
    const expectNothingLeftBehind = async (community: Awaited<ReturnType<PKCType["createCommunity"]>>) => {
        const isLive = (subscriptionId: number) =>
            !server.unsubscribed.includes(subscriptionId) || rpcClient().subscriptionActive(subscriptionId);
        await pollUntil(() => !server.subscriptionIdsOf("communityUpdateSubscribe").some(isLive), {
            timeoutMs: 2_000,
            intervalMs: 10
        }).catch(() => {});
        for (const subscriptionId of server.subscriptionIdsOf("communityUpdateSubscribe"))
            expect(isLive(subscriptionId), `communityUpdate subscription ${subscriptionId} must not stay live`).to.be.false;
        expect(findUpdatingCommunity(pkc, { publicKey: remoteCommunityPublicKey }), "no updating entry may stay tracked").to.be.undefined;
        const mirrored = (community as unknown as { _updatingRpcCommunityInstanceWithListeners?: unknown })
            ._updatingRpcCommunityInstanceWithListeners;
        expect(mirrored, "the stopped instance must not mirror an updating entry").to.be.undefined;
        expect(community.state).to.equal("stopped");
    };

    it('stop() from a statechange listener, as update() announces "updating": nothing is subscribed for the stopped instance', async () => {
        const community = await pkc.createCommunity({ publicKey: remoteCommunityPublicKey });
        let stopped: Promise<void> | undefined;
        community.once("statechange", (state) => {
            if (state === "updating") stopped = community.stop();
        });
        await community.update();
        await stopped;
        await expectNothingLeftBehind(community);
    });

    it("stop() between installing the mirror and sending the subscribe: nothing is subscribed for the stopped instance", async () => {
        const community = await pkc.createCommunity({ publicKey: remoteCommunityPublicKey });
        // update() installs the mirror of the entry it created and only then subscribes that entry. This stop() lands
        // in between
        const internals = community as unknown as { _initMirroringUpdatingCommunity: (updating: unknown) => Promise<void> };
        const installMirror = internals._initMirroringUpdatingCommunity.bind(community);
        let stopped: Promise<void> | undefined;
        internals._initMirroringUpdatingCommunity = async (updating) => {
            await installMirror(updating);
            stopped = community.stop();
        };
        await community.update();
        expect(stopped, "the stop() must have been injected").to.exist;
        await stopped;
        await expectNothingLeftBehind(community);
    });

    it("getCommunity aborted while its subscribe is in flight: the answered subscription is unsubscribed", async () => {
        server.holdMethods.add("communityUpdateSubscribe");
        const abortController = new AbortController();
        const getCommunityPromise = pkc.getCommunity({ publicKey: localCommunityPublicKey, abortSignal: abortController.signal });
        await pollUntil(() => server.heldCount("communityUpdateSubscribe") === 1, { intervalMs: 10 });

        abortController.abort();
        const getCommunityError = await getCommunityPromise.then(
            (): undefined => undefined,
            (error: unknown) => error
        );
        expect(getCommunityError, "getCommunity must reject once aborted").to.exist;

        const subscriptionId = server.release("communityUpdateSubscribe");
        // the client lets go of the subscription when the server's answer to the unsubscribe arrives, which is after the
        // server recorded the call
        await pollUntil(() => server.unsubscribed.includes(subscriptionId) && !rpcClient().subscriptionActive(subscriptionId), {
            timeoutMs: 2_000,
            intervalMs: 10
        }).catch(() => {});

        expect(server.unsubscribed, "the server must not keep a subscription nobody owns").to.include(subscriptionId);
        expect(rpcClient().subscriptionActive(subscriptionId), "nor may the client keep or re-issue it").to.be.false;
    });

    it("a second start() while the first is in flight throws instead of orphaning the first subscription", async () => {
        const community = (await pkc.createCommunity({})) as RpcLocalCommunity;
        server.holdMethods.add("startCommunity");
        const firstStart = community.start();
        await pollUntil(() => server.heldCount("startCommunity") === 1, { intervalMs: 10 });
        let secondStartSettled = false;
        const secondStart = community.start().then(
            (): undefined => undefined,
            (error: { code?: string }) => error
        );
        void secondStart.then(() => (secondStartSettled = true));
        // Either the second start() is refused, or its startCommunity call reaches the server before any answer
        await pollUntil(() => secondStartSettled || server.heldCount("startCommunity") === 2, { intervalMs: 10 });
        const startedSubscriptionIds: number[] = [];
        while (server.heldCount("startCommunity") > 0) startedSubscriptionIds.push(server.release("startCommunity"));

        await firstStart;
        expect((await secondStart)?.code).to.equal("ERR_COMMUNITY_ALREADY_STARTED");
        expect(server.callsOf("startCommunity")).to.have.length(1);
        expect(community.state).to.equal("started");

        await community.stop();
        for (const subscriptionId of startedSubscriptionIds)
            expect(server.unsubscribed, `start subscription ${subscriptionId} must be unsubscribed by stop()`).to.include(subscriptionId);
    });
});
