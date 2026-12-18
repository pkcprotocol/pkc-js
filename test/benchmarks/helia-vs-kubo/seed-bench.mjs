// Seeding to many readers at once: a community host on Kubo vs one on Helia (issue #708). The host is this process: a
// PKC with its own Kubo daemon (BENCH_HOST=kubo) or with its own libp2p-js node (BENCH_HOST=helia), hosting one
// community of BENCH_POSTS posts, published through the challenge exchange. Then, for each count in BENCH_READERS,
// that many readers at once, each a PKC with its own libp2p-js node and an empty cache (BENCH_READERS_PER_PROCESS to a
// process, seed-reader.mjs), load the community and the first BENCH_LOAD_POSTS posts of its first page with their
// CommentUpdates, so everything comes from the host. One local MockHttpRouter that verifies records as pkc-http-router
// does is the only way the readers find the host.
//
// With BENCH_BROWSER_READERS, then the same from that many Chromium pages at once, each a PKC of pkc-js's browser build with a
// node and an empty cache of its own, which reach the host over WebSocket Secure (browser-readers.mjs). Afterwards each
// publishes a post, one after the other.
//
// Per count: the time until the last reader is done, per-reader time p50/p95, readers that failed, and the host's CPU
// (this process + the Kubo daemon) and peak RSS over it.
//
// NOT part of any CI glob. Needs dist/ built and nothing on the bench ports; run with the test server stopped:
//
//   BENCH_HOST=helia node test/benchmarks/helia-vs-kubo/seed-bench.mjs
//
// Env: BENCH_POSTS (100), BENCH_READERS (10,50,100), BENCH_READERS_PER_PROCESS (10), BENCH_LOAD_POSTS (50),
// BENCH_BROWSER_READERS (none, e.g. 1,5,10), BENCH_WSS_PORT (4443), BENCH_KUBO_WS_PORT (4322, what the TLS proxy forwards to),
// BENCH_API_PORT (5321), BENCH_SWARM_PORT (4321), BENCH_GATEWAY_PORT (8401), BENCH_OUT (.tmp/708-bench/seed-<host>.json)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { path as kuboBinaryPath } from "@pkcprotocol/kubo";
import PKC from "../../../dist/node/index.js";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";
import { tcp } from "@libp2p/tcp";
import { webSockets } from "@libp2p/websockets";
import { procCpuMs, procRssMb, median, percentile } from "./common.mjs";
import { hostName, makeCertificate, startBrowserReaders, startTlsProxy } from "./browser-readers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = (name, fallback) => process.env[name] ?? fallback;
const host = env("BENCH_HOST", "");
if (!["kubo", "helia"].includes(host)) throw new Error("BENCH_HOST is kubo or helia");
const postCount = Number(env("BENCH_POSTS", 100));
const readerCounts = env("BENCH_READERS", "10,50,100").split(",").map(Number);
const readersPerProcess = Number(env("BENCH_READERS_PER_PROCESS", 10));
const loadPosts = Number(env("BENCH_LOAD_POSTS", 50));
const browserReaderCounts = env("BENCH_BROWSER_READERS", "").split(",").filter(Boolean).map(Number);
const wssPort = Number(env("BENCH_WSS_PORT", 4443));
const kuboWsPort = Number(env("BENCH_KUBO_WS_PORT", 4322));
const wssAddr = `/dns4/${hostName}/tcp/${wssPort}/tls/ws`;
const apiPort = Number(env("BENCH_API_PORT", 5321));
const swarmPort = Number(env("BENCH_SWARM_PORT", 4321));
const gatewayPort = Number(env("BENCH_GATEWAY_PORT", 8401));
const runDir = path.resolve(`.tmp/708-bench/seed-${host}`);
const outPath = env("BENCH_OUT", `.tmp/708-bench/seed-${host}.json`);
fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(runDir, { recursive: true });

const router = new MockHttpRouter({ verifySignatures: true });
await router.start();

