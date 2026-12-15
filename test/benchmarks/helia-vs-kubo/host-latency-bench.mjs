// Publish latency, update latency and serving, for a community host on Kubo vs one on Helia (issue #708, benchmarks
// 3, 4 and 5). The host is this process: a PKC with its own Kubo daemon (BENCH_HOST=kubo, started here like
// idle-communities-bench does) or with its own libp2p-js node (BENCH_HOST=helia). Readers are other processes
// (host-latency-reader.mjs), each a PKC with its own libp2p-js node, the same for both hosts, finding the host only
// through one local MockHttpRouter that verifies provider records as pkc-http-router does.
//
//   publish   BENCH_READERS readers publish BENCH_POSTS_PER_READER posts each, all at once, round robin over the
//             communities: publish() -> challengeverification (publish latency under load, benchmark 3)
//   update    one reader publishes BENCH_UPDATE_POSTS posts one after the other, and for each waits from its
//             challengeverification to the first CommentUpdate newer than the one the verification carried (update
//             latency, benchmark 4). One at a time: a post that misses the host's current cycle gets its CommentUpdate
//             in a later record, which a libp2p-js reader learns of only by gossip push, and with concurrent readers
//             that push was lost with both hosts alike (a reader bug, not a difference between the hosts)
//   serve     BENCH_SERVE_READERS readers on fresh nodes, all at once, BENCH_SERVE_ROUNDS times: load every community
//             and the CommentUpdates of up to BENCH_SERVE_POSTS of its posts (benchmark 5)
// Host CPU (this process + the Kubo daemon) and peak RSS are read per phase.
//
// NOT part of any CI glob. Needs dist/ built and nothing on the bench ports; the test server must be stopped:
//
//   BENCH_HOST=helia node test/benchmarks/helia-vs-kubo/host-latency-bench.mjs
//
// Env: BENCH_COMMUNITIES (5), BENCH_READERS (4), BENCH_POSTS_PER_READER (25), BENCH_SERVE_READERS (4),
// BENCH_SERVE_ROUNDS (3), BENCH_SERVE_POSTS (20), BENCH_API_PORT (5311), BENCH_SWARM_PORT (4311), BENCH_GATEWAY_PORT
// (8391), BENCH_OUT (.tmp/708-bench/latency-<host>.json). For debugging: BENCH_PUBLISH_WITH_UPDATE=1 makes the
// concurrent publish phase wait for updates too (the case that found #712), BENCH_READER_DEBUG sets the readers' DEBUG,
// and BENCH_READER_LOG_DIR writes each reader's stderr to a file of its own

import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { path as kuboBinaryPath } from "@pkcprotocol/kubo";
import PKC from "../../../dist/node/index.js";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import { procCpuMs, procRssMb, median, percentile } from "./common.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = (name, fallback) => process.env[name] ?? fallback;
const host = env("BENCH_HOST", "");
if (!["kubo", "helia"].includes(host)) throw new Error("BENCH_HOST is kubo or helia");
const communityCount = Number(env("BENCH_COMMUNITIES", 5));
const readerCount = Number(env("BENCH_READERS", 4));
const postsPerReader = Number(env("BENCH_POSTS_PER_READER", 25));
const serveReaders = Number(env("BENCH_SERVE_READERS", 4));
const serveRounds = Number(env("BENCH_SERVE_ROUNDS", 3));
const servePosts = Number(env("BENCH_SERVE_POSTS", 20));
const updatePosts = Number(env("BENCH_UPDATE_POSTS", 20));
const apiPort = Number(env("BENCH_API_PORT", 5311));
const swarmPort = Number(env("BENCH_SWARM_PORT", 4311));
const gatewayPort = Number(env("BENCH_GATEWAY_PORT", 8391));
const runDir = path.resolve(`.tmp/708-bench/latency-${host}`);
const outPath = env("BENCH_OUT", `.tmp/708-bench/latency-${host}.json`);
fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(runDir, { recursive: true });

const router = new MockHttpRouter({ verifySignatures: true });
await router.start();

