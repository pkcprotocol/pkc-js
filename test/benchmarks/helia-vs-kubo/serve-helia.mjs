// The Helia server of the serving benchmarks, in its own process so its CPU and RSS can be read from /proc the same
// way as kubo's. Loads the shared content, listens on BENCH_LISTEN_PORT, prints {peerId, multiaddr}, and with
// BENCH_TOPICS=<n> subscribes to n gossipsub topics (a host of n communities). Stops on {"cmd":"stop"}.

import { makeHeliaNode, generateContent, onStdinMessages, send } from "./common.mjs";
import { FsBlockstore } from "blockstore-fs";
import fs from "node:fs";

const port = Number(process.env.BENCH_LISTEN_PORT);
const topics = Number(process.env.BENCH_TOPICS || 0);
const blockDir = process.env.BENCH_BLOCK_DIR;
fs.rmSync(blockDir, { recursive: true, force: true });
const blockstore = new FsBlockstore(blockDir);
await blockstore.open();
const helia = await makeHeliaNode({ listenPort: port, blockstore, withPubsub: topics > 0 });
for await (const { cid, bytes } of generateContent()) await helia.blockstore.put(cid, bytes);
let received = 0;
if (topics > 0) {
    helia.libp2p.services.pubsub.addEventListener("message", () => received++);
    if (process.env.BENCH_DEBUG)
        setInterval(
            () =>
                console.error(
                    "server received",
                    received,
                    "peers",
                    helia.libp2p.services.pubsub.getPeers().length,
                    "subs t0",
                    helia.libp2p.services.pubsub.getSubscribers("bench-topic-0").length,
                    "mesh t0",
                    helia.libp2p.services.pubsub.getMeshPeers?.("bench-topic-0")?.length
                ),
            2000
        ).unref();
    for (let i = 0; i < topics; i++) helia.libp2p.services.pubsub.subscribe(`bench-topic-${i}`);
}
send({ ready: true, peerId: helia.libp2p.peerId.toString(), multiaddr: `/ip4/127.0.0.1/tcp/${port}/p2p/${helia.libp2p.peerId}` });
onStdinMessages(async (message) => {
    if (message.cmd === "stats") {
        if (message.gc && globalThis.gc) globalThis.gc();
        const memory = process.memoryUsage();
        send({
            stats: true,
            connections: helia.libp2p.getConnections().length,
            received,
            heapUsedMb: memory.heapUsed / 2 ** 20,
            rssMb: memory.rss / 2 ** 20
        });
    }
    if (message.cmd === "stop") {
        await helia.stop();
        process.exit(0);
    }
});
