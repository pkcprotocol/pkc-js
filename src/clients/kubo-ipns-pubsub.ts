import { peerIdFromString } from "@libp2p/peer-id";
import type { Logger } from "@pkcprotocol/pkc-logger";
import type { KuboRpcClient } from "../types.js";
import type { IpnsRecordArrivalListener } from "../helia/types.js";
import { ipnsNameToIpnsOverPubsubTopic, MAX_IPNS_RECORD_SIZE, sleepUntilTimeoutOrAbort } from "../util.js";

// A push is only a hint to repeat the ordinary Kubo resolve. Never take a CID or a delegation
// from the message itself. Validate the topic key and ignore replays before waking the loop.
export function watchKuboIpnsRecord({
    client,
    name,
    onArrival,
    log
}: {
    client: KuboRpcClient;
    name: string;
    onArrival: IpnsRecordArrivalListener;
    log: Logger;
}): AbortController {
    const controller = new AbortController();
    const { signal } = controller;
    const pubsubTopic = ipnsNameToIpnsOverPubsubTopic(name);
    const key = peerIdFromString(name).toMultihash();
    let latest: bigint | undefined;
    void client._client.pubsub
        .subscribe(
            pubsubTopic,
            async ({ data }) => {
                if (signal.aborted || data.byteLength > MAX_IPNS_RECORD_SIZE) return;
                try {
                    const { multihashToIPNSRoutingKey, unmarshalIPNSRecord } = await import("ipns");
                    const { ipnsValidator } = await import("ipns/validator");
                    await ipnsValidator(multihashToIPNSRoutingKey(key), data);
                    const record = unmarshalIPNSRecord(data);
                    if (signal.aborted || (latest !== undefined && record.sequence <= latest)) return;
                    latest = record.sequence;
                    // Kubo delivers the pubsub message before namesys has stored it. On loopback an
                    // immediate resolve still returns the old CID. Coalesce a burst while namesys catches up.
                    await sleepUntilTimeoutOrAbort(25, signal);
                    if (signal.aborted || latest !== record.sequence) return;
                    onArrival({ pubsubTopic, record });
                } catch (error) {
                    log.trace("Ignoring invalid Kubo IPNS announcement", name, error);
                }
            },
            {
                signal,
                onError: (_err, fatal) => {
                    if (fatal) controller.abort(); // the next poll reopens a lost stream
                }
            }
        )
        .catch((error) => {
            // A daemon with pubsub disabled refuses the initial subscription. Keep polling without
            // trying the refused endpoint again every second.
            if (!signal.aborted) log.trace("Kubo IPNS announcements unavailable", name, error);
        });
    return controller;
}

// Kubo answers these from memory; the bound is for a daemon that is down or wedged, so a stop() never hangs on it.
const KUBO_NAME_PUBSUB_TIMEOUT_MS = 10_000;

// "12D3Koo…" (base58) and "k51…" (base36) spell the same IPNS name; undefined for anything that is not one.
function ipnsNameToPeerIdString(ipnsName: string): string | undefined {
    try {
        return peerIdFromString(ipnsName.replace(/^\/ipns\//, "")).toString();
    } catch {
        return undefined;
    }
}

// Kubo's IPNS-over-pubsub (namesys) subscribes to a name's record topic whenever the name is published or resolved
// through the node, and keeps that subscription until `name pubsub cancel` or a daemon restart. Without a cancel a
// node stays subscribed to every community it has ever hosted or followed, and peers remember only a bounded number
// of topics per peer (see GOSSIPSUB_MAX_TOPIC_BYTES_PER_PEER), so the leftovers crowd out the topics of the
// communities it still serves (issue #602). A later publish or resolve of the name subscribes again.
//
// Never throws: a subscription left behind is a leak, a community that cannot stop is worse.
//
// unlessKuboHoldsAKey is for a follower, which passes the names of one community: the name it is addressed by and
// the names its records led to. Kubo cannot say who uses a subscription, but it can say whether it has a key, and a
// key for any of these names means the community is hosted through this node, possibly by another process. That host
// has to stay subscribed to all of them to keep serving its records, so the follower cancels none. One key is enough
// because a delegated community is hosted with the key of its minter only: its anchor record is signed elsewhere, and
// the host puts it again just once an hour. When the key lookup fails nothing is cancelled either.
export async function cancelKuboIpnsPubsubSubscriptions({
    kuboRpcClient,
    ipnsNames,
    unlessKuboHoldsAKey,
    log
}: {
    kuboRpcClient: Pick<KuboRpcClient, "_client" | "url">;
    ipnsNames: (string | undefined)[];
    unlessKuboHoldsAKey?: boolean;
    log: Logger;
}): Promise<void> {
    const namesToCancel = [...new Set(ipnsNames.map((name) => (name ? ipnsNameToPeerIdString(name) : undefined)))].filter(
        (name): name is string => typeof name === "string"
    );
    if (namesToCancel.length === 0) return;

    if (unlessKuboHoldsAKey) {
        try {
            const keys = await kuboRpcClient._client.key.list({ signal: AbortSignal.timeout(KUBO_NAME_PUBSUB_TIMEOUT_MS) });
            const namesWithKey = new Set(keys.map((key) => ipnsNameToPeerIdString(key.id)));
            if (namesToCancel.some((name) => namesWithKey.has(name))) return;
        } catch (e) {
            log.error(
                "cancelKuboIpnsPubsubSubscriptions: Failed to list the keys of kubo",
                kuboRpcClient.url,
                "so no IPNS pubsub subscription is cancelled",
                e
            );
            return;
        }
    }

    for (const name of namesToCancel)
        try {
            await kuboRpcClient._client.name.pubsub.cancel(name, { signal: AbortSignal.timeout(KUBO_NAME_PUBSUB_TIMEOUT_MS) });
        } catch (e) {
            // Expected on a daemon started without --enable-namesys-pubsub, which has no such subscriptions. Kubo
            // also refuses while it has a resolve of the name in progress, which then is another process following it.
            log.trace(
                "cancelKuboIpnsPubsubSubscriptions: Failed to cancel the IPNS pubsub subscription of",
                name,
                "on kubo",
                kuboRpcClient.url,
                e
            );
        }
}
