import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { Agent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { mockPKCV2 } from "../../../dist/node/test/test-util.js";
import { createKuboRpcClient } from "../../../dist/node/runtime/node/util.js";
import type { PKC } from "../../../dist/node/pkc/pkc.js";

// pkc-js talks to Kubo through @pkcprotocol/kubo-rpc-client (issue #700): every client has a dispatcher of its own,
// talks HTTP/2 (h2c) to a node that does, keeps a subscription that is lost and asks the node for it again (issue
// #644), and reports a message that failed to parse to the subscription's onError as not fatal (issue #679).

type PubsubMessageHandler = (message: { data: Uint8Array; topic: string }) => void;
type ClientsManager = {
    pubsubSubscribeOnProvider: (topic: string, handler: PubsubMessageHandler, providerUrl: string) => Promise<void>;
    pubsubUnsubscribeOnProvider: (topic: string, providerUrl: string, handler: PubsubMessageHandler) => Promise<void>;
};
type PKCWithInternals = PKC & {
    _clientsManager: ClientsManager;
    _stats: { recordGatewayFailure: (url: string, type: string) => Promise<void> };
};

const base64Url = (text: string) => "u" + Buffer.from(text).toString("base64url");
// A pubsub message as Kubo sends it: one JSON line per message, its fields multibase-encoded
const kuboMessageLine = (topic: string, data: string) =>
    JSON.stringify({ from: "sender", data: base64Url(data), topicIDs: [base64Url(topic)] }) + "\n";
// `from` is no peer id: kubo-rpc-client fails to parse it and reports it to onError as not fatal
const malformedMessageLine = (topic: string) =>
    JSON.stringify({ from: "not-a-peer-id", seqno: "u", data: base64Url("x"), topicIDs: [base64Url(topic)] }) + "\n";

const fakeLog = () => {
    const log = Object.assign(() => {}, { trace: () => {}, error: () => {} });
    return log as unknown as Parameters<typeof createKuboRpcClient>[1];
};

describe("Kubo pubsub subscriptions through @pkcprotocol/kubo-rpc-client", () => {
    const cleanups: (() => Promise<void> | void)[] = [];
    afterEach(async () => {
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    // An HTTP/1.1 fake Kubo node. `onSubscribe` gets each pubsub/sub response once its headers were sent; other calls
    // get an empty JSON answer
    const startKubo = async (onSubscribe: (response: http.ServerResponse, index: number) => void) => {
        let subscribes = 0;
        const preludes: string[] = [];
        const server = http.createServer((request, response) => {
            request.resume();
            if (request.url?.startsWith("/api/v0/pubsub/sub?")) {
                response.writeHead(200, { "Content-Type": "application/json", "X-Chunked-Output": "1" });
                response.flushHeaders();
                onSubscribe(response, subscribes++);
            } else {
                response.writeHead(200, { "Content-Type": "application/json" });
                response.end(request.url?.startsWith("/api/v0/pubsub/ls") ? JSON.stringify({ Strings: [] }) : "{}");
            }
        });
        // an HTTP/2 preface sent to an HTTP/1.1 server is a request it cannot parse
        server.on("clientError", (error, socket) => {
            preludes.push(String((error as { rawPacket?: Buffer }).rawPacket ?? ""));
            socket.destroy();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        cleanups.push(async () => {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        });
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`;
        return { url, subscribes: () => subscribes, preludes };
    };

    const pkcWithPubsubProvider = async (url: string) => {
        const pkc = (await mockPKCV2({
            pkcOptions: {
                pubsubKuboRpcClientsOptions: [url],
                kuboRpcClientsOptions: undefined,
                pkcRpcClientsOptions: undefined,
                dataPath: undefined,
                httpRoutersOptions: []
            }
        })) as PKCWithInternals;
        cleanups.push(async () => {
            if (!pkc.destroyed) await pkc.destroy();
        });
        return pkc;
    };

    it("keeps a subscription when one message fails to parse, and the next message arrives (issue #679)", async () => {
        const topic = "topic-679";
        const kubo = await startKubo((response) => {
            response.write(malformedMessageLine(topic));
            setTimeout(() => response.write(kuboMessageLine(topic, "after the malformed one")), 100);
        });
        const pkc = await pkcWithPubsubProvider(kubo.url);
        const received: string[] = [];
        const handler: PubsubMessageHandler = (message) => received.push(new TextDecoder().decode(message.data));

        await pkc._clientsManager.pubsubSubscribeOnProvider(topic, handler, kubo.url);
        await expect.poll(() => received).to.deep.equal(["after the malformed one"]);
        // give a re-subscribe, if one was made, the time to reach the node
        await new Promise((resolve) => setTimeout(resolve, 300));

        expect(kubo.subscribes(), "the topic was subscribed again").to.equal(1);
    });

    it("subscribes again to a topic whose subscription the node ended", async () => {
        const topic = "topic-ended";
        const kubo = await startKubo((response, index) => {
            if (index === 0) setTimeout(() => response.end(), 100);
            else response.write(kuboMessageLine(topic, "on the new subscription"));
        });
        const pkc = await pkcWithPubsubProvider(kubo.url);
        const received: string[] = [];
        const handler: PubsubMessageHandler = (message) => received.push(new TextDecoder().decode(message.data));

        await pkc._clientsManager.pubsubSubscribeOnProvider(topic, handler, kubo.url);

        await expect.poll(() => kubo.subscribes()).to.equal(2);
        await expect.poll(() => received).to.deep.equal(["on the new subscription"]);
    });

    // A lost subscription is kept by the kubo client, which asks the node for it again (`resubscribe`, issue #644). Nothing
    // has failed while it does: no error of the pkc, and the loss counts once against the provider
    it("reports a lost subscription as no error of the pkc, and counts it once against the provider", async () => {
        const topic = "topic-lost-once";
        const kubo = await startKubo((response, index) => {
            if (index === 0) setTimeout(() => response.end(), 100);
        });
        const pkc = await pkcWithPubsubProvider(kubo.url);
        const errors: Error[] = [];
        pkc.on("error", (error) => errors.push(error));
        const recordFailure = vi.spyOn(pkc._stats, "recordGatewayFailure");

        await pkc._clientsManager.pubsubSubscribeOnProvider(topic, () => {}, kubo.url);
        await expect.poll(() => kubo.subscribes()).to.equal(2);
        await new Promise((resolve) => setTimeout(resolve, 300));

        expect(errors).to.deep.equal([]);
        expect(recordFailure.mock.calls).to.deep.equal([[kubo.url, "pubsub-subscribe"]]);
        expect(kubo.subscribes()).to.equal(2);
    });

    it("does not subscribe again to a lost subscription that was unsubscribed", async () => {
        const topic = "topic-unsubscribed";
        // a node that ends every subscription 100 ms after it gave it: the subscription is lost again and again
        const kubo = await startKubo((response) => {
            setTimeout(() => response.end(), 100);
        });
        const pkc = await pkcWithPubsubProvider(kubo.url);
        const handler: PubsubMessageHandler = () => {};

        await pkc._clientsManager.pubsubSubscribeOnProvider(topic, handler, kubo.url);
        await expect.poll(() => kubo.subscribes()).to.be.greaterThanOrEqual(2);
        await pkc._clientsManager.pubsubUnsubscribeOnProvider(topic, kubo.url, handler);
        const subscribesThen = kubo.subscribes();
        await new Promise((resolve) => setTimeout(resolve, 1000));

        expect(kubo.subscribes()).to.equal(subscribesThen);
    });

    // destroy() closes the client, which stops it asking for the subscriptions it was bringing back
    it("does not subscribe again once destroy() ran while a lost subscription was being recovered", async () => {
        const topic = "topic-recovering";
        const kubo = await startKubo((response) => {
            setTimeout(() => response.end(), 100);
        });
        const pkc = await pkcWithPubsubProvider(kubo.url);
        const errors: Error[] = [];
        pkc.on("error", (error) => errors.push(error));

        await pkc._clientsManager.pubsubSubscribeOnProvider(topic, () => {}, kubo.url);
        await expect.poll(() => kubo.subscribes()).to.be.greaterThanOrEqual(2);
        await pkc.destroy();
        const subscribesThen = kubo.subscribes();
        await new Promise((resolve) => setTimeout(resolve, 1000));

        expect(kubo.subscribes(), "the topic was subscribed again").to.equal(subscribesThen);
        expect(errors, "an error was reported on the destroyed PKC").to.deep.equal([]);
    });

    // destroy() closes the client, which ends its subscriptions. Unsubscribing first depends on pubsub/ls answering,
    // and when it does not, the subscriptions are still open when the client closes: teardown must not count that as a
    // failure of the provider, nor subscribe again
    it("does not subscribe again, nor record a provider failure, for a subscription destroy() ends", async () => {
        const topic = "topic-destroyed";
        const kubo = await startKubo(() => {});
        const pkc = await pkcWithPubsubProvider(kubo.url);
        const client = pkc.clients.pubsubKuboRpcClients[kubo.url]._client;
        client.pubsub.ls = async () => {
            throw Error("pubsub/ls failed");
        };
        await pkc._clientsManager.pubsubSubscribeOnProvider(topic, () => {}, kubo.url);
        const recordFailure = vi.spyOn(pkc._stats, "recordGatewayFailure");

        await pkc.destroy();
        // give the client, if it asks again, the time to reach the node
        await new Promise((resolve) => setTimeout(resolve, 1000));

        expect(recordFailure, "a provider failure was recorded").not.toHaveBeenCalled();
        expect(kubo.subscribes(), "the topic was subscribed again").to.equal(1);
    });

    it("talks HTTP/2 to a node that does, subscriptions included", async () => {
        const versions: string[] = [];
        const server = http2.createServer((request, response) => {
            versions.push(request.httpVersion);
            if (request.url.startsWith("/api/v0/pubsub/sub?")) {
                response.writeHead(200, { "content-type": "application/json", "x-chunked-output": "1" });
                response.write(kuboMessageLine("topic-h2c", "over h2c"));
            } else {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ ID: "12D3KooWJYRNRfBrjm7fZRYz9wWBDkeBmeKxPj4aW1MKdvnGWNEY", Addresses: [] }));
            }
        });
        const sessions = new Set<http2.ServerHttp2Session>();
        server.on("session", (session) => {
            sessions.add(session);
            session.on("close", () => sessions.delete(session));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        cleanups.push(async () => {
            // close() waits for the sessions the client keeps open
            for (const session of sessions) session.destroy();
            await new Promise((resolve) => server.close(resolve));
        });
        const client = await createKuboRpcClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0` }, fakeLog());
        const received: string[] = [];

        await client.id();
        await client.pubsub.subscribe("topic-h2c", (message) => received.push(new TextDecoder().decode(message.data)));
        cleanups.push(() => client.pubsub.unsubscribe("topic-h2c"));

        await expect.poll(() => received).to.deep.equal(["over h2c"]);
        expect(versions).to.deep.equal(["2.0", "2.0"]);
    });

    it("sends no HTTP/2 preface with http2: 'never'", async () => {
        const kubo = await startKubo(() => {});
        const neverClient = await createKuboRpcClient({ url: kubo.url, http2: "never" }, fakeLog());
        await neverClient.pubsub.subscribe("topic-never", () => {});
        cleanups.push(() => neverClient.pubsub.unsubscribe("topic-never"));
        expect(kubo.preludes, "with http2: 'never'").to.deep.equal([]);

        // the default asks the node once, with the preface of an HTTP/2 session, and keeps HTTP/1.1 when it fails
        const autoClient = await createKuboRpcClient({ url: kubo.url }, fakeLog());
        await autoClient.pubsub.subscribe("topic-auto", () => {});
        cleanups.push(() => autoClient.pubsub.unsubscribe("topic-auto"));
        expect(kubo.preludes.length, "with the default").to.equal(1);
        expect(kubo.subscribes()).to.equal(2);
    });

    it("is not sent through the global dispatcher, which an application may replace", async () => {
        const dispatcherBefore = getGlobalDispatcher();
        let globalRequests = 0;
        const counting = new Agent().compose((dispatch) => (options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) => {
            globalRequests++;
            return dispatch(options, handler);
        });
        setGlobalDispatcher(counting);
        cleanups.push(() => setGlobalDispatcher(dispatcherBefore));
        const kubo = await startKubo(() => {});
        const client = await createKuboRpcClient({ url: kubo.url }, fakeLog());

        await client.pubsub.subscribe("topic-global", () => {});
        cleanups.push(() => client.pubsub.unsubscribe("topic-global"));
        await client.pubsub.ls();

        expect(globalRequests).to.equal(0);
        expect(kubo.subscribes()).to.equal(1);
    });
});
