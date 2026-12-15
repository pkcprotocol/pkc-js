// Shared pieces of the helia-vs-kubo serving benchmarks: a minimal Helia node (TCP + Noise + Yamux, identify,
// bitswap, optional gossipsub; no DHT, no routers, no discovery), the deterministic content both servers hold,
// and /proc readers for CPU and RSS.

import fs from "node:fs";
import { createHeliaLight } from "helia";
import { withLibp2pLight } from "@helia/libp2p";
import { withBitswap } from "@helia/bitswap";
import { tcp } from "@libp2p/tcp";
import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@libp2p/yamux";
import { identify } from "@libp2p/identify";
import { gossipsub } from "@libp2p/gossipsub";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { MemoryBlockstore } from "blockstore-core";
import { MemoryDatastore } from "datastore-core";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";

export async function makeHeliaNode({ listenPort, blockstore = new MemoryBlockstore(), withPubsub = false } = {}) {
    const helia = withBitswap(
        withLibp2pLight(createHeliaLight({ blockstore, datastore: new MemoryDatastore(), routers: [] }), {
            privateKey: await generateKeyPair("Ed25519"),
            addresses: { listen: listenPort === undefined ? [] : [`/ip4/127.0.0.1/tcp/${listenPort}`] },
            transports: [tcp()],
            connectionEncrypters: [noise()],
            streamMuxers: [yamux()],
            peerDiscovery: [],
            connectionManager: { maxConnections: 10_000, maxIncomingPendingConnections: 1_000, inboundConnectionThreshold: 10_000 },
            connectionMonitor: { enabled: false },
            services: {
                identify: identify(),
                ...(withPubsub
                    ? {
                          pubsub: gossipsub({
                              allowPublishToZeroTopicPeers: true,
                              emitSelf: false,
                              // Every bench peer is 127.0.0.1: with the default weight (-5 x (peers on one IP - 10)^2, graylisted
                              // below -80) the 14th peer from one IP gets all its messages ignored. Kubo scores no peers.
                              scoreParams: { IPColocationFactorWeight: 0 }
                          })
                      }
                    : {})
            }
        })
    );
    await helia.start();
    return helia;
}

// Content a community host serves: pages (50KB) and CommentUpdate-sized blocks (2KB). Deterministic so the
// helia server process and the orchestrator (which loads kubo) hold the very same CIDs.
export const contentSpec = { pages: 200, pageBytes: 50_000, small: 2000, smallBytes: 2000 };

export async function* generateContent(spec = contentSpec) {
    const make = async (label, index, size) => {
        const bytes = new Uint8Array(size);
        const seed = new TextEncoder().encode(`helia-vs-kubo ${label} ${index}`);
        bytes.set(seed);
        let state = index * 2654435761 + size;
        for (let i = seed.length; i < size; i++) {
            state = (state * 1103515245 + 12345) >>> 0;
            bytes[i] = state >>> 24;
        }
        return { cid: CID.createV1(raw.code, await sha256.digest(bytes)), bytes };
    };
    for (let i = 0; i < spec.pages; i++) yield await make("page", i, spec.pageBytes);
    for (let i = 0; i < spec.small; i++) yield await make("small", i, spec.smallBytes);
}

const clockTicks = 100;
export const procCpuMs = (pid) => {
    const fields = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return ((Number(fields[11]) + Number(fields[12])) / clockTicks) * 1000;
};
export const procRssMb = (pid) => {
    const line = fs
        .readFileSync(`/proc/${pid}/status`, "utf8")
        .split("\n")
        .find((l) => l.startsWith("VmRSS:"));
    return Number(line.split(/\s+/)[1]) / 1024;
};
export const procThreads = (pid) =>
    Number(
        fs
            .readFileSync(`/proc/${pid}/status`, "utf8")
            .split("\n")
            .find((l) => l.startsWith("Threads:"))
            .split(/\s+/)[1]
    );

export const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
export const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];

// Line-oriented JSON messages over stdio between the orchestrator and its child processes
export function onStdinMessages(handler) {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line.trim()) handler(JSON.parse(line));
        }
    });
}
export const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
