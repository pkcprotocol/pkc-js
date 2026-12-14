// A pubsub provider (kubo) that dies while we hold a subscription on it. The subscription is one long response of the
// provider, so it ends with it. The pubsub client keeps the subscription and asks for it again until the provider is
// back (issue #644); every attempt fails meanwhile, in callbacks and timers that nothing awaits. None of that may end
// the process, and none of it is an error of the pkc: nothing has failed while the subscription is being brought back.
// The fake provider below accepts pubsub subscriptions, and can be killed and started again on the same port.
import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import PKC from "../../../dist/node/index.js";
import { captureProcessFatalErrors, letDetachedWorkSettle } from "../../helpers/process-fatal.js";

async function startFakeProvider() {
    const sockets = new Set<Socket>();
    let subscribeRequests = 0;
    const server = http.createServer((req, res) => {
        req.resume();
        if (req.url?.includes("/pubsub/sub")) subscribeRequests++;
        res.writeHead(200, { "Content-Type": "application/json", "Transfer-Encoding": "chunked" });
        res.flushHeaders();
    });
    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (<AddressInfo>server.address()).port;
    return {
        url: `http://127.0.0.1:${port}/api/v0`,
        subscribeRequests: () => subscribeRequests,
        // what a killed kubo looks like: its connections are gone and nothing listens
        die: async () => {
            for (const socket of sockets) socket.destroy();
            if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
        },
        comeBack: () => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()))
    };
}

describe("a pubsub provider that dies while we are subscribed", () => {
    let provider: Awaited<ReturnType<typeof startFakeProvider>> | undefined;

    afterEach(async () => {
        await provider?.die();
        provider = undefined;
    });

    for (const withListener of [true, false])
        it(`raises no process-fatal error and no error of the pkc while the provider is away, ${withListener ? "when something listens for errors" : "when nothing listens for errors"}`, async () => {
            provider = await startFakeProvider();
            const pkc = await PKC({ dataPath: undefined, httpRoutersOptions: [], pubsubKuboRpcClientsOptions: [provider.url] });
            const errors: Error[] = [];
            if (withListener) pkc.on("error", (error) => errors.push(error));
            const capture = captureProcessFatalErrors();
            try {
                await pkc._clientsManager.pubsubSubscribeOnProvider("some-topic", () => {}, provider.url);
                expect(provider.subscribeRequests()).toEqual(1);

                await provider.die();
                // long enough for several attempts to subscribe again to fail
                await letDetachedWorkSettle(3000);

                expect(capture.fatals).toEqual([]);
                expect(errors).toEqual([]);
            } finally {
                capture.stop();
                await Promise.race([pkc.destroy().catch(() => {}), letDetachedWorkSettle(5000)]);
            }
        });

    it("subscribes again once the provider is back, and stops asking once the pkc is destroyed", async () => {
        provider = await startFakeProvider();
        const pkc = await PKC({ dataPath: undefined, httpRoutersOptions: [], pubsubKuboRpcClientsOptions: [provider.url] });
        pkc.on("error", () => {});
        const capture = captureProcessFatalErrors();
        try {
            await pkc._clientsManager.pubsubSubscribeOnProvider("some-topic", () => {}, provider.url);
            await provider.die();
            await letDetachedWorkSettle(1500);
            expect(provider.subscribeRequests()).toEqual(1);

            await provider.comeBack();
            await expect.poll(() => provider!.subscribeRequests(), { timeout: 10_000, interval: 50 }).toEqual(2);

            // lost again, and this time the pkc is destroyed while the subscription is being brought back
            await provider.die();
            await letDetachedWorkSettle(500);
            await pkc.destroy();
            await provider.comeBack();
            await letDetachedWorkSettle(3000);

            expect(provider.subscribeRequests()).toEqual(2);
            expect(capture.fatals).toEqual([]);
        } finally {
            capture.stop();
            if (!pkc.destroyed) await Promise.race([pkc.destroy().catch(() => {}), letDetachedWorkSettle(5000)]);
        }
    });
});
