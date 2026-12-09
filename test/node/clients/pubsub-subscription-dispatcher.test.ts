import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { getGlobalDispatcher, setGlobalDispatcher, Agent, Dispatcher1Wrapper, type Dispatcher } from "undici";
// importing the package installs the dispatchers (src/runtime/node/polyfill.ts)
import "../../../dist/node/index.js";
import { httpDispatchers as dispatchers, registerKuboRpcOrigin } from "../../../dist/node/runtime/node/polyfill.js";
import { createKuboRpcClient } from "../../../dist/node/runtime/node/util.js";

// Issue #607. A kubo pubsub subscription is a request whose response never ends, so it keeps one connection busy for
// as long as the topic is subscribed. With every request to kubo in one undici pool, a node with N subscribed
// communities had N busy clients in it, and the pool walks them all to find a free one: each request to kubo cost
// time in proportion to the number of started communities. Each subscription now has a connection of its own, outside
// any pool.
//
// Every test has a server of its own, and so an origin of its own: what one registers or leaves open is not there
// for the next.
describe("pubsub subscriptions do not share the HTTP connection pool of other requests", () => {
    const cleanups: (() => Promise<void> | void)[] = [];
    afterEach(async () => {
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    // What kubo does for pubsub/sub: headers now, messages for as long as the topic is subscribed
    const startKubo = async () => {
        const server = http.createServer((request, response) => {
            response.writeHead(200, { "Content-Type": "application/json" });
            if (request.url?.startsWith("/api/v0/pubsub/sub?")) response.flushHeaders();
            else response.end("{}");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        cleanups.push(async () => {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        });
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const connections = () => new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)));
        return { origin, connections };
    };
    const subscribe = async (origin: string, topic: string) => {
        const controller = new AbortController();
        cleanups.push(() => controller.abort());
        const response = await fetch(`${origin}/api/v0/pubsub/sub?arg=${topic}`, { method: "POST", signal: controller.signal });
        expect(response.status).to.equal(200);
        // undici cancels the body of a Response that was garbage collected unread, and that ends the subscription and
        // takes its client out of the count whenever a collection runs (#680). The cleanup keeps it reachable until then
        cleanups.push(() => void response);
        return controller;
    };
    // the pool of ordinary requests to an origin, undefined while there is none
    const ordinaryPool = (origin: string) => dispatchers.ordinary.stats[origin];
    const fakeLog = () => {
        const errors: unknown[][] = [];
        const log = Object.assign(() => {}, { trace: () => {}, error: (...args: unknown[]) => errors.push(args) });
        return { errors, log: log as unknown as Parameters<typeof createKuboRpcClient>[1] };
    };
    const restoreGlobalDispatcherAfterTest = () => {
        const dispatcherOfPkcJs = getGlobalDispatcher();
        cleanups.push(() => setGlobalDispatcher(dispatcherOfPkcJs));
    };

    it("open subscriptions hold no connection of the pool that other requests to the same kubo use", async () => {
        const { origin } = await startKubo();
        registerKuboRpcOrigin(origin);
        const open = dispatchers.openPubsubSubscriptions();
        for (let i = 0; i < 20; i++) await subscribe(origin, `topic-${i}`);
        for (let i = 0; i < 5; i++) {
            const response = await fetch(`${origin}/api/v0/pubsub/ls`, { method: "POST" });
            expect(await response.json()).to.deep.equal({});
        }

        const pool = ordinaryPool(origin);
        expect(pool, "the ordinary requests went through some other dispatcher").to.not.equal(undefined);
        expect(pool.running, "requests still running in the pool of ordinary requests").to.equal(0);
        // at most one connection per ordinary request made, none per subscription
        expect(pool.connected, "connections in the pool of ordinary requests").to.be.at.most(5);
        expect(dispatchers.openPubsubSubscriptions()).to.equal(open + 20);
    });

    it("a request with the path of a subscription, to an origin that is no kubo node of this process, is an ordinary request", async () => {
        // pkc-js is a library: the application it runs in makes requests of its own through the same global dispatcher
        const { origin } = await startKubo();
        const open = dispatchers.openPubsubSubscriptions();
        const controller = await subscribe(origin, "somebody-elses");
        expect(dispatchers.openPubsubSubscriptions(), "it was given a client of its own").to.equal(open);
        expect(ordinaryPool(origin).running).to.equal(1);
        controller.abort();
        await expect.poll(() => ordinaryPool(origin)?.running ?? 0).to.equal(0);
    });

    it("a path that only looks like a subscription is an ordinary request", async () => {
        const { origin } = await startKubo();
        registerKuboRpcOrigin(origin);
        // a request that ends at once has given its client back before anyone can count it
        const newClient = vi.spyOn(dispatchers, "newPubsubSubscriptionClient");
        cleanups.push(() => newClient.mockRestore());
        for (const pathname of [
            "/api/v0/pubsub/subscribers",
            "/api/v0/name/pubsub/subs",
            "/ipfs/pubsub/sub-folder",
            // the query is not the path
            "/api/v0/files/stat?arg=/pubsub/sub",
            "/api/v0/cat?next=/api/v0/pubsub/sub?arg=topic"
        ]) {
            const response = await fetch(`${origin}${pathname}`, { method: "POST" });
            await response.text();
            expect(response.status).to.equal(200);
            expect(newClient, `${pathname} was taken for a subscription`).not.toHaveBeenCalled();
        }
        expect(ordinaryPool(origin).running).to.equal(0);
    });

    it("a subscription that fails to connect leaves nothing behind", async () => {
        // a port nothing listens on: one that was just given to a server which has closed since
        const closed = http.createServer();
        await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
        const closedOrigin = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
        await new Promise((resolve) => closed.close(resolve));
        registerKuboRpcOrigin(closedOrigin);

        const newClient = vi.spyOn(dispatchers, "newPubsubSubscriptionClient");
        cleanups.push(() => newClient.mockRestore());
        const open = dispatchers.openPubsubSubscriptions();
        await expect(fetch(`${closedOrigin}/api/v0/pubsub/sub?arg=topic`, { method: "POST" })).rejects.toThrow();
        // the request did get a client of its own, and that client is gone again
        expect(newClient).toHaveBeenCalledTimes(1);
        await expect.poll(() => dispatchers.openPubsubSubscriptions()).to.equal(open);
    });

    it("the connection of a subscription is closed when the subscription ends", async () => {
        const { origin, connections } = await startKubo();
        registerKuboRpcOrigin(origin);
        const open = dispatchers.openPubsubSubscriptions();
        const controllers = [];
        for (let i = 0; i < 20; i++) controllers.push(await subscribe(origin, `topic-${i}`));
        expect(await connections()).to.equal(20);
        // what an unsubscribe does: kubo-rpc-client aborts the request
        for (const controller of controllers) controller.abort();
        await expect.poll(() => dispatchers.openPubsubSubscriptions()).to.equal(open);
        await expect.poll(connections).to.equal(0);
    });

    it("a kubo client made by pkc-js has its subscriptions on a client of their own", async () => {
        // only createKuboRpcClient tells the dispatcher about this kubo node
        const { origin } = await startKubo();
        const { errors, log } = fakeLog();
        const controller = new AbortController();
        cleanups.push(() => controller.abort());
        const client = await createKuboRpcClient({ url: `${origin}/api/v0` }, log);
        const open = dispatchers.openPubsubSubscriptions();
        await client.pubsub.subscribe("topic", () => {}, { signal: controller.signal });
        expect(dispatchers.openPubsubSubscriptions()).to.equal(open + 1);
        expect(ordinaryPool(origin), "the subscription is in the pool of ordinary requests").to.equal(undefined);
        expect(errors).to.have.length(0);
        controller.abort();
        await expect.poll(() => dispatchers.openPubsubSubscriptions()).to.equal(open);
    });

    // undici has one global dispatcher per process. Whatever replaces the one pkc-js installed takes the routing away
    // without a sign, and the cost that grows with the square of the started communities is back.
    describe("a global dispatcher that is not the one pkc-js installed", () => {
        const subscribeThroughPkcJs = async (topics: string[]) => {
            const { origin } = await startKubo();
            const { errors, log } = fakeLog();
            const client = await createKuboRpcClient({ url: `${origin}/api/v0` }, log);
            const open = dispatchers.openPubsubSubscriptions();
            for (const topic of topics) {
                const controller = new AbortController();
                cleanups.push(() => controller.abort());
                await client.pubsub.subscribe(topic, () => {}, { signal: controller.signal });
            }
            return { errors, ownClients: dispatchers.openPubsubSubscriptions() - open };
        };

        it("is reported, once, when it replaced the dispatcher of pkc-js", async () => {
            restoreGlobalDispatcherAfterTest();
            const somebodyElses = new Agent();
            cleanups.push(() => somebodyElses.close());
            setGlobalDispatcher(somebodyElses);

            const { errors, ownClients } = await subscribeThroughPkcJs(["topic-a", "topic-b"]);
            expect(ownClients).to.equal(0);
            expect(errors).to.have.length(1);
            expect(String(errors[0][0])).to.include("setGlobalDispatcher");
        });

        it("is reported when an older undici replaced only the dispatcher that Node's fetch reads", async () => {
            // undici before 7.28 knows one global dispatcher, under this symbol, and Node's own fetch reads it there
            const legacySymbol = Symbol.for("undici.globalDispatcher.1");
            const legacyGlobal = globalThis as unknown as Record<symbol, Dispatcher | undefined>;
            const installedByPkcJs = legacyGlobal[legacySymbol];
            cleanups.push(() => void (legacyGlobal[legacySymbol] = installedByPkcJs));
            const somebodyElses = new Agent();
            cleanups.push(() => somebodyElses.close());
            legacyGlobal[legacySymbol] = new Dispatcher1Wrapper(somebodyElses);

            const { errors, ownClients } = await subscribeThroughPkcJs(["topic-a"]);
            expect(ownClients).to.equal(0);
            expect(errors, "the dispatcher of pkc-js is still what undici 8 calls the global one").to.have.length(1);
        });

        it("is not reported when it wraps the dispatcher of pkc-js, which still routes the subscriptions", async () => {
            restoreGlobalDispatcherAfterTest();
            // what an application does to add an interceptor of its own
            setGlobalDispatcher(getGlobalDispatcher().compose((dispatch) => (options, handler) => dispatch(options, handler)));

            const { errors, ownClients } = await subscribeThroughPkcJs(["topic-a"]);
            expect(ownClients).to.equal(1);
            expect(errors).to.have.length(0);
        });
    });
});
