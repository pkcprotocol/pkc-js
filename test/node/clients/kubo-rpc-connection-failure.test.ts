import { describe, it, expect } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
// importing the package subscribes to undici's request errors (src/runtime/node/polyfill.ts)
import "../../../dist/node/index.js";
import { registerKuboRpcOrigin } from "../../../dist/node/runtime/node/polyfill.js";
import { createKuboRpcClient } from "../../../dist/node/runtime/node/util.js";
import { kuboRpcOriginOfConnectionFailure } from "../../../dist/node/runtime/node/kubo-rpc-connection-failure.js";
import { PKCError } from "../../../dist/node/pkc-error.js";

// Issue #584. A request to a kubo node of this process that failed at the connection is marked, so the code that catches
// the error can tell a kubo failure from that of any other request, which fails with the same `TypeError: fetch failed`
// and the same codes. The mark is put on the error undici reports, whatever dispatcher sent the request: Node's fetch,
// as in most tests below, or the dispatcher of its own that every Kubo client of pkc-js has.
describe("the mark on a Kubo RPC connection failure", () => {
    // An origin nothing listens on: the port of a server that has closed since
    const closedOrigin = async () => {
        const server = http.createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        await new Promise((resolve) => server.close(resolve));
        return origin;
    };
    const fetchError = async (url: string) => {
        const error = await fetch(url, { method: "POST" }).then(
            (): undefined => undefined,
            (e: unknown) => e
        );
        expect(error, "the request did not fail").to.be.instanceOf(Error);
        return error;
    };

    it("is on a request to a kubo node that could not connect, under the fetch error's cause", async () => {
        const origin = await closedOrigin();
        registerKuboRpcOrigin(`${origin}/api/v0`);
        const error = await fetchError(`${origin}/api/v0/files/stat?arg=/`);
        expect((error as Error).message).to.equal("fetch failed");
        expect(kuboRpcOriginOfConnectionFailure(error)).to.equal(origin);
    });

    it("is on a failed call of a Kubo client of pkc-js, which sends through a dispatcher of its own", async () => {
        const origin = await closedOrigin();
        const log = Object.assign(() => {}, { trace: () => {}, error: () => {} }) as unknown as Parameters<typeof createKuboRpcClient>[1];
        const client = await createKuboRpcClient({ url: `${origin}/api/v0` }, log);
        for (const call of [() => client.id(), () => client.pubsub.subscribe("topic", () => {})]) {
            const error = await call().then(
                (): undefined => undefined,
                (e: unknown) => e
            );
            expect((error as Error).message).to.equal("fetch failed");
            expect(kuboRpcOriginOfConnectionFailure(error)).to.equal(origin);
        }
    });

    it("is not on the same failure of a request to an origin that is no kubo node of this process", async () => {
        const origin = await closedOrigin();
        const error = await fetchError(`${origin}/api/v0/files/stat?arg=/`);
        expect((error as Error).message).to.equal("fetch failed");
        expect(kuboRpcOriginOfConnectionFailure(error)).to.equal(undefined);
    });

    it("is on a subscription to a kubo node that could not connect, which has a connection of its own", async () => {
        const origin = await closedOrigin();
        registerKuboRpcOrigin(`${origin}/api/v0`);
        const error = await fetchError(`${origin}/api/v0/pubsub/sub?arg=topic`);
        expect(kuboRpcOriginOfConnectionFailure(error)).to.equal(origin);
    });

    // pubsubSubscribe() and pubsubPublish() try each provider and throw one error that holds each provider's error in
    // details.providerToError, not in its cause
    it("is found under a pubsub error that holds a connection failure for every provider", async () => {
        const origin = await closedOrigin();
        registerKuboRpcOrigin(`${origin}/api/v0`);
        const connectionFailure = await fetchError(`${origin}/api/v0/pubsub/sub?arg=topic`);
        const combined = new PKCError("ERR_PUBSUB_FAILED_TO_SUBSCRIBE", {
            pubsubTopic: "topic",
            providerToError: { [`${origin}/api/v0`]: connectionFailure }
        });
        expect(kuboRpcOriginOfConnectionFailure(combined)).to.equal(origin);
    });

    it("is not found under a pubsub error where another provider failed for another reason", async () => {
        const origin = await closedOrigin();
        registerKuboRpcOrigin(`${origin}/api/v0`);
        const connectionFailure = await fetchError(`${origin}/api/v0/pubsub/sub?arg=topic`);
        const combined = new PKCError("ERR_PUBSUB_FAILED_TO_SUBSCRIBE", {
            pubsubTopic: "topic",
            providerToError: {
                [`${origin}/api/v0`]: connectionFailure,
                "http://other:5001/api/v0": new Error("Already subscribed to topic")
            }
        });
        expect(kuboRpcOriginOfConnectionFailure(combined)).to.equal(undefined);
    });
});
