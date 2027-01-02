// Runs in a browser page (issue #763): a Helia node over WebSockets fetches blocks from the host through the latency
// proxy. Bundled and driven by browser-read.mjs.
import { createHeliaLight } from "helia";
import { withLibp2p } from "@helia/libp2p";
import { withBitswap } from "@helia/bitswap";
import { webSockets } from "@libp2p/websockets";
import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@libp2p/yamux";
import { identify } from "@libp2p/identify";
import { multiaddr } from "@multiformats/multiaddr";
import { CID } from "multiformats/cid";

window.runReader = async ({ hostAddress, cids, samples }) => {
    const helia = withBitswap(
        withLibp2p(createHeliaLight(), {
            addresses: { listen: [] },
            transports: [webSockets()],
            connectionEncrypters: [noise()],
            streamMuxers: [yamux()],
            peerDiscovery: [],
            connectionGater: { denyDialMultiaddr: () => false }, // the host is on loopback
            services: { identify: identify() }
        })
    );
    await helia.start();
    await helia.libp2p.dial(multiaddr(hostAddress));
    let next = 0;
    const get = async () => {
        const got = await helia.blockstore.get(CID.parse(cids[next++]));
        if (got[Symbol.asyncIterator]) for await (const _ of got) void _;
    };
    const median = async (run) => {
        const times = [];
        for (let i = 0; i < samples; i++) {
            const begin = performance.now();
            await run();
            times.push(performance.now() - begin);
        }
        times.sort((a, b) => a - b);
        return Math.round(times[times.length >> 1]);
    };
    await get(); // the first fetch opens the stream
    const results = {
        "one block": await median(get),
        "three blocks in a row": await median(async () => {
            for (let i = 0; i < 3; i++) await get();
        }),
        "ten blocks at once": await median(() => Promise.all(Array.from({ length: 10 }, get)))
    };
    await helia.stop();
    return results;
};
