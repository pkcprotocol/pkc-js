import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { getGlobalDispatcher, type Agent } from "undici";
// importing the package installs the dispatchers (src/runtime/node/polyfill.ts)
import "../../../dist/node/index.js";
import * as polyfill from "../../../dist/node/runtime/node/polyfill.js";

// Issue #607. A kubo pubsub subscription is a request whose response never ends, so it keeps one connection busy for
// as long as the topic is subscribed. With every request to kubo in one undici pool, a node with N subscribed
// communities had N busy clients in it, and the pool walks them all to find a free one: each request to kubo cost
// time in proportion to the number of started communities. Subscriptions now have a dispatcher of their own.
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

    // the dispatcher that requests other than a subscription go through
    const dispatcherOfOrdinaryRequests = () => {
        const dispatchers = polyfill as { httpDispatchers?: { ordinary: Agent; pubsubSubscriptions: Agent } };
        return dispatchers.httpDispatchers?.ordinary ?? (getGlobalDispatcher() as Agent);
    };

    it("open subscriptions hold no connection of the pool that other requests to the same kubo use", async () => {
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

        const dispatchers = polyfill as { httpDispatchers?: { ordinary: Agent; pubsubSubscriptions: Agent } };
        expect(dispatchers.httpDispatchers?.pubsubSubscriptions.stats[origin]?.running).to.equal(SUBSCRIPTIONS);
    });

    it("a path that only looks like a subscription is an ordinary request", async () => {
        for (const pathname of ["/api/v0/pubsub/subscribers", "/api/v0/name/pubsub/subs", "/ipfs/pubsub/sub-folder"]) {
            const response = await fetch(`${origin}${pathname}`, { method: "POST" });
            await response.text();
            expect(response.status).to.equal(200);
        }
        // none of them was sent to the subscriptions' dispatcher, which still has the subscriptions and nothing else
        const dispatchers = polyfill as { httpDispatchers?: { ordinary: Agent; pubsubSubscriptions: Agent } };
        const subscriptionsPool = dispatchers.httpDispatchers?.pubsubSubscriptions.stats[origin];
        expect(subscriptionsPool?.running).to.equal(SUBSCRIPTIONS);
        expect(subscriptionsPool?.connected).to.equal(SUBSCRIPTIONS);
        expect(dispatcherOfOrdinaryRequests().stats[origin].running).to.equal(0);
    });
});
