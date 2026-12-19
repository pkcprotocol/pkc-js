import { afterEach, it, expect, vi } from "vitest";
import { mockPKC, createSubWithNoChallenge } from "../../../dist/node/test/test-util.js";

import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import { describeOnKuboHostOnly } from "../../helpers/community-host.js";

type ErrorWithCode = Error & { code?: string; errno?: number; syscall?: string; address?: string; port?: number };

// The error a pubsub subscribe failed with once the node ran out of local TCP ports (issue #670): over HTTP/1.1 every
// subscription holds a connection of its own to the one Kubo RPC address, and at about 28,000 of them the next connect
// finds no free local port. Message, errno and syscall are those of the bench run; fetch wraps it as its cause.
const noFreeLocalPortError = (): TypeError =>
    Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect EADDRNOTAVAIL 127.0.0.1:5301 - Local (0.0.0.0:0)"), {
            code: "EADDRNOTAVAIL",
            errno: -99,
            syscall: "connect",
            address: "127.0.0.1",
            port: 5301
        }) as ErrorWithCode
    });

// Makes every pubsub subscribe to `topic`, on every provider, reject with `makeError()`. Returns the provider URLs that
// were asked to subscribe to `topic`, in order.
const failEverySubscribeToTopic = (pkc: PKC, topic: string, makeError: () => Error): string[] => {
    const attemptedProviders: string[] = [];
    for (const providerUrl of Object.keys(pkc.clients.pubsubKuboRpcClients)) {
        const pubsub = pkc.clients.pubsubKuboRpcClients[providerUrl]._client.pubsub;
        const originalSubscribe = pubsub.subscribe.bind(pubsub);
        vi.spyOn(pubsub, "subscribe").mockImplementation(async (...args: Parameters<typeof pubsub.subscribe>) => {
            if (args[0] === topic) {
                attemptedProviders.push(providerUrl);
                throw makeError();
            }
            return originalSubscribe(...args);
        });
    }
    return attemptedProviders;
};

// LocalCommunity.start() runs inside the RPC server process under RPC, so its pubsub client cannot be stubbed from the
// test process. The subscribe path is the same code either way, so the direct config covers it.
// Not on a Helia host: Connect errors to a Kubo daemon
describeOnKuboHostOnly("LocalCommunity.start() when the node has no free local TCP port for a pubsub subscription (#670)", () => {
    let pkc: PKC | undefined;
    let community: LocalCommunity | undefined;

    afterEach(async () => {
        vi.restoreAllMocks();
        if (community) await community.delete().catch(() => {});
        if (pkc) await pkc.destroy();
        community = undefined;
        pkc = undefined;
    });

    it("fails at once with an error that names the cause", async () => {
        // forceMockPubsub swaps in the in-process mock client even though a pubsub provider is configured
        pkc = await mockPKC({ pubsubKuboRpcClientsOptions: ["http://localhost:15002/api/v0"] }, true);
        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        const attemptedProviders = failEverySubscribeToTopic(pkc, community.pubsubTopic || community.address, noFreeLocalPortError);

        const startedAt = Date.now();
        const error = await community.start().then(
            (): unknown => undefined,
            (e: unknown) => e
        );

        expect(error).toMatchObject({ code: "ERR_PUBSUB_SUBSCRIBE_NO_FREE_LOCAL_PORT" });
        expect((error as Error).message).toMatch(/local TCP port/);
        // what each provider failed with stays reachable
        expect((error as { details: { providerToError: Record<string, Error> } }).details.providerToError).toHaveProperty([
            "http://localhost:15002/api/v0"
        ]);
        // a port does not come free in a few hundred ms: it is not retried as a transient network error
        expect(attemptedProviders).to.deep.equal(["http://localhost:15002/api/v0"]);
        expect(Date.now() - startedAt).to.be.lessThan(10_000);
    });

    // Control: a provider that failed for another reason makes it the generic failure, since then the ports are not the
    // whole story
    it("keeps the generic error when a provider failed for another reason", async () => {
        pkc = await mockPKC(); // three mocked pubsub providers
        const providers = Object.keys(pkc.clients.pubsubKuboRpcClients);
        expect(providers.length).to.be.greaterThan(1);
        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        let calls = 0;
        failEverySubscribeToTopic(pkc, community.pubsubTopic || community.address, () =>
            calls++ === 0 ? new Error("pubsub is not enabled on this node") : noFreeLocalPortError()
        );

        await expect(community.start()).rejects.toMatchObject({ code: "ERR_PUBSUB_FAILED_TO_SUBSCRIBE" });
    });
});
