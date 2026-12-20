// Leak suite (#496): what the RPC client keeps for calls and notifications it can
// no longer match. A minimal JSON-RPC server scripts the server side so each sequence is deterministic.
import { describe, it, expect, afterEach, vi } from "vitest";
import { WebSocketServer, type WebSocket, type RawData } from "ws";
import { EventEmitter } from "events";
import PKCRpcClient from "../../../dist/node/clients/rpc-client/pkc-rpc-client.js";
import Logger from "@pkcprotocol/pkc-logger";

const testLog = Logger({ namespace: "pkc-js:test:rpc-client-unmatched-calls" });

interface JsonRpcRequest {
    jsonrpc: "2.0";
    id?: number;
    method: string;
    params: unknown[];
}

type Handler = (socket: WebSocket, message: JsonRpcRequest) => void;

async function createScriptedServer(handler: Handler) {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await EventEmitter.once(wss, "listening");
    const address = wss.address();
    if (address === null || typeof address === "string") throw Error("Expected a TCP port");
    wss.on("connection", (socket: WebSocket) => {
        socket.on("message", (raw: RawData) => {
            const message = JSON.parse(raw.toString()) as JsonRpcRequest;
            if (typeof message.id === "number") handler(socket, message);
        });
    });
    return {
        wss,
        url: `ws://127.0.0.1:${address.port}`,
        destroy: async () => {
            for (const client of wss.clients) client.terminate();
            await new Promise<void>((resolve, reject) => wss.close((err) => (err ? reject(err) : resolve())));
        }
    };
}