// ---- The host ----
let daemon;
if (host === "kubo") {
    const ipfs = kuboBinaryPath();
    const kuboDir = path.join(runDir, "kubo");
    const kuboEnv = { ...process.env, IPFS_PATH: kuboDir, IPFS_TELEMETRY: "off" };
    execFileSync(ipfs, ["init"], { env: kuboEnv, stdio: "pipe" });
    const configPath = path.join(kuboDir, "config");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    config.Addresses = {
        ...config.Addresses,
        API: `/ip4/127.0.0.1/tcp/${apiPort}`,
        Gateway: `/ip4/127.0.0.1/tcp/${gatewayPort}`,
        Swarm: [`/ip4/127.0.0.1/tcp/${swarmPort}`]
    };
    config.Bootstrap = [];
    config.Discovery = { MDNS: { Enabled: false } };
    config.AutoConf = { Enabled: false };
    config.DNS = { ...(config.DNS ?? {}), Resolvers: {} };
    config.Ipns = { ...(config.Ipns ?? {}), DelegatedPublishers: [] };
    // What setupKuboHttpRouters sets, written before the daemon starts instead of applied with a restart
    config.Routing = {
        Type: "custom",
        AcceleratedDHTClient: false,
        Methods: {
            "find-providers": { RouterName: "HttpRoutersParallel" },
            provide: { RouterName: "HttpRoutersParallel" },
            "find-peers": { RouterName: "HttpRouterNotSupported" },
            "get-ipns": { RouterName: "HttpRouterNotSupported" },
            "put-ipns": { RouterName: "HttpRouterNotSupported" }
        },
        Routers: {
            HttpRoutersParallel: {
                Type: "parallel",
                Parameters: { Routers: [{ RouterName: "HttpRouter1", IgnoreErrors: true, Timeout: "10s" }] }
            },
            HttpRouter1: { Type: "http", Parameters: { Endpoint: router.url } },
            HttpRouterNotSupported: { Type: "http", Parameters: { Endpoint: "http://kubohttprouternotsupported" } }
        }
    };
    config.Provide = { ...(config.Provide ?? {}), DHT: { ...(config.Provide?.DHT ?? {}), SweepEnabled: false } };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    daemon = spawn(ipfs, ["daemon", "--enable-pubsub-experiment", "--enable-namesys-pubsub"], {
        env: kuboEnv,
        stdio: ["ignore", "pipe", "pipe"]
    });
    await new Promise((resolve, reject) => {
        daemon.stdout.on("data", (chunk) => chunk.toString().includes("Daemon is ready") && resolve());
        daemon.stderr.on("data", () => {});
        daemon.on("exit", () => reject(new Error("The Kubo daemon exited before it was ready")));
    });
}
const kuboUrl = `http://127.0.0.1:${apiPort}/api/v0`;
const pkc = await PKC(
    host === "helia"
        ? {
              kuboRpcClientsOptions: [],
              pubsubKuboRpcClientsOptions: [],
              libp2pJsClientsOptions: [
                  {
                      key: "host-latency-bench",
                      libp2pOptions: {
                          connectionGater: { denyDialMultiaddr: async () => false },
                          addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] }
                      }
                  }
              ],
              httpRoutersOptions: [router.url],
              dataPath: path.join(runDir, "pkc")
          }
        : {
              kuboRpcClientsOptions: [kuboUrl],
              pubsubKuboRpcClientsOptions: [kuboUrl],
              httpRoutersOptions: [],
              dataPath: path.join(runDir, "pkc")
          }
);
pkc.on("error", (error) => console.error("pkc error", error?.message));

// ---- Measuring the host ----
const hostCpuMs = () => {
    const usage = process.cpuUsage();
    return (usage.user + usage.system) / 1000 + (daemon ? procCpuMs(daemon.pid) : 0);
};
const hostRssMb = () => procRssMb(process.pid) + (daemon ? procRssMb(daemon.pid) : 0);
async function measured(fn) {
    let peakRssMb = hostRssMb();
    const sampler = setInterval(() => (peakRssMb = Math.max(peakRssMb, hostRssMb())), 200);
    const cpu0 = hostCpuMs();
    const t0 = performance.now();
    const result = await fn();
    const wallMs = performance.now() - t0;
    clearInterval(sampler);
    return {
        result,
        wallMs,
        hostCpuMs: hostCpuMs() - cpu0,
        hostCores: (hostCpuMs() - cpu0) / wallMs,
        hostPeakRssMb: Math.max(peakRssMb, hostRssMb())
    };
}

// ---- Readers ----
function spawnReader() {
    // BENCH_READER_LOG_DIR: each reader's stderr (its DEBUG output) in a file of its own
    const readerIndex = (spawnReader.count = (spawnReader.count ?? 0) + 1);
    const readerLogDir = process.env.BENCH_READER_LOG_DIR;
    if (readerLogDir) fs.mkdirSync(readerLogDir, { recursive: true });
    const child = spawn(process.execPath, [path.join(here, "host-latency-reader.mjs")], {
        env: {
            ...process.env,
            BENCH_ROUTER: router.url,
            ...(process.env.BENCH_READER_DEBUG ? { DEBUG: process.env.BENCH_READER_DEBUG } : {})
        },
        stdio: ["pipe", "pipe", readerLogDir ? fs.openSync(path.join(readerLogDir, `reader-${readerIndex}.log`), "w") : "inherit"]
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
            waiters.shift()?.(JSON.parse(line));
        }
    });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    const next = () => new Promise((resolve) => waiters.push(resolve));
    const ready = next();
    return {
        ready,
        exited,
        request: (message) => {
            const reply = next();
            child.stdin.write(JSON.stringify(message) + "\n");
            return reply;
        },
        stop: () => (child.stdin.write(JSON.stringify({ cmd: "stop" }) + "\n"), exited)
    };
}
const stats = (values) =>
    values.length === 0
        ? { n: 0 }
        : {
              n: values.length,
              p50: Math.round(median(values)),
              p95: Math.round(percentile(values, 0.95)),
              max: Math.round(Math.max(...values))
          };

