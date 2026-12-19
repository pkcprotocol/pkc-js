// What a full reprovide costs a Helia host (issue #708): every block the node owns announced to the routers, as
// Kubo's reprovider does every 22h. Fills a host's owned blockstore with BENCH_BLOCKS blocks (default 67,658, what the
// large-board e2e's 62k-comment board holds), then times one full reprovide against a local verifying router, with
// the event loop's delay sampled during it (what a publish cycle running meanwhile would feel).
//
// NOT part of any CI glob. Needs dist/ built:
//
//   node test/benchmarks/helia-vs-kubo/reprovide-bench.mjs
import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";
import PKC from "../../../dist/node/index.js";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import { reprovideOwnedBlocks } from "../../../dist/node/runtime/node/community/ipfs-backend/helia-backend.js";

const blockCount = Number(process.env.BENCH_BLOCKS || 67_658);
const blockBytes = Number(process.env.BENCH_BLOCK_BYTES || 1_000);
const dataPath = path.resolve(".tmp/reprovide-bench");
fs.rmSync(dataPath, { recursive: true, force: true });

const router = new MockHttpRouter({ verifySignatures: true });
await router.start();
const pkc = await PKC({
    kuboRpcClientsOptions: [],
    pubsubKuboRpcClientsOptions: [],
    libp2pJsClientsOptions: [{ key: "reprovide-bench", libp2pOptions: { addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] } } }],
    httpRoutersOptions: [router.url],
    dataPath
});
const community = await pkc.createCommunity({ title: "reprovide bench" });
const host = Object.values(pkc.clients.libp2pJsClients)[0]._host;

const fillStartedAt = performance.now();
for (let i = 0; i < blockCount; i++) {
    const bytes = new Uint8Array(blockBytes);
    bytes.set(new TextEncoder().encode(`reprovide bench block ${i}`));
    const cid = CID.createV1(raw.code, await sha256.digest(bytes));
    await host.blockstore.putOwned(cid, bytes);
    host.storage.owned.hold({ owner: "bench", cid });
}
const fillMs = Math.round(performance.now() - fillStartedAt);

const loopDelay = monitorEventLoopDelay({ resolution: 10 });
const rssBefore = process.memoryUsage().rss;
let rssPeak = rssBefore;
const rssSampler = setInterval(() => (rssPeak = Math.max(rssPeak, process.memoryUsage().rss)), 100);
loopDelay.enable();
const result = await reprovideOwnedBlocks({ community });
loopDelay.disable();
clearInterval(rssSampler);

const row = {
    blocks: blockCount,
    fillMs,
    ...result,
    requestsAccepted: router.acceptedProviderPublishCount,
    loopDelayMs: {
        p50: Math.round(loopDelay.percentile(50) / 1e6),
        p99: Math.round(loopDelay.percentile(99) / 1e6),
        max: Math.round(loopDelay.max / 1e6)
    },
    rssGrowthMb: Math.round((rssPeak - rssBefore) / 2 ** 20)
};
console.log(JSON.stringify(row));
await pkc.destroy();
await router.destroy();
fs.rmSync(dataPath, { recursive: true, force: true });
process.exit(0);
