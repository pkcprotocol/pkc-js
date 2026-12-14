import { it, expect, vi } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import { createIPNSRecord, marshalIPNSRecord } from "ipns";
import { watchKuboIpnsRecord } from "../../../dist/node/clients/kubo-ipns-pubsub.js";
import { ipnsNameToIpnsOverPubsubTopic } from "../../../dist/node/util.js";
import type { KuboRpcClient, PubsubSubscriptionHandler } from "../../../dist/node/types.js";

it("only a new signed announcement for the watched name can wake a Kubo follower", async () => {
    const key = await generateKeyPair("Ed25519");
    const other = await generateKeyPair("Ed25519");
    const name = peerIdFromPrivateKey(key).toString();
    const topic = ipnsNameToIpnsOverPubsubTopic(name);
    const value = "/ipns/" + peerIdFromPrivateKey(other).toString();
    const record = async (signer: typeof key, sequence: number) =>
        marshalIPNSRecord(await createIPNSRecord(signer, value, sequence, 60_000));
    const subscribe = vi.fn(async (_topic: string, _listener: PubsubSubscriptionHandler, _options: { signal: AbortSignal }) => {});
    const client = { _client: { pubsub: { subscribe } } } as unknown as KuboRpcClient;
    const onArrival = vi.fn();
    const controller = watchKuboIpnsRecord({ client, name, onArrival, log: Logger({ namespace: "pkc-js:test:ipns-arrival" }) });
    const [actualTopic, handler, { signal }] = subscribe.mock.calls[0];
    expect(actualTopic).toBe(topic);
    const deliver = (data: Uint8Array) => handler({ type: "unsigned", topic, data });
    await deliver(new Uint8Array([0]));
    await deliver(await record(other, 10));
    expect(onArrival).not.toHaveBeenCalled();
    await deliver(await record(key, 2));
    expect(onArrival).toHaveBeenCalledWith(expect.objectContaining({ pubsubTopic: topic, record: expect.objectContaining({ value }) }));
    await deliver(await record(key, 2));
    await deliver(await record(key, 1));
    controller.abort();
    expect(signal.aborted).toBe(true);
    await deliver(await record(key, 3));
    expect(onArrival).toHaveBeenCalledOnce();
});
