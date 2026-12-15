// Serving side: a community host answering many peers. The same content (contentSpec in common.mjs) is held by a
// kubo daemon and by a Helia node in its own process; identical Helia client nodes (TCP + Noise + Yamux, bitswap)
// connect straight to the server and:
//   fetch    every client fetches every block over bitswap, all clients at once
//   idle     N clients stay connected and do nothing for BENCH_IDLE_MS
//   pubsub   the server is subscribed to BENCH_TOPICS topics (one per community it hosts); clients publish to them
// Server CPU (utime+stime) and RSS come from /proc for both, so kubo's goroutines on every core count in full.
//
// Not part of any CI glob. Needs a dedicated kubo daemon with a high connection manager watermark (so it does not
// trim the clients mid-test) and its pubsub enabled:
//
//   BENCH_KUBO_URL=http://127.0.0.1:25101/api/v0 BENCH_KUBO_PID=<pid> BENCH_KUBO_SWARM=/ip4/127.0.0.1/tcp/25141 \
//     node test/benchmarks/helia-vs-kubo/serve-bench.mjs
//
// Env: BENCH_BACKENDS (kubo,helia), BENCH_TESTS (fetch,idle,pubsub), BENCH_FETCH_CLIENTS (1,10,50,100),
// BENCH_IDLE_CLIENTS (100,500), BENCH_IDLE_MS (30000), BENCH_TOPICS (100,1000), BENCH_NODES_PER_WORKER (10),
// BENCH_OUT (.tmp/bench/helia-vs-kubo/serve.json)

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { create as createKuboRpcClient } from "@pkcprotocol/kubo-rpc-client";
import { generateContent, procCpuMs, procRssMb, procThreads, median, percentile } from "./common.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = (name, fallback) => process.env[name] || fallback;
const list = (name, fallback) => env(name, fallback).split(",").filter(Boolean);
const kuboUrl = env("BENCH_KUBO_URL", "http://127.0.0.1:25101/api/v0");
const kuboPid = Number(process.env.BENCH_KUBO_PID);
const kuboSwarm = env("BENCH_KUBO_SWARM", "/ip4/127.0.0.1/tcp/25141");
const backends = list("BENCH_BACKENDS", "kubo,helia");
const tests = list("BENCH_TESTS", "fetch,idle,pubsub");
const fetchClients = list("BENCH_FETCH_CLIENTS", "1,10,50,100").map(Number);
const idleClients = list("BENCH_IDLE_CLIENTS", "100,500").map(Number);
const idleMs = Number(env("BENCH_IDLE_MS", 30000));
const topicCounts = list("BENCH_TOPICS", "100,1000").map(Number);
const nodesPerWorker = Number(env("BENCH_NODES_PER_WORKER", 10));
const heliaPort = 25142;
const outPath = env("BENCH_OUT", ".tmp/bench/helia-vs-kubo/serve.json");
const kubo = createKuboRpcClient({ url: kuboUrl });

function spawnChild(script, childEnv, nodeArgs = []) {
    const child = spawn(process.execPath, [...nodeArgs, path.join(here, script)], {
        env: { ...process.env, ...childEnv },
        stdio: ["pipe", "pipe", "inherit"]
    });
    const waiters = [];
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (!line.startsWith("{")) continue;
            const message = JSON.parse(line);
            const waiter = waiters.shift();
            if (waiter) waiter(message);
        }
    });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    return {
        child,
        exited,
        next: () => new Promise((resolve) => waiters.push(resolve)),
        send: (message) => child.stdin.write(JSON.stringify(message) + "\n")
    };
}

// Runs fn while sampling the server's RSS; returns its CPU and peak RSS over the window
async function withServerSampling(pid, fn) {
    let peakRss = procRssMb(pid);
    const timer = setInterval(() => (peakRss = Math.max(peakRss, procRssMb(pid))), 100);
    const cpu0 = procCpuMs(pid);
    const t0 = performance.now();
    const result = await fn();
    const wallMs = performance.now() - t0;
    const cpuMs = procCpuMs(pid) - cpu0;
    clearInterval(timer);
    return { result, wallMs, cpuMs, peakRss: Math.max(peakRss, procRssMb(pid)) };
}