interface ClientInternals {
    _callTimeoutMs: number;
    _pendingSubscriptionMsgs: Record<string, unknown[]>;
    _subscriptionEvents: Record<string, unknown>;
    _earlyNotifications: Map<number, unknown[]>;
    _webSocketClient: { queue: Record<string, unknown> };
}
const internals = (client: PKCRpcClient) => client as unknown as ClientInternals;
const notification = (subscription: number, event: string, result: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", method: "startCommunity", params: { result, subscription, event } });

const CALLS = 10;

describe("leak: RPC client state for unmatched calls and notifications", () => {
    let server: Awaited<ReturnType<typeof createScriptedServer>> | undefined;
    let client: PKCRpcClient | undefined;

    afterEach(async () => {
        await client?.destroy();
        await server?.destroy();
        client = undefined;
        server = undefined;
    });

    // Finding 3, bounded variant: the server emits under a new subscription id, then the subscribe call rejects
    // (startCommunity sends `update` before community.start(), which can throw). The client never learns the id.
    it(`a subscribe call that rejects after the server emitted leaves no buffered notifications (${CALLS} calls)`, async () => {
        let subscriptionCounter = 1000;
        server = await createScriptedServer((socket, message) => {
            const subscription = ++subscriptionCounter;
            socket.send(notification(subscription, "update", { payload: "x".repeat(1000) }));
            socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "start failed" } }));
        });
        client = new PKCRpcClient(server.url, testLog);
        for (let i = 0; i < CALLS; i++) await client.startCommunity({ publicKey: `12D3KooWFakePublicKeyForLeakTest${i}` }).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect({
            pendingSubscriptionMsgs: Object.keys(internals(client)._pendingSubscriptionMsgs).length,
            subscriptionEvents: Object.keys(internals(client)._subscriptionEvents).length
        }).toEqual({ pendingSubscriptionMsgs: 0, subscriptionEvents: 0 });
        expect(internals(client)._earlyNotifications.size).toBe(0);
    });

    // Finding 3, unbounded variant: the subscribe response is lost, the call times out, the server subscription
    // lives on and keeps sending.
    it("notifications that keep arriving for a timed-out subscribe call are not buffered", async () => {
        const NOTIFICATIONS = 50;
        let liveSocket: WebSocket | undefined;
        server = await createScriptedServer((socket) => {
            liveSocket = socket; // no response: the call times out on the client
        });
        client = new PKCRpcClient(server.url, testLog);
        internals(client)._callTimeoutMs = 300;
        const error = await client
            .startCommunity({ publicKey: "12D3KooWFakePublicKeyForLeakTestTimeout" })
            .catch((e: { code?: string }) => e);
        expect((error as { code?: string }).code).toBe("ERR_RPC_CALL_TIMED_OUT");
        for (let i = 0; i < NOTIFICATIONS; i++) liveSocket!.send(notification(2000, "update", { payload: "x".repeat(1000), i }));
        await new Promise((resolve) => setTimeout(resolve, 300));
        const buffered = Object.values(internals(client)._pendingSubscriptionMsgs).reduce((sum, list) => sum + list.length, 0);
        expect({ bufferedNotifications: buffered }).toEqual({ bufferedNotifications: 0 });
        expect(internals(client)._earlyNotifications.size).toBe(0);
    });

    it("unsubscribes a late ID without losing another start's early or live notifications (#516 item 9)", async () => {
        const releases: number[] = [];
        let expired: JsonRpcRequest | undefined;
        let retry: JsonRpcRequest | undefined;
        let connection: WebSocket | undefined;
        server = await createScriptedServer((socket, message) => {
            connection = socket;
            if (message.method === "unsubscribe") {
                releases.push((message.params[0] as { subscriptionId: number }).subscriptionId);
                socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { success: true } }));
            } else if (!expired) {
                expired = message;
                socket.send(notification(101, "update", "expired"));
            } else {
                retry = message;
                socket.send(notification(102, "update", "early"));
                socket.send(notification(101, "update", "stale"));
                socket.send(JSON.stringify({ jsonrpc: "2.0", id: expired.id, result: { subscriptionId: 101 } }));
            }
        });
        client = new PKCRpcClient(server.url, testLog);
        internals(client)._callTimeoutMs = 100;
        const request = { publicKey: "12D3KooWFakePublicKeyForLateResponse" };
        await expect(client.startCommunity(request)).rejects.toMatchObject({ code: "ERR_RPC_CALL_TIMED_OUT" });
        internals(client)._callTimeoutMs = 5000;
        const second = client.startCommunity(request);
        await vi.waitFor(() => expect(retry).toBeDefined());
        connection!.send(JSON.stringify({ jsonrpc: "2.0", id: retry!.id, result: { subscriptionId: 102 } }));
        const { subscriptionId } = await second;
        const received: string[] = [];
        client.getSubscription(subscriptionId).on("update", (msg: { params: { result: string } }) => received.push(msg.params.result));
        client.emitAllPendingMessages(subscriptionId);
        connection!.send(notification(102, "update", "live"));
        await vi.waitFor(() => expect(received).toEqual(["early", "live"]));
        await vi.waitFor(() => expect(releases).toEqual([101]));
        expect(client.subscriptionActive(101)).toBe(false);
        expect(internals(client)._pendingSubscriptionMsgs[101]).toBeUndefined();
        expect(internals(client)._earlyNotifications.size).toBe(0);
        await client.unsubscribe(subscriptionId);
        expect(releases).toEqual([101, 102]);
    });

    it("reports an early notification decoding error without losing the successful subscription", async () => {
        const releases: number[] = [];
        server = await createScriptedServer((socket, message) => {
            if (message.method === "unsubscribe") {
                releases.push((message.params[0] as { subscriptionId: number }).subscriptionId);
                socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { success: true } }));
                return;
            }
            socket.send(notification(104, "error", { message: "stubbed error" }));
            socket.send(notification(104, "update", "snapshot"));
            socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { subscriptionId: 104 } }));
        });
        client = new PKCRpcClient(server.url, testLog);
        const errors: unknown[] = [];
        client.on("error", (error) => errors.push(error));
        const decoder = client as unknown as { _deserializeRpcError: (payload: unknown) => Error };
        vi.spyOn(decoder, "_deserializeRpcError").mockImplementationOnce(() => {
            throw new Error("stubbed decoding failure");
        });
        const { subscriptionId } = await client.startCommunity({ publicKey: "12D3KooWFakePublicKeyForEarlyError" });
        const received: string[] = [];
        client.getSubscription(subscriptionId).on("update", (msg: { params: { result: string } }) => received.push(msg.params.result));
        client.emitAllPendingMessages(subscriptionId);
        expect(errors).toMatchObject([{ code: "ERR_RPC_CLIENT_FAILED_TO_HANDLE_SERVER_MESSAGE" }]);
        expect(received).toEqual(["snapshot"]);
        await client.unsubscribe(subscriptionId);
        expect(releases).toEqual([104]);
    });

    it("keeps early and live delivery for a subscription started with rpcCall", async () => {
        let connection!: WebSocket;
        const calls: string[] = [];
        server = await createScriptedServer((socket, message) => {
            connection = socket;
            calls.push(message.method);
            if (message.method === "unsubscribe") {
                socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { success: true } }));
                return;
            }
            socket.send(notification(105, "update", "snapshot"));
            socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { subscriptionId: 105 } }));
        });
        client = new PKCRpcClient(server.url, testLog);
        const params = [{ publicKey: "12D3KooWFakePublicKeyForRawCall" }];
        await expect(client.rpcCall("startCommunity", params)).resolves.toEqual({ subscriptionId: 105 });
        const received: string[] = [];
        client.getSubscription(105).on("update", (msg: { params: { result: string } }) => received.push(msg.params.result));
        client.emitAllPendingMessages(105);
        connection.send(notification(105, "update", "live"));
        await vi.waitFor(() => expect(received).toEqual(["snapshot", "live"]));
        await expect(client.rpcCall("unsubscribe", [{ subscriptionId: 105 }])).resolves.toEqual({ success: true });
        expect(calls).toEqual(["startCommunity", "unsubscribe"]);
        expect(client.subscriptionActive(105)).toBe(false);
    });

    it("destroy cancels the wait for an unanswered late unsubscribe", async () => {
        let reply!: () => void;
        let cleanupReceived = false;
        server = await createScriptedServer((socket, message) => {
            if (message.method === "unsubscribe") {
                cleanupReceived = true;
                return; // leave the cleanup call pending
            }
            reply = () => socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { subscriptionId: 103 } }));
        });
        client = new PKCRpcClient(server.url, testLog);
        internals(client)._callTimeoutMs = 100;
        await expect(client.startCommunity({ publicKey: "12D3KooWFakePublicKeyForDestroy" })).rejects.toMatchObject({
            code: "ERR_RPC_CALL_TIMED_OUT"
        });
        internals(client)._callTimeoutMs = 300_000;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const log = vi.spyOn(testLog, "error");
        try {
            reply();
            await vi.waitFor(() => expect(cleanupReceived).toBe(true));
            const destroyed = client.destroy();
            await vi.waitFor(() => expect(client?.state).toBe("stopped"));
            await destroyed;
            log.mockClear();
            const timers = vi.getTimerCount();
            await vi.advanceTimersByTimeAsync(300_000);
            expect(log).not.toHaveBeenCalled();
            expect(timers).toBe(0);
        } finally {
            log.mockRestore();
            vi.useRealTimers();
        }
    });

    it("a rejected concurrent start cannot discard another pending start's snapshot", async () => {
        const requests: JsonRpcRequest[] = [];
        let connection: WebSocket | undefined;
        server = await createScriptedServer((socket, message) => {
            if (message.method === "unsubscribe") {
                socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { success: true } }));
                return;
            }
            connection = socket;
            requests.push(message);
            if (requests.length === 2) {
                socket.send(notification(201, "update", "failed"));
                socket.send(notification(202, "update", "snapshot"));
                socket.send(JSON.stringify({ jsonrpc: "2.0", id: requests[0].id, error: { code: -32000, message: "start failed" } }));
            }
        });
        client = new PKCRpcClient(server.url, testLog);
        await client._init();
        const first = client.startCommunity({ publicKey: "12D3KooWFakePublicKeyForFirst" });
        const second = client.startCommunity({ publicKey: "12D3KooWFakePublicKeyForSecond" });
        await expect(first).rejects.toThrow("start failed");
        connection!.send(JSON.stringify({ jsonrpc: "2.0", id: requests[1].id, result: { subscriptionId: 202 } }));
        const { subscriptionId } = await second;
        const received: string[] = [];
        client.getSubscription(subscriptionId).on("update", (msg: { params: { result: string } }) => received.push(msg.params.result));
        client.emitAllPendingMessages(subscriptionId);
        expect(received).toEqual(["snapshot"]);
        expect(client.subscriptionActive(201)).toBe(false);
        expect(internals(client)._pendingSubscriptionMsgs[201]).toBeUndefined();
        expect(internals(client)._earlyNotifications.size).toBe(0);
    });

    // #516 item 21 is separate. These queue entries belong to rpc-websockets.
    // Finding 6a: rpc-websockets only deletes a queue entry when its response arrives
    it.fails(`calls that time out leave no entry in the rpc-websockets queue (${CALLS} calls)`, async () => {
        server = await createScriptedServer(() => {}); // never answers
        client = new PKCRpcClient(server.url, testLog);
        internals(client)._callTimeoutMs = 200;
        for (let i = 0; i < CALLS; i++) await client.startCommunity({ publicKey: `12D3KooWFakePublicKeyForLeakTest${i}` }).catch(() => {});
        expect({ queuedCalls: Object.keys(internals(client)._webSocketClient.queue).length }).toEqual({ queuedCalls: 0 });
    });

    it.fails(`calls rejected by a lost connection leave no entry in the rpc-websockets queue (${CALLS} calls)`, async () => {
        const sockets: WebSocket[] = [];
        server = await createScriptedServer((socket) => {
            sockets.push(socket);
        });
        client = new PKCRpcClient(server.url, testLog);
        const calls = Array.from({ length: CALLS }, (_, i) =>
            client!.startCommunity({ publicKey: `12D3KooWFakePublicKeyForLeakTest${i}` }).catch((e: { code?: string }) => e.code)
        );
        const deadline = Date.now() + 10_000;
        while (sockets.length < CALLS) {
            if (Date.now() > deadline) throw Error(`Setup failed: only ${sockets.length}/${CALLS} calls reached the server`);
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        sockets[0].terminate();
        const outcomes = await Promise.all(calls);
        expect(new Set(outcomes)).toEqual(new Set(["ERR_RPC_CONNECTION_LOST"]));
        expect({ queuedCalls: Object.keys(internals(client)._webSocketClient.queue).length }).toEqual({ queuedCalls: 0 });
    });
});