// ---- The host ----
const certificate = browserReaderCounts.length > 0 ? await makeCertificate(runDir) : undefined;
let daemon;
let tlsProxy;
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
        Swarm: [`/ip4/127.0.0.1/tcp/${swarmPort}`, ...(certificate ? [`/ip4/127.0.0.1/tcp/${kuboWsPort}/ws`] : [])],
        ...(certificate ? { AppendAnnounce: [wssAddr] } : {})
    };
    config.AutoTLS = { Enabled: false };
    config.Bootstrap = [];
    config.Discovery = { MDNS: { Enabled: false } };
    config.AutoConf = { Enabled: false };
    config.DNS = { ...(config.DNS ?? {}), Resolvers: {} };
    config.Ipns = { ...(config.Ipns ?? {}), DelegatedPublishers: [] };
    // Many readers connect at once: Kubo's default connection manager would trim them mid-run
    config.Swarm = { ...(config.Swarm ?? {}), ConnMgr: { Type: "basic", LowWater: 5000, HighWater: 8000, GracePeriod: "10m" } };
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
    if (certificate) tlsProxy = await startTlsProxy({ ...certificate, port: wssPort, targetPort: kuboWsPort });
}
const kuboUrl = `http://127.0.0.1:${apiPort}/api/v0`;
const pkc = await PKC(
    host === "helia"
        ? {
              kuboRpcClientsOptions: [],
              pubsubKuboRpcClientsOptions: [],
              libp2pJsClientsOptions: [
                  {
                      key: "seed-bench",
                      libp2pOptions: {
                          connectionGater: { denyDialMultiaddr: async () => false },
                          // For browsers, the same listener AutoTLS gives its certificate to, with the bench's. Once a node has a
                          // public address (the bench's name counts as one) it announces no loopback ones, so the Node readers get
                          // a name for theirs too
                          addresses: certificate
                              ? {
                                    listen: [`/ip4/127.0.0.1/tcp/${swarmPort}`, `/ip4/127.0.0.1/tcp/${wssPort}/tls/ws`],
                                    appendAnnounce: [`/dns4/localhost/tcp/${swarmPort}`, wssAddr]
                                }
                              : { listen: ["/ip4/127.0.0.1/tcp/0"] },
                          ...(certificate
                              ? { transports: [tcp(), webSockets({ https: { cert: certificate.cert, key: certificate.key } })] }
                              : {}),
                          connectionManager: {
                              maxConnections: 10_000,
                              maxIncomingPendingConnections: 1_000,
                              inboundConnectionThreshold: 10_000
                          }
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

const hostCpuMs = () => {
    const usage = process.cpuUsage();
    return (usage.user + usage.system) / 1000 + (daemon ? procCpuMs(daemon.pid) : 0);
};
const hostRssMb = () => procRssMb(process.pid) + (daemon ? procRssMb(daemon.pid) : 0);

function spawnReaders(count) {
    const child = spawn(process.execPath, [path.join(here, "seed-reader.mjs")], {
        env: { ...process.env, BENCH_ROUTER: router.url, BENCH_READERS_IN_PROCESS: String(count) },
        stdio: ["pipe", "pipe", "inherit"]
    });
    const waiters = []; // { resolve, reject } of each line still awaited, in order
    let ended;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line.startsWith("{")) waiters.shift()?.resolve(JSON.parse(line));
        }
    });
    // A reader that dies answers nothing more: fail what waits for it, or the benchmark would never end
    const end = (reason) => {
        ended ??= new Error(`A reader process ended: ${reason}`);
        for (const waiter of waiters.splice(0)) waiter.reject(ended);
    };
    child.on("error", (error) => end(error.message));
    child.stdin.on("error", (error) => end(error.message));
    const exited = new Promise((resolve) =>
        child.on("exit", (code, signal) => {
            end(`code ${code}, signal ${signal}`);
            resolve();
        })
    );
    const next = () => new Promise((resolve, reject) => (ended ? reject(ended) : waiters.push({ resolve, reject })));
    const ready = next();
    ready.catch(() => {}); // awaited later, by whoever spawned it
    return {
        ready,
        request: (message) => {
            const reply = next();
            if (!ended) child.stdin.write(JSON.stringify(message) + "\n");
            return reply;
        },
        stop: () => {
            if (!ended) child.stdin.write(JSON.stringify({ cmd: "stop" }) + "\n");
            return exited;
        }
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

const report = { host, postCount, loadPosts, readersPerProcess, loadAverage1m: os.loadavg()[0], rounds: [] };
let community;
try {
    // ---- The community and its posts ----
    community = await pkc.createCommunity({ title: "seed bench" });
    await community.edit({ settings: { challenges: [] } });
    await community.start();
    const publishers = Array.from({ length: 4 }, () => spawnReaders(1));
    await Promise.all(publishers.map((p) => p.ready));
    const publishReplies = await Promise.all(
        publishers.map((p, i) =>
            p.request({
                cmd: "publish",
                community: community.address,
                // postCount in all: the first publishers take the remainder
                count: Math.floor(postCount / publishers.length) + (i < postCount % publishers.length ? 1 : 0)
            })
        )
    );
    await Promise.all(publishers.map((p) => p.stop()));
    const published = publishReplies.reduce((sum, reply) => sum + (reply.published ?? 0), 0);
    const publishErrors = publishReplies.map((reply) => reply.error).filter(Boolean);
    if (publishErrors.length > 0 || published !== postCount)
        throw new Error(`Published ${published} of ${postCount} posts: ${publishErrors.join("; ") || "the rest failed the challenge"}`);
    // The posts the readers load are in the record's first page before any reader comes. That page holds what fits in the
    // 1 MiB record, so a BENCH_LOAD_POSTS above it can never be satisfied
    const setupDeadline = Date.now() + 5 * 60 * 1000;
    await new Promise((resolve, reject) => {
        const check = () => {
            const page = community.posts.pages?.hot ?? Object.values(community.posts.pages ?? {})[0];
            if ((page?.comments?.length ?? 0) >= Math.min(published, loadPosts)) resolve();
            else if (Date.now() > setupDeadline)
                reject(
                    new Error(
                        `The first page holds ${page?.comments?.length ?? 0} posts after 5 minutes, not the ${Math.min(published, loadPosts)} the readers load`
                    )
                );
            else setTimeout(check, 500);
        };
        check();
    });
    report.published = published;
    console.log(JSON.stringify({ phase: "setup", published }));

    // ---- Readers ----
    for (const readerCount of readerCounts) {
        const processes = [];
        for (let left = readerCount; left > 0; left -= readersPerProcess) processes.push(spawnReaders(Math.min(readersPerProcess, left)));
        await Promise.all(processes.map((p) => p.ready));
        let peakRssMb = hostRssMb();
        const sampler = setInterval(() => (peakRssMb = Math.max(peakRssMb, hostRssMb())), 200);
        const cpu0 = hostCpuMs();
        const t0 = performance.now();
        const replies = await Promise.all(processes.map((p) => p.request({ cmd: "load", community: community.address, posts: loadPosts })));
        const wallMs = performance.now() - t0;
        const cpuMs = hostCpuMs() - cpu0;
        clearInterval(sampler);
        await Promise.all(processes.map((p) => p.stop()));
        const results = replies.flatMap((reply) => reply.results ?? []);
        const ok = results.filter((r) => !r.error);
        const row = {
            readers: readerCount,
            wallMs: Math.round(wallMs),
            readerTotalMs: stats(ok.map((r) => r.totalMs)),
            communityLoadMs: stats(ok.map((r) => r.communityMs)),
            postsLoaded: ok.reduce((sum, r) => sum + r.posts, 0),
            failed: results.length - ok.length + replies.filter((reply) => reply.error).length,
            errors: [...new Set(results.filter((r) => r.error).map((r) => r.error.split("\n")[0]))].slice(0, 3),
            hostCpuMs: Math.round(cpuMs),
            hostCores: Number((cpuMs / wallMs).toFixed(2)),
            hostPeakRssMb: Math.round(Math.max(peakRssMb, hostRssMb()))
        };
        report.rounds.push(row);
        console.log(JSON.stringify(row));
    }
    // ---- Browser readers ----
    const browserReaders = browserReaderCounts.length > 0 ? await startBrowserReaders({ routerUrl: router.url }) : undefined;
    try {
        for (const readerCount of browserReaderCounts) {
            const readers = await browserReaders.open(readerCount);
            const [cpu0, proxyCpu0, t0] = [hostCpuMs(), tlsProxy?.cpuMs() ?? 0, performance.now()];
            const results = await readers.load({ address: community.address, posts: loadPosts });
            const wallMs = performance.now() - t0;
            const [cpuMs, proxyCpuMs] = [hostCpuMs() - cpu0, (tlsProxy?.cpuMs() ?? 0) - proxyCpu0];
            const ok = results.filter((r) => !r.error);
            const published = [];
            for (let i = 0; i < readerCount; i++) published.push((await readers.publish({ address: community.address, only: i }))[0]);
            await readers.close();
            const row = {
                browserReaders: readerCount,
                wallMs: Math.round(wallMs),
                readerTotalMs: stats(ok.map((r) => r.totalMs)),
                communityLoadMs: stats(ok.map((r) => r.communityMs)),
                publishMs: stats(published.filter((r) => !r.error).map((r) => r.publishMs)),
                postsLoaded: ok.reduce((sum, r) => sum + r.posts, 0),
                failed: results.length - ok.length,
                failedPublishes: published.filter((r) => r.error).length,
                errors: [...new Set([...results, ...published].filter((r) => r.error).map((r) => r.error))].slice(0, 3),
                transports: [...new Set(ok.flatMap((r) => r.transports))],
                hostCpuMs: Math.round(cpuMs),
                tlsProxyCpuMs: tlsProxy ? Math.round(proxyCpuMs) : undefined,
                hostPeakRssMb: Math.round(hostRssMb())
            };
            report.rounds.push(row);
            console.log(JSON.stringify(row));
        }
    } finally {
        await browserReaders?.stop();
    }
    report.providerRequests = {
        accepted: router.acceptedProviderPublishCount,
        refused: router.rejectedProviderPublishCount,
        lookups: router.providerGetCount
    };
} finally {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`Report written to ${outPath}`);
    await community?.stop().catch(() => undefined);
    await pkc.destroy().catch((error) => console.error("destroy", error?.message));
    tlsProxy?.stop();
    daemon?.kill("SIGTERM");
    await router.destroy().catch(() => undefined);
}
process.exit(0);