async function startClients({ serverMultiaddr, count, subscribeTopics = [] }) {
    const workers = [];
    for (let remaining = count; remaining > 0; remaining -= nodesPerWorker)
        workers.push(
            spawnChild("client-worker.mjs", {
                BENCH_SERVER: serverMultiaddr,
                BENCH_NODES: String(Math.min(nodesPerWorker, remaining)),
                BENCH_SUBSCRIBE_TOPICS: subscribeTopics.join(",")
            })
        );
    await Promise.all(workers.map((w) => w.next()));
    return workers;
}
const stopClients = async (workers) => {
    for (const w of workers) w.send({ cmd: "stop" });
    await Promise.all(workers.map((w) => w.exited));
};

async function startServer(backend, { topics = 0 } = {}) {
    if (backend === "kubo") {
        const { id } = await kubo.id();
        const subscriptions = [];
        let received = 0;
        for (let i = 0; i < topics; i++) {
            const controller = new AbortController();
            await kubo.pubsub.subscribe(`bench-topic-${i}`, () => received++, { signal: controller.signal });
            subscriptions.push(controller);
        }
        return {
            pid: kuboPid,
            multiaddr: `${kuboSwarm}/p2p/${id}`,
            received: () => received,
            heapMb: async () => undefined,
            stop: async () => {
                for (const controller of subscriptions) controller.abort();
                await new Promise((r) => setTimeout(r, 2000));
            }
        };
    }
    const server = spawnChild(
        "serve-helia.mjs",
        {
            BENCH_LISTEN_PORT: String(heliaPort),
            BENCH_TOPICS: String(topics),
            BENCH_BLOCK_DIR: path.resolve(".tmp/bench/helia-vs-kubo/serve-helia-blocks")
        },
        ["--expose-gc"]
    );
    const ready = await server.next();
    let lastReceived = 0;
    return {
        pid: server.child.pid,
        multiaddr: ready.multiaddr,
        received: async () => {
            server.send({ cmd: "stats" });
            lastReceived = (await server.next()).received;
            return lastReceived;
        },
        // heap after a forced full GC: what the connections really hold, without garbage left by earlier tests
        heapMb: async () => {
            server.send({ cmd: "stats", gc: true });
            return (await server.next()).heapUsedMb;
        },
        stop: async () => {
            server.send({ cmd: "stop" });
            await server.exited;
        }
    };
}

const results = [];
const record = (row) => {
    results.push(row);
    console.log(JSON.stringify(row));
};

const cids = [];
for await (const { cid, bytes } of generateContent()) {
    cids.push(cid.toString());
    if (backends.includes("kubo")) await kubo.block.put(bytes, { format: "raw", pin: false });
}
const totalBytesPerClient = (await import("./common.mjs")).contentSpec;
const mbPerClient =
    (totalBytesPerClient.pages * totalBytesPerClient.pageBytes + totalBytesPerClient.small * totalBytesPerClient.smallBytes) / 1e6;