const report = {
    host,
    communityCount,
    readerCount,
    postsPerReader,
    serveReaders,
    serveRounds,
    servePosts,
    loadAverage1m: (await import("node:os")).loadavg()[0]
};
try {
    // ---- Communities ----
    const setup = await measured(async () => {
        const communities = [];
        for (let i = 0; i < communityCount; i++) {
            const community = await pkc.createCommunity({ title: `bench community ${i}` });
            await community.edit({ settings: { challenges: [] } });
            await community.start();
            communities.push(community);
        }
        await Promise.all(
            communities.map(
                (community) =>
                    new Promise((resolve) => {
                        if (typeof community.updatedAt === "number") return resolve();
                        const listener = () =>
                            typeof community.updatedAt === "number" && (community.removeListener("update", listener), resolve());
                        community.on("update", listener);
                    })
            )
        );
        return communities;
    });
    const communities = setup.result;
    const addresses = communities.map((community) => community.address);
    report.setup = {
        wallMs: Math.round(setup.wallMs),
        hostCpuMs: Math.round(setup.hostCpuMs),
        hostPeakRssMb: Math.round(setup.hostPeakRssMb)
    };
    console.log(JSON.stringify({ phase: "setup", ...report.setup }));

    // ---- Publish and update latency ----
    const readers = Array.from({ length: readerCount }, spawnReader);
    await Promise.all(readers.map((reader) => reader.ready));
    const publish = await measured(() =>
        Promise.all(
            readers.map((reader) =>
                reader.request({
                    cmd: "publish",
                    communities: addresses,
                    count: postsPerReader,
                    withUpdate: process.env.BENCH_PUBLISH_WITH_UPDATE === "1"
                })
            )
        )
    );
    await Promise.all(readers.map((reader) => reader.stop()));
    const publishResults = publish.result.flatMap((reply) => reply.results ?? []);
    const readerErrors = publish.result.filter((reply) => reply.error).map((reply) => reply.error.split("\n")[0]);
    report.publish = {
        wallMs: Math.round(publish.wallMs),
        hostCpuMs: Math.round(publish.hostCpuMs),
        hostCores: Number(publish.hostCores.toFixed(2)),
        hostPeakRssMb: Math.round(publish.hostPeakRssMb),
        publishLatencyMs: stats(publishResults.filter((r) => r.verifiedMs !== undefined && !r.error).map((r) => r.verifiedMs)),
        failed: publishResults.filter((r) => r.error).length,
        readerErrors
    };
    console.log(JSON.stringify({ phase: "publish", ...report.publish }));

    // ---- Update latency ----
    const updateReader = spawnReader();
    await updateReader.ready;
    const update = await measured(() =>
        updateReader.request({ cmd: "publish", communities: addresses, count: updatePosts, withUpdate: true })
    );
    await updateReader.stop();
    const updateResults = update.result.results ?? [];
    report.update = {
        wallMs: Math.round(update.wallMs),
        hostCpuMs: Math.round(update.hostCpuMs),
        hostPeakRssMb: Math.round(update.hostPeakRssMb),
        updateLatencyMs: stats(updateResults.filter((r) => r.updateMs !== undefined).map((r) => r.updateMs)),
        failed: updateResults.filter((r) => r.error).length,
        readerErrors: update.result.error ? [update.result.error.split("\n")[0]] : []
    };
    console.log(JSON.stringify({ phase: "update", ...report.update }));

    // ---- Serving ----
    report.serve = [];
    for (let round = 0; round < serveRounds; round++) {
        const serveReadersList = Array.from({ length: serveReaders }, spawnReader);
        await Promise.all(serveReadersList.map((reader) => reader.ready));
        const serve = await measured(() =>
            Promise.all(
                serveReadersList.map((reader) => reader.request({ cmd: "serve", communities: addresses, postsPerCommunity: servePosts }))
            )
        );
        await Promise.all(serveReadersList.map((reader) => reader.stop()));
        const results = serve.result.flatMap((reply) => reply.results ?? []);
        const row = {
            round,
            wallMs: Math.round(serve.wallMs),
            hostCpuMs: Math.round(serve.hostCpuMs),
            hostCores: Number(serve.hostCores.toFixed(2)),
            hostPeakRssMb: Math.round(serve.hostPeakRssMb),
            communityLoadMs: stats(results.map((r) => r.loadMs)),
            postsUpdatesMs: stats(results.map((r) => r.postsMs)),
            postsLoaded: results.reduce((sum, r) => sum + r.posts, 0),
            readerErrors: serve.result.filter((reply) => reply.error).map((reply) => reply.error.split("\n")[0])
        };
        report.serve.push(row);
        console.log(JSON.stringify({ phase: "serve", ...row }));
    }
    report.providerRequests = {
        accepted: router.acceptedProviderPublishCount,
        refused: router.rejectedProviderPublishCount,
        lookups: router.providerGetCount
    };
    for (const community of communities) await community.stop();
} finally {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`Report written to ${outPath}`);
    await pkc.destroy().catch((error) => console.error("destroy", error?.message));
    daemon?.kill("SIGTERM");
    await router.destroy().catch(() => undefined);
}
process.exit(0);
