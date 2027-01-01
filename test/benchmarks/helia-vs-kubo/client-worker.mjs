// A process holding BENCH_NODES Helia client nodes, each connected to the server at BENCH_SERVER. Commands on stdin:
//   {"cmd":"fetch","cids":[...],"concurrency":16}  every node fetches every cid over bitswap (fresh memory blockstore)
//   {"cmd":"publish","topics":[...],"perNode":n,"bytes":b}  every node publishes n messages spread over the topics
//   {"cmd":"stop"}
// Replies with one JSON line per command.

import { makeHeliaNode, onStdinMessages, send } from "./common.mjs";
import { multiaddr } from "@multiformats/multiaddr";
import { CID } from "multiformats/cid";

const server = multiaddr(process.env.BENCH_SERVER);
const nodeCount = Number(process.env.BENCH_NODES);
const subscribeTopics = (process.env.BENCH_SUBSCRIBE_TOPICS || "").split(",").filter(Boolean);
const withPubsub = subscribeTopics.length > 0;

const nodes = [];
for (let i = 0; i < nodeCount; i++) {
    const node = await makeHeliaNode({ withPubsub });
    await node.libp2p.dial(server);
    for (const topic of subscribeTopics) node.libp2p.services.pubsub.subscribe(topic);
    nodes.push(node);
}
send({ ready: true, nodes: nodes.length });

const drain = async (result) => {
    if (result && typeof result[Symbol.asyncIterator] === "function") for await (const chunk of result) void chunk;
    else await result;
};

onStdinMessages(async (message) => {
    if (message.cmd === "fetch") {
        const cids = message.cids.map((c) => CID.parse(c));
        const perNodeMs = await Promise.all(
            nodes.map(async (node) => {
                const t0 = performance.now();
                let next = 0;
                await Promise.all(
                    Array.from({ length: message.concurrency }, async () => {
                        while (next < cids.length) {
                            const cid = cids[next++];
                            await drain(node.blockstore.get(cid, { signal: AbortSignal.timeout(120_000) }));
                        }
                    })
                );
                return performance.now() - t0;
            })
        );
        send({ fetched: true, perNodeMs });
    }
    if (message.cmd === "publish") {
        const payload = new Uint8Array(message.bytes);
        let published = 0;
        let failed = 0;
        let recipients = 0;
        await Promise.all(
            nodes.map(async (node, nodeIndex) => {
                for (let i = 0; i < message.perNode; i++) {
                    const topic = message.topics[(nodeIndex + i) % message.topics.length];
                    payload[0] = i & 0xff;
                    payload[1] = nodeIndex & 0xff;
                    try {
                        recipients += (await node.libp2p.services.pubsub.publish(topic, payload.slice())).recipients.length;
                        published++;
                    } catch {
                        failed++;
                    }
                    if (message.intervalMs) await new Promise((r) => setTimeout(r, message.intervalMs));
                }
            })
        );
        send({ published, failed, recipients });
    }
    if (message.cmd === "stop") {
        await Promise.all(nodes.map((n) => n.stop()));
        process.exit(0);
    }
});