for (const backend of backends) {
    if (tests.includes("fetch") || tests.includes("idle")) {
        const server = await startServer(backend);
        const baseRss = procRssMb(server.pid);
        if (tests.includes("fetch"))
            for (const count of fetchClients) {
                const workers = await startClients({ serverMultiaddr: server.multiaddr, count });
                const { result, wallMs, cpuMs, peakRss } = await withServerSampling(server.pid, async () => {
                    const replies = workers.map((w) => w.next());
                    for (const w of workers) w.send({ cmd: "fetch", cids, concurrency: 16 });
                    return (await Promise.all(replies)).flatMap((r) => r.perNodeMs);
                });
                await stopClients(workers);
                record({
                    test: "fetch",
                    backend,
                    clients: count,
                    blocksPerClient: cids.length,
                    wallMs: Math.round(wallMs),
                    clientMedianMs: Math.round(median(result)),
                    clientP95Ms: Math.round(percentile(result, 0.95)),
                    aggregateMBps: Number(((mbPerClient * count) / (wallMs / 1000)).toFixed(1)),
                    serverCpuMs: Math.round(cpuMs),
                    serverCpuMsPerMB: Number((cpuMs / (mbPerClient * count)).toFixed(1)),
                    serverCores: Number((cpuMs / wallMs).toFixed(2)),
                    serverPeakRssMb: Math.round(peakRss),
                    serverBaseRssMb: Math.round(baseRss),
                    serverThreads: procThreads(server.pid)
                });
            }
        await server.stop();
    }
    if (tests.includes("idle"))
        for (const count of idleClients) {
            // a fresh server per count, so garbage from earlier tests is not counted
            const server = await startServer(backend);
            await new Promise((r) => setTimeout(r, 2000));
            const rssBefore = procRssMb(server.pid);
            const heapBefore = await server.heapMb();
            const workers = await startClients({ serverMultiaddr: server.multiaddr, count });
            await new Promise((r) => setTimeout(r, 3000)); // let identify and bitswap handshakes settle
            const { cpuMs, peakRss } = await withServerSampling(server.pid, () => new Promise((r) => setTimeout(r, idleMs)));
            const rssConnected = procRssMb(server.pid);
            const heapConnected = await server.heapMb();
            await stopClients(workers);
            await server.stop();
            record({
                test: "idle",
                backend,
                clients: count,
                windowMs: idleMs,
                serverCpuMsPerSecond: Number((cpuMs / (idleMs / 1000)).toFixed(1)),
                serverRssBeforeMb: Math.round(rssBefore),
                serverRssConnectedMb: Math.round(rssConnected),
                serverRssPerConnectionKb: Math.round(((rssConnected - rssBefore) * 1024) / count),
                serverHeapPerConnectionKb: heapBefore === undefined ? undefined : Math.round(((heapConnected - heapBefore) * 1024) / count),
                serverPeakRssMb: Math.round(peakRss)
            });
        }
    if (tests.includes("pubsub"))
        for (const topics of topicCounts) {
            const server = await startServer(backend, { topics });
            const rssSubscribed = procRssMb(server.pid);
            // 50 clients, each subscribed to 20 of the server's topics, so every topic has a mesh with the server
            const clientCount = 50;
            const workers = [];
            for (let w = 0; w < clientCount / nodesPerWorker; w++) {
                const subscribeTopics = Array.from({ length: 20 }, (_, i) => `bench-topic-${(w * 20 + i) % topics}`);
                workers.push(...(await startClients({ serverMultiaddr: server.multiaddr, count: nodesPerWorker, subscribeTopics })));
            }
            await new Promise((r) => setTimeout(r, 5000)); // gossipsub meshes form on the next heartbeats
            const idle = await withServerSampling(server.pid, () => new Promise((r) => setTimeout(r, 10_000)));
            const received0 = await server.received();
            const perNode = 40;
            const publish = await withServerSampling(server.pid, async () => {
                const replies = workers.map((w) => w.next());
                workers.forEach((w, index) => {
                    const topicsOfWorker = Array.from({ length: 20 }, (_, i) => `bench-topic-${(index * 20 + i) % topics}`);
                    w.send({ cmd: "publish", topics: topicsOfWorker, perNode, bytes: 2000, intervalMs: 25 });
                });
                const counts = await Promise.all(replies);
                await new Promise((r) => setTimeout(r, 3000)); // delivery to the server
                return {
                    published: counts.reduce((sum, c) => sum + c.published, 0),
                    recipients: counts.reduce((sum, c) => sum + c.recipients, 0)
                };
            });
            const received = (await server.received()) - received0;
            await stopClients(workers);
            await server.stop();
            record({
                test: "pubsub",
                backend,
                topics,
                clients: clientCount,
                serverRssSubscribedMb: Math.round(rssSubscribed),
                idleServerCpuMsPerSecond: Number((idle.cpuMs / 10).toFixed(1)),
                published: publish.result.published,
                publishRecipients: publish.result.recipients,
                receivedByServer: received,
                publishServerCpuMs: Math.round(publish.cpuMs),
                publishWindowMs: Math.round(publish.wallMs),
                serverPeakRssMb: Math.round(Math.max(idle.peakRss, publish.peakRss))
            });
        }
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ results }, null, 2));
console.table(results);
console.log(`Results written to ${outPath}`);
