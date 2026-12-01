import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { getGlobalDispatcher, setGlobalDispatcher, Agent, type Client } from "undici";
// importing the package installs the dispatchers (src/runtime/node/polyfill.ts)
import "../../../dist/node/index.js";
import * as polyfill from "../../../dist/node/runtime/node/polyfill.js";
import { createKuboRpcClient } from "../../../dist/node/runtime/node/util.js";

// Issue #607. A kubo pubsub subscription is a request whose response never ends, so it keeps one connection busy for
// as long as the topic is subscribed. With every request to kubo in one undici pool, a node with N subscribed
// communities had N busy clients in it, and the pool walks them all to find a free one: each request to kubo cost
// time in proportion to the number of started communities. Each subscription now has a connection of its own, outside
// any pool.
describe("pubsub subscriptions do not share the HTTP connection pool of other requests", () => {
    const SUBSCRIPTIONS = 20;
    let server: http.Server;
    let origin: string;
    const openSubscriptions: AbortController[] = [];

    beforeAll(async () => {
        server = http.createServer((request, response) => {
            if (request.url?.startsWith("/api/v0/pubsub/sub?")) {
                // what kubo does: headers now, messages for as long as the topic is subscribed
                response.writeHead(200, { "Content-Type": "application/json" });
                response.flushHeaders();
                return;
            }
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end("{}");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        for (const controller of openSubscriptions) controller.abort();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    // undefined on a build that sends everything through the one global agent
    const {
        httpDispatchers: dispatchers,
        registerKuboRpcOrigin,
        reportIfPubsubSubscriptionRoutingWasReplaced
    } = polyfill as unknown as {
        httpDispatchers?: {
            ordinary: Agent;
            openPubsubSubscriptions: () => number;
            newPubsubSubscriptionClient: (origin: string | URL) => Client;
        };
        // what createKuboRpcClient calls for every kubo node this process talks to
        registerKuboRpcOrigin?: (url: string | URL) => void;
        reportIfPubsubSubscriptionRoutingWasReplaced?: (log: { error: (...args: unknown[]) => void }) => void;
    };
    // the dispatcher that requests other than a subscription go through
    const dispatcherOfOrdinaryRequests = () => dispatchers?.ordinary ?? (getGlobalDispatcher() as Agent);

    it("a request with the path of a subscription, to an origin that is no kubo node of this process, is an ordinary request", async () => {
        // pkc-js is a library: the application it runs in makes requests of its own through the same global dispatcher
        const controller = new AbortController();
        const response = await fetch(`${origin}/api/v0/pubsub/sub?arg=somebody-elses`, { method: "POST", signal: controller.signal });
        expect(response.status).to.equal(200);
        try {
            expect(dispatchers?.openPubsubSubscriptions(), "it was given a client of its own").to.equal(0);
            expect(dispatcherOfOrdinaryRequests().stats[origin].running).to.equal(1);
        } finally {
            controller.abort();
        }
        await expect.poll(() => dispatcherOfOrdinaryRequests().stats[origin]?.running ?? 0).to.equal(0);
    });

    it("open subscriptions hold no connection of the pool that other requests to the same kubo use", async () => {
        registerKuboRpcOrigin?.(origin);
        for (let i = 0; i < SUBSCRIPTIONS; i++) {
            const controller = new AbortController();
            openSubscriptions.push(controller);
            const response = await fetch(`${origin}/api/v0/pubsub/sub?arg=topic-${i}`, { method: "POST", signal: controller.signal });
            expect(response.status).to.equal(200);
        }
        for (let i = 0; i < 5; i++) {
            const response = await fetch(`${origin}/api/v0/pubsub/ls`, { method: "POST" });
            expect(await response.json()).to.deep.equal({});
        }

        const ordinaryPool = dispatcherOfOrdinaryRequests().stats[origin];
        expect(ordinaryPool, "the ordinary requests went through some other dispatcher").to.not.equal(undefined);
        expect(ordinaryPool.running, "requests still running in the pool of ordinary requests").to.equal(0);
        // at most one connection per ordinary request made, none per subscription
        expect(ordinaryPool.connected, "connections in the pool of ordinary requests").to.be.at.most(5);

        expect(dispatchers?.openPubsubSubscriptions()).to.equal(SUBSCRIPTIONS);
    });

    it("a path that only looks like a subscription is an ordinary request", async () => {
        for (const pathname of ["/api/v0/pubsub/subscribers", "/api/v0/name/pubsub/subs", "/ipfs/pubsub/sub-folder"]) {
            const response = await fetch(`${origin}${pathname}`, { method: "POST" });
            await response.text();
            expect(response.status).to.equal(200);
        }
        // none of them was taken for a subscription
        expect(dispatchers?.openPubsubSubscriptions()).to.equal(SUBSCRIPTIONS);
        expect(dispatcherOfOrdinaryRequests().stats[origin].running).to.equal(0);
    });

    it("a subscription that fails to connect leaves nothing behind", async () => {
        // a port nothing listens on: one that was just given to a server which has closed since
        const closed = http.createServer();
        await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
        const closedPort = (closed.address() as AddressInfo).port;
        await new Promise((resolve) => closed.close(resolve));

        registerKuboRpcOrigin?.(`http://127.0.0.1:${closedPort}`);

        const newClient = vi.spyOn(dispatchers!, "newPubsubSubscriptionClient");
        const open = dispatchers?.openPubsubSubscriptions();
        try {
            await expect(fetch(`http://127.0.0.1:${closedPort}/api/v0/pubsub/sub?arg=topic`, { method: "POST" })).rejects.toThrow();
            // the request did get a client of its own, and that client is gone again
            expect(newClient).toHaveBeenCalledTimes(1);
            await expect.poll(() => dispatchers?.openPubsubSubscriptions()).to.equal(open);
        } finally {
            newClient.mockRestore();
        }
    });

    it("the connection of a subscription is closed when the subscription ends", async () => {
        const connectionsOnServer = () => new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)));
        expect(await connectionsOnServer()).to.be.at.least(SUBSCRIPTIONS);
        // what an unsubscribe does: kubo-rpc-client aborts the request
        for (const controller of openSubscriptions) controller.abort();
        await expect.poll(() => dispatchers?.openPubsubSubscriptions()).to.equal(0);
        await expect.poll(connectionsOnServer).to.be.at.most(5);
    });

    it("a kubo client made by pkc-js has its subscriptions on a client of their own", async () => {
        // a second kubo node, which only createKuboRpcClient tells the dispatcher about
        const kubo = http.createServer((request, response) => {
            response.writeHead(200, { "Content-Type": "application/json" });
            if (request.url?.startsWith("/api/v0/pubsub/sub?")) response.flushHeaders();
            else response.end("{}");
        });
        await new Promise<void>((resolve) => kubo.listen(0, "127.0.0.1", resolve));
        const kuboOrigin = `http://127.0.0.1:${(kubo.address() as AddressInfo).port}`;
        const controller = new AbortController();
        try {
            const errors: unknown[][] = [];
            const log = Object.assign(() => {}, { trace: () => {}, error: (...args: unknown[]) => errors.push(args) });
            const client = await createKuboRpcClient(
                { url: `${kuboOrigin}/api/v0` },
                log as unknown as Parameters<typeof createKuboRpcClient>[1]
            );
            const open = dispatchers!.openPubsubSubscriptions();
            await client.pubsub.subscribe("topic", () => {}, { signal: controller.signal });
            expect(dispatchers!.openPubsubSubscriptions()).to.equal(open + 1);
            expect(dispatcherOfOrdinaryRequests().stats[kuboOrigin], "the subscription is in the pool of ordinary requests").to.equal(
                undefined
            );
            expect(errors).to.have.length(0);
            controller.abort();
            await expect.poll(() => dispatchers!.openPubsubSubscriptions()).to.equal(open);
        } finally {
            controller.abort();
            kubo.closeAllConnections();
            await new Promise((resolve) => kubo.close(resolve));
        }
    });

    it("a global dispatcher that replaced the one of pkc-js is reported, once", async () => {
        const errors: unknown[][] = [];
        const log = { error: (...args: unknown[]) => errors.push(args) };
        reportIfPubsubSubscriptionRoutingWasReplaced!(log);
        expect(errors, "reported while the dispatcher of pkc-js is still the global one").to.have.length(0);

        const dispatcherOfPkcJs = getGlobalDispatcher();
        const somebodyElses = new Agent();
        setGlobalDispatcher(somebodyElses);
        try {
            reportIfPubsubSubscriptionRoutingWasReplaced!(log);
            reportIfPubsubSubscriptionRoutingWasReplaced!(log);
        } finally {
            setGlobalDispatcher(dispatcherOfPkcJs);
            await somebodyElses.close();
        }
        expect(errors).to.have.length(1);
        expect(String(errors[0][0])).to.include("setGlobalDispatcher");
    });
});
