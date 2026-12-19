import { afterEach, expect, it, vi } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { createLibp2pJsClientOrUseExistingOne } from "../../../dist/node/helia/helia-for-pkc.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { Libp2pJsClient } from "../../../dist/node/helia/libp2pjsClient.js";

const testLog = Logger({ namespace: "pkc-js:test:gossipsub-shared-ip" });

// js-gossipsub scores a peer down for sharing its IP address with more than 10 others, and from the 14th on ignores all of
// them (issue #708). Readers share addresses all the time: a mobile network, an office, or every reader of a host behind a
// reverse proxy. Kubo scores nobody.
//
// Client-side libp2p only: in-process nodes, no Kubo and no PKC RPC server, so it runs once under non-RPC via
// describeSkipIfRpc.
describeSkipIfRpc("many peers behind one IP address", () => {
    const clients: Libp2pJsClient[] = [];
    const createNode = async (listen: string[] = []) => {
        const client = await createLibp2pJsClientOrUseExistingOne({
            key: `shared-ip-${Date.now()}-${clients.length}`,
            httpRoutersOptions: ["http://localhost:1"],
            libp2pOptions: { addresses: { listen }, connectionGater: { denyDialMultiaddr: async () => false } },
            heliaOptions: {},
            log: testLog
        });
        clients.push(client);
        return client._helia.libp2p;
    };

    afterEach(async () => {
        await Promise.all(clients.splice(0).map((client) => client.heliaWithKuboRpcClientFunctions.stop()));
    });

    it("a host hears every one of them", async () => {
        const topic = "a community's challenge topic";
        const host = await createNode(["/ip4/127.0.0.1/tcp/0"]);
        const heard = new Set<string>();
        host.services.pubsub.addEventListener("message", ({ detail }) => heard.add(new TextDecoder().decode(detail.data)));
        host.services.pubsub.subscribe(topic);

        const readers = [];
        for (let i = 0; i < 20; i++) {
            const reader = await createNode();
            await reader.dial(host.getMultiaddrs());
            readers.push(reader);
            // libp2p takes 5 new connections a second from one address
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        const hostId = host.peerId.toString();
        for (const reader of readers)
            await vi.waitFor(() => expect(reader.services.pubsub.getSubscribers(topic).map(String)).toContain(hostId), { timeout: 10_000 });
        // scores are brought up to date once a second
        await new Promise((resolve) => setTimeout(resolve, 2_000));

        const last = readers[readers.length - 1];
        await last.services.pubsub.publish(topic, new TextEncoder().encode("from the last reader"));
        await vi.waitFor(() => expect(heard).toContain("from the last reader"), { timeout: 5_000 });
    });
});
