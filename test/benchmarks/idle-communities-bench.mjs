// What N started, idle communities cost one pkc-js process and its Kubo (issue #576). NOT part of any CI glob;
// run manually with dist/ freshly built. It starts its own isolated Kubo (no bootstrap, no HTTP routers), so the
// test server is not needed:
//
//   node --expose-gc test/benchmarks/idle-communities-bench.mjs profile 100 400 1600
//   node --expose-gc test/benchmarks/idle-communities-bench.mjs board 100 400
//   node --expose-gc test/benchmarks/idle-communities-bench.mjs plain 10000
//
// "profile" is the BSIP-14 author profile (challenge exchange off, owner-only posting, one preloaded "new" sort);
// "board" is createCommunity({ anchor, title }) with defaults; "plain" is createCommunity({ title }): a regular
// community with no anchor, which is what the 100,000 milestone counts (issue #607). Every community is created, has
// its anchor record published (not in "plain") and is started; nothing is ever posted. After BENCH_SETTLE_S the
// process is measured over BENCH_WINDOW_S.
//
// Per count it prints one JSON line:
//   nodeCpuPct           process.cpuUsage() (user + system, all threads) as a percentage of one core
//   nodeCpuPctPerCommunity  the same divided by the count: the number that must not rise with N
//   mainThreadCpuPct     CPU of the main thread alone (Linux only, from /proc): what limits one process
//   mainThreadBusyPct    event-loop utilization of the main thread. It also counts time the loop is not
//                        parked in its poll but burns no CPU, so read it next to mainThreadCpuPct and loopDelayMs
//   loopDelayMs          event-loop delay percentiles (p50 / p99 / max)
//   nodeRssMb, heapUsedMb, kuboRssMb, kuboCpuPct
//   memory               what the RSS of node and of Kubo is made of (see memoryBreakdown below), with the peak
//   recordsPublishedInWindow  communities whose updatedAt moved during the window. Above 0 in a window that
//                        requested no record means the 15 minute republish fell inside it
//
// The report is rewritten after every phase and every BENCH_PROGRESS_EVERY communities, so a run that crashes,
// freezes or is killed for memory leaves what it measured up to there (startProgress shows how far it got and
// whether a community costs more to start the more of them there are).
//
// Env:
//   BENCH_SETTLE_S (45)      seconds to wait after the last start() before measuring
//   BENCH_PUBLISH_WAIT_S (300) seconds past the settle time to wait for every community to have published
//   BENCH_WINDOW_S (120)     measurement window
//   BENCH_CPU_PROFILE (unset) set to 1 to write a V8 .cpuprofile at the largest count, under
//                            .tmp/idle-communities-bench/, readable by cpuprofile-summary.mjs. The profile is taken
//                            in a window of its own, after the measured one and as long: the profiler costs CPU on
//                            the main thread and makes mainThreadBusyPct read several times too high, so a window
//                            that is profiled is not one to take figures from. Its result is kept in the report
//                            under "profiledWindow" (and "profiledRepublishWindow"), to see what the profiler adds
//   BENCH_START_PROFILE (unset) set to 1 to write a V8 .cpuprofile of creating and starting the communities of the
//                            largest count (from the count before it), as <mode>-<count>-start.cpuprofile
//   BENCH_START_CONCURRENCY (4) communities created and started at a time
//   BENCH_REPUBLISH_IN_WINDOW (unset) set to 1 to make every community publish one new record during the window,
//                            spread evenly over it. This is what the 15 minute republish of an unchanged
//                            community costs: at N communities the real rate is N / 900 records a second, and a
//                            window of BENCH_WINDOW_S makes it N / BENCH_WINDOW_S
//   BENCH_REPUBLISH_REAL_RATE (unset) set to 1 to add a second window at the largest count in which communities are
//                            asked for a record at the rate of the 15 minute rule, N / 900 a second. Its CPU next
//                            to the idle window's is what that rule costs a node of this size
//   BENCH_HEAP_PROFILE (unset) set to 1 to sample allocations from before the first community to after the last
//                            window, and write the ones still alive as <mode>-<count>.heapprofile: the JS heap
//                            by the code that allocated it. Read it with heapprofile-summary.mjs
//   BENCH_HEAP_SNAPSHOT (unset) set to 1 to write a V8 heap snapshot after the last window. Only for small counts:
//                            a snapshot is larger than the heap it describes
//   BENCH_KUBO_PPROF (unset) set to 1 to save Kubo's pprof CPU profile of the window at the largest count and, at
//                            the end of it, its heap profile, as kubo-<mode>-<count>-{cpu,heap}.pb.gz, its
//                            goroutines as kubo-<mode>-<count>-goroutine.pb.gz and -goroutine.txt (counts per
//                            stack), and Go's memory statistics as kubo-<mode>-<count>-memstats.txt (HeapInuse,
//                            HeapIdle, HeapReleased, StackInuse, Sys). The report's memory.kubo.smapsRollup is what
//                            the kernel counts for the process
//   BENCH_KUBO_ROUTING_TYPE (dht) Routing.Type of the bench's Kubo. "none" is not a setting a real node can run with:
//                            it is here to see what of Kubo's cost is content routing asked for per topic
//   BENCH_DB_CLOSE (unset)   set to 1 to measure, after the windows of the largest count, what the open SQLite
//                            connection of each community holds (issue #607). In one synchronous run, so that no
//                            community does anything in between: the cached prepared statements of every
//                            community are dropped, then each connection is told to free its page cache (PRAGMA
//                            shrink_memory), then every connection is closed, then every one is opened
//                            again, with node's memory and file descriptors read after each step. glibc keeps
//                            freed memory in its arena, so a close gives little back and the reopen takes it
//                            again: a last step opens a second connection per community next to the first, whose
//                            growth is what one open connection costs. Negative numbers in perCommunityKb are
//                            growth. The connections are closed behind the back of the communities, which is for
//                            measuring only. What each step frees inside the allocator shows under one that
//                            returns freed memory at once (brkHeapMb is then not reported, read anonMb):
//                              MALLOC_CONF=dirty_decay_ms:0,muzzy_decay_ms:0 LD_PRELOAD=<path to libjemalloc.so.2>
//   BENCH_PROGRESS_EVERY (500) communities between two progress entries
//   BENCH_RESTART (unset)    set to 1 to restart the node after the largest count: destroy the PKC, make a new one
//                            on the same data and start every community again. Prints one more JSON line with
//                            stopS (destroy), pkcInitS (the new PKC, which lists every community) and restartS
//                            (createCommunity({ address }) + start() of all of them). This is what a node that
//                            already hosts N communities pays when its process is restarted; startS above also
//                            creates each community and publishes its anchor record
//   BENCH_API_PORT (5301), BENCH_SWARM_PORT (4301), BENCH_GATEWAY_PORT (8380)
//
// The gate, for CI (.github/workflows/CI-idle-communities-bench.yml). The cost of one community is the node CPU of a
// count minus the node CPU of the empty node, divided by the count. Exits 1 when a limit is passed:
//   BENCH_MAX_COST_RATIO (unset)  largest count's cost per community / smallest count's. Above 1 means a community
//                            costs more the more of them there are, which is how every problem of #576 looked
//   BENCH_MAX_CPU_PCT_PER_COMMUNITY (unset)  the largest count's cost per community, in % of one core
//   BENCH_HOST (unset)       kubo or helia: the Helia-vs-Kubo comparison of issue #708. Both announce providers to the
//                            same local MockHttpRouter that verifies records as pkc-http-router does, and the report
//                            adds the provider requests it accepted and refused. kubo: the bench's Kubo with its
//                            Routing set to that router, as setupKuboHttpRouters would. helia: no Kubo at all, the
//                            communities hosted on the PKC's own libp2p-js node; kubo* figures are then 0. Unset:
//                            the bench as before (Kubo, no routers)
// All results are also written to .tmp/idle-communities-bench/report-<mode>.json.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import inspector from "node:inspector/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import { path as kuboBinaryPath } from "@pkcprotocol/kubo";
import Database from "better-sqlite3";
import PKC from "../../dist/node/index.js";
import { createAnchorIpnsRecord, createSigner } from "../../dist/node/signer/index.js";
import { KeyvBetterSqlite3 } from "../../dist/node/runtime/node/community/keyv-better-sqlite3.js";
import { MockHttpRouter } from "../../dist/node/runtime/node/test/mock-http-router.js";

const [mode, ...counts] = process.argv.slice(2);
const targets = counts.map(Number);
if (!["profile", "board", "plain"].includes(mode) || targets.length === 0 || targets.some((n) => !Number.isInteger(n) || n <= 0)) {
    console.error("Usage: node --expose-gc test/benchmarks/idle-communities-bench.mjs <profile|board|plain> <count> [count...]");
    process.exit(1);
}
const envNumber = (name, fallback) => (process.env[name] ? Number(process.env[name]) : fallback);
const settleS = envNumber("BENCH_SETTLE_S", 45);
const publishWaitS = envNumber("BENCH_PUBLISH_WAIT_S", 300); // how long past the settle time to wait for every community to publish
const windowS = envNumber("BENCH_WINDOW_S", 120);
const startConcurrency = envNumber("BENCH_START_CONCURRENCY", 4);
const apiPort = envNumber("BENCH_API_PORT", 5301);
const swarmPort = envNumber("BENCH_SWARM_PORT", 4301);
const gatewayPort = envNumber("BENCH_GATEWAY_PORT", 8380);
const cpuProfile = process.env.BENCH_CPU_PROFILE === "1";
const republishInWindow = process.env.BENCH_REPUBLISH_IN_WINDOW === "1";
const startProfile = process.env.BENCH_START_PROFILE === "1";
const restartAfter = process.env.BENCH_RESTART === "1";
const republishAtRealRate = process.env.BENCH_REPUBLISH_REAL_RATE === "1";
const heapProfile = process.env.BENCH_HEAP_PROFILE === "1";
const heapSnapshot = process.env.BENCH_HEAP_SNAPSHOT === "1";
const kuboPprof = process.env.BENCH_KUBO_PPROF === "1";
const kuboRoutingType = process.env.BENCH_KUBO_ROUTING_TYPE || "dht";
const dbClose = process.env.BENCH_DB_CLOSE === "1";
const benchHost = process.env.BENCH_HOST;
if (benchHost !== undefined && !["kubo", "helia"].includes(benchHost)) throw new Error("BENCH_HOST is kubo or helia");
const onHelia = benchHost === "helia";
const progressEvery = envNumber("BENCH_PROGRESS_EVERY", 500);
const REPUBLISH_RULE_S = 900; // MAX_SECONDS_BETWEEN_COMMUNITY_RECORDS
const maxCostRatio = process.env.BENCH_MAX_COST_RATIO ? envNumber("BENCH_MAX_COST_RATIO", 0) : undefined;
const maxCpuPctPerCommunity = process.env.BENCH_MAX_CPU_PCT_PER_COMMUNITY ? envNumber("BENCH_MAX_CPU_PCT_PER_COMMUNITY", 0) : undefined;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = path.join(repoRoot, ".tmp", "idle-communities-bench");
const runDir = path.join(outDir, `run-${mode}${benchHost ? `-${benchHost}` : ""}`);
rmSync(runDir, { recursive: true, force: true });
const kuboDir = path.join(runDir, "kubo");
mkdirSync(kuboDir, { recursive: true });

// issue #708: one verifying router both hosts announce to
const router = benchHost ? new MockHttpRouter({ verifySignatures: true }) : undefined;
if (router) await router.start();

const ipfs = kuboBinaryPath();
const kuboEnv = { ...process.env, IPFS_PATH: kuboDir, IPFS_TELEMETRY: "off" };
if (!onHelia) execFileSync(ipfs, ["init"], { env: kuboEnv, stdio: "pipe" });
let daemon = { pid: undefined, kill: () => {} };
if (!onHelia) {
    const kuboConfigPath = path.join(kuboDir, "config");
    const kuboConfig = JSON.parse(readFileSync(kuboConfigPath, "utf8"));
    kuboConfig.Addresses = {
        ...kuboConfig.Addresses,
        API: `/ip4/127.0.0.1/tcp/${apiPort}`,
        Gateway: `/ip4/127.0.0.1/tcp/${gatewayPort}`,
        Swarm: [`/ip4/127.0.0.1/tcp/${swarmPort}`]
    };
    kuboConfig.Bootstrap = [];
    kuboConfig.Routing = router
        ? {
              // What setupKuboHttpRouters sets, written before the daemon starts instead of applied with a restart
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
          }
        : { Type: kuboRoutingType, AcceleratedDHTClient: false };
    if (router) kuboConfig.Provide = { ...(kuboConfig.Provide ?? {}), DHT: { ...(kuboConfig.Provide?.DHT ?? {}), SweepEnabled: false } };
    kuboConfig.Discovery = { MDNS: { Enabled: false } };
    kuboConfig.AutoConf = { Enabled: false };
    kuboConfig.DNS = { ...(kuboConfig.DNS ?? {}), Resolvers: {} };
    kuboConfig.Ipns = { ...(kuboConfig.Ipns ?? {}), DelegatedPublishers: [] };
    writeFileSync(kuboConfigPath, JSON.stringify(kuboConfig, null, 2));

    daemon = spawn(ipfs, ["daemon", "--enable-pubsub-experiment", "--enable-namesys-pubsub"], {
        env: kuboEnv,
        stdio: ["ignore", "pipe", "pipe"]
    });
    let daemonReady = false;
    let daemonExited = false;
    daemon.stdout.on("data", (chunk) => {
        if (chunk.toString().includes("Daemon is ready")) daemonReady = true;
    });
    daemon.stderr.on("data", () => {});
    daemon.on("exit", () => (daemonExited = true));
    while (!daemonReady) {
        if (daemonExited) throw new Error("The Kubo daemon exited before it was ready (are the BENCH_*_PORT ports free?)");
        await delay(100);
    }
}

// RSS in MB and cumulative CPU seconds of another process. /proc gives clock-tick resolution on Linux; ps is the
// portable fallback with one-second resolution.
const processStats = (pid) => {
    if (pid === undefined) return { rssMb: 0, cpuS: 0 }; // BENCH_HOST=helia: there is no Kubo
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
        return { rssMb: rssKb / 1024, cpuS: (Number(fields[11]) + Number(fields[12])) / 100 };
    } catch {
        const [rss, time] = execFileSync("ps", ["-o", "rss=,time=", "-p", String(pid)])
            .toString()
            .trim()
            .split(/\s+/);
        const [days, clock] = time.includes("-") ? time.split("-") : ["0", time];
        // [[hh:]mm:]ss on Linux, mm:ss.hundredths on macOS: the last part is seconds, with or without a fraction
        const parts = clock.split(":").map(Number);
        while (parts.length < 3) parts.unshift(0);
        return { rssMb: Number(rss) / 1024, cpuS: Number(days) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2] };
    }
};

// CPU seconds of this process's main thread, whose thread id is the process id. undefined off Linux.
const mainThreadCpuSeconds = () => {
    try {
        const stat = readFileSync(`/proc/self/task/${process.pid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return (Number(fields[11]) + Number(fields[12])) / 100;
    } catch {
        return undefined;
    }
};

// What the RSS of a process is made of, from /proc (Linux only, undefined elsewhere). peakRssMb is the highest RSS
// since the process started or since resetPeakRss(). swapMb is memory of the process the kernel moved to swap: it
// is not in the RSS, so a run on a machine short of memory reads low by that much.
const procMemory = (pid) => {
    try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const mb = (key) => round(Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0) / 1024, 0);
        return {
            rssMb: mb("VmRSS"),
            peakRssMb: mb("VmHWM"),
            anonMb: mb("RssAnon"),
            fileMb: mb("RssFile"),
            swapMb: mb("VmSwap"),
            threads: Number(/^Threads:\s+(\d+)/m.exec(status)?.[1] ?? 0),
            fds: readdirSync(`/proc/${pid}/fd`).length
        };
    } catch {
        return undefined;
    }
};
// What the kernel counts for a whole process, in MB: Rss, Pss, anonymous, file-backed, and what is in swap
const smapsRollup = (pid) => {
    try {
        const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
        const mb = (key) => round(Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(rollup)?.[1] ?? 0) / 1024, 0);
        return {
            rssMb: mb("Rss"),
            pssMb: mb("Pss"),
            anonymousMb: mb("Anonymous"),
            privateDirtyMb: mb("Private_Dirty"),
            swapMb: mb("Swap")
        };
    } catch {
        return undefined;
    }
};
const resetPeakRss = (pid) => {
    try {
        writeFileSync(`/proc/${pid}/clear_refs`, "5");
    } catch {
        // not Linux, or not allowed: the peak then covers the whole life of the process
    }
};
// The part of this process's RSS that is glibc's main malloc arena ("[heap]"): native allocations such as SQLite's.
// V8's own heap is in anonymous mappings outside it.
const brkHeapMb = () => {
    try {
        const smaps = readFileSync("/proc/self/smaps", "utf8");
        const start = smaps.search(/^[0-9a-f]+-[0-9a-f]+ .*\[heap\]$/m);
        if (start < 0) return undefined;
        return round(Number(/^Rss:\s+(\d+)/m.exec(smaps.slice(start))?.[1] ?? 0) / 1024, 0);
    } catch {
        return undefined;
    }
};
const directoryMb = (directory) => {
    try {
        return round(Number(execFileSync("du", ["-sk", directory]).toString().split(/\s+/)[0]) / 1024, 0);
    } catch {
        return undefined;
    }
};
const withSmapsRollup = (memory, pid) => (memory ? { ...memory, smapsRollup: smapsRollup(pid) } : memory);
// Call after a forced garbage collection
const memoryBreakdown = () => {
    const memory = process.memoryUsage();
    const heap = v8.getHeapStatistics();
    const toMb = (bytes) => round(bytes / 1048576, 0);
    return {
        node: {
            ...(procMemory(process.pid) ?? { rssMb: toMb(memory.rss) }),
            heapUsedMb: toMb(memory.heapUsed),
            heapTotalMb: toMb(memory.heapTotal), // what V8 holds for the heap, used or not
            externalMb: toMb(memory.external), // memory outside the heap that V8 objects own (Buffers included)
            arrayBuffersMb: toMb(memory.arrayBuffers),
            v8MallocedMb: toMb(heap.malloced_memory),
            brkHeapMb: brkHeapMb()
        },
        kubo: withSmapsRollup(procMemory(daemon.pid), daemon.pid),
        pkcDataMb: directoryMb(path.join(runDir, "pkc")),
        kuboRepoMb: directoryMb(kuboDir)
    };
};

const kuboUrl = `http://127.0.0.1:${apiPort}/api/v0`;
const createPkc = async () => {
    const created = await PKC(
        onHelia
            ? {
                  kuboRpcClientsOptions: [],
                  pubsubKuboRpcClientsOptions: [],
                  libp2pJsClientsOptions: [
                      { key: "idle-communities-bench", libp2pOptions: { addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] } } }
                  ],
                  dataPath: path.join(runDir, "pkc"),
                  httpRoutersOptions: [router.url]
              }
            : {
                  kuboRpcClientsOptions: [kuboUrl],
                  pubsubKuboRpcClientsOptions: [kuboUrl],
                  dataPath: path.join(runDir, "pkc"),
                  // The bench's Kubo has its routing set already (BENCH_HOST=kubo), so pkc-js leaves it alone
                  httpRoutersOptions: []
              }
    );
    created.on("error", (error) => console.error("pkc error", error?.message));
    return created;
};
// Kubo is running by now, and is not left behind by a PKC that fails to be created
let pkc;
try {
    pkc = await createPkc();
} catch (error) {
    daemon.kill("SIGTERM");
    throw error;
}

const profileOptions = (anchorAddress) => ({
    anchor: { publicKey: anchorAddress },
    roles: { [anchorAddress]: { role: "owner" } },
    suggested: { uiType: "author" },
    settings: {
        disablePubsubChallengeExchange: true,
        challenges: [
            {
                name: "fail",
                options: { error: "Only the owner can post to this profile." },
                publicOptions: ["error"],
                exclude: [{ roles: ["owner"] }]
            }
        ],
        pages: { posts: [{ name: "new", preloaded: true }], replies: [] }
    }
});
const boardOptions = (anchorAddress) => ({ anchor: { publicKey: anchorAddress }, title: "Bench board" });

const started = [];
let communityErrors = 0;
const addOne = async () => {
    if (mode === "plain") {
        const community = await pkc.createCommunity({ title: "Bench community" });
        community.on("error", () => communityErrors++);
        await community.start();
        started.push(community);
        return;
    }
    const anchorSigner = await createSigner();
    const options = mode === "profile" ? profileOptions(anchorSigner.address) : boardOptions(anchorSigner.address);
    const community = await pkc.createCommunity(options);
    community.on("error", () => communityErrors++);
    const record = await createAnchorIpnsRecord({ anchorSigner, minterIpnsName: community.signer.address, sequence: 0 });
    await community.publishAnchorRecord(record);
    await community.start();
    started.push(community);
};

// What a restart of the process costs a node that already hosts these communities
const restartNode = async () => {
    const addresses = started.map((community) => community.address);
    phase = `restart of ${addresses.length}`;
    resetPeakRss(process.pid);
    resetPeakRss(daemon.pid);
    const stopTime = Date.now();
    await pkc.destroy();
    const stopS = round((Date.now() - stopTime) / 1000, 1);
    started.length = 0;

    const session = startProfile ? await startCpuProfile() : undefined;
    const initTime = Date.now();
    pkc = await createPkc();
    const pkcInitS = round((Date.now() - initTime) / 1000, 1);
    const restartTime = Date.now();
    const startOne = async (address) => {
        const community = await pkc.createCommunity({ address });
        community.on("error", () => communityErrors++);
        await community.start();
        started.push(community);
    };
    for (let next = 0; next < addresses.length; next += startConcurrency) {
        await Promise.all(addresses.slice(next, next + startConcurrency).map(startOne));
        noteProgress({ list: report.restartProgress, since: restartTime });
    }
    const restartS = round((Date.now() - restartTime) / 1000, 1);
    if (session) await writeCpuProfile({ session, name: `${mode}-${addresses.length}-restart` });
    global.gc?.();
    const result = {
        mode,
        n: addresses.length,
        stopS,
        pkcInitS,
        restartS,
        loadAverage1m: round(os.loadavg()[0], 1),
        memory: memoryBreakdown() // peaks are those of the stop and the restart alone
    };
    console.log(JSON.stringify(result));
    return result;
};

const round = (value, digits = 1) => Number(value.toFixed(digits));
const startCpuProfile = async () => {
    const session = new inspector.Session();
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
    return session;
};
const writeCpuProfile = async ({ session, name }) => {
    const { profile: cpuProfileResult } = await session.post("Profiler.stop");
    const profilePath = path.join(outDir, `${name}.cpuprofile`);
    writeFileSync(profilePath, JSON.stringify(cpuProfileResult));
    session.disconnect();
    console.error(`CPU profile written to ${path.relative(repoRoot, profilePath)}`);
};
const hasPublished = (community) => typeof community.updatedAt === "number";

// The report so far. Rewritten after every phase and every progressEvery communities: see the header.
const report = { mode, targets, startProgress: [], restartProgress: [], results: [] };
let phase = "empty node";
const reportPath = path.join(outDir, `report-${mode}.json`);
const writeReport = () => writeFileSync(reportPath, JSON.stringify(report, null, 2));
let lastProgressCount = 0;
const noteProgress = ({ list, since }) => {
    if (started.length < lastProgressCount) lastProgressCount = 0; // a restart counts up from none again
    if (started.length - lastProgressCount < progressEvery) return;
    lastProgressCount = started.length;
    const entry = {
        n: started.length,
        elapsedS: round((Date.now() - since) / 1000, 0),
        nodeRssMb: round(process.memoryUsage().rss / 1048576, 0),
        heapUsedMb: round(process.memoryUsage().heapUsed / 1048576, 0),
        kuboRssMb: round(processStats(daemon.pid).rssMb, 0)
    };
    list.push(entry);
    writeReport();
    console.error(`${phase}: ${JSON.stringify(entry)}`);
};
// A line a minute, so a frozen main thread shows as a gap in the log
const heartbeat = setInterval(
    () => console.error(`alive ${new Date().toISOString()} phase "${phase}" started ${started.length} load ${round(os.loadavg()[0], 1)}`),
    60_000
);
heartbeat.unref();

// Kubo serves Go's pprof on its API port. The CPU profile request returns once its seconds have passed.
const saveKuboPprof = async ({ kind, name, extension = "pb.gz" }) => {
    try {
        const response = await fetch(`http://127.0.0.1:${apiPort}/debug/pprof/${kind}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const profilePath = path.join(outDir, `${name}.${extension}`);
        writeFileSync(profilePath, Buffer.from(await response.arrayBuffer()));
        console.error(`Kubo pprof written to ${path.relative(repoRoot, profilePath)}`);
    } catch (error) {
        console.error(`Kubo pprof ${kind} failed: ${error?.message}`);
    }
};
// Allocations sampled by V8, of which the profile keeps those still alive when it is read
const startHeapProfile = async () => {
    const session = new inspector.Session();
    session.connect();
    await session.post("HeapProfiler.enable");
    await session.post("HeapProfiler.startSampling", { samplingInterval: 32768 });
    return session;
};
const writeHeapProfile = async ({ session, name }) => {
    global.gc?.();
    const { profile: heapProfileResult } = await session.post("HeapProfiler.stopSampling");
    const profilePath = path.join(outDir, `${name}.heapprofile`);
    writeFileSync(profilePath, JSON.stringify(heapProfileResult));
    session.disconnect();
    console.error(`Heap profile written to ${path.relative(repoRoot, profilePath)}`);
};
// republish: undefined (nothing is asked for), "window" (every community once, spread over the window) or "real"
// (the rate of the 15 minute rule)
const measure = async ({ count, seconds, profile, startS, republish, name = `${mode}-${count}`, settle = true, kubo = true }) => {
    phase = `window ${name}`;
    if (settle) await delay(settleS * 1000); // let the first publish passes finish
    // The window measures communities that have published and now idle. One that has not published yet does less
    // work, so a sample taken with some of them missing would read as cheap: wait for them, and the gate fails the
    // run if they do not all get there.
    const publishDeadline = Date.now() + publishWaitS * 1000;
    while (!started.every(hasPublished) && Date.now() < publishDeadline) await delay(1000);
    const publishedBeforeWindow = started.filter(hasPublished).length;
    const communityErrorsBeforeWindow = communityErrors;
    global.gc?.();
    const session = profile ? await startCpuProfile() : undefined;
    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
    const loopUtilizationStart = performance.eventLoopUtilization();
    const cpuStart = process.cpuUsage();
    const mainThreadCpuStart = mainThreadCpuSeconds();
    const kuboStart = processStats(daemon.pid);
    const startedAt = Date.now();
    const updatedAtBefore = started.map((community) => community.updatedAt);
    const kuboProfile = kubo && kuboPprof && count > 0 && count === targets[targets.length - 1];
    const kuboCpuProfile = kuboProfile
        ? saveKuboPprof({ kind: `profile?seconds=${Math.max(1, seconds - 5)}`, name: `kubo-${name}-cpu` })
        : undefined;
    let republishTimer;
    let recordsRequested = 0;
    if (republish && count > 0) {
        // the same request the 15 minute rule makes: a record with nothing new in it
        let next = 0;
        republishTimer = setInterval(
            () => {
                const community = started[next++];
                if (!community) return clearInterval(republishTimer);
                community._communityUpdateTrigger = true;
                recordsRequested++;
            },
            republish === "real" ? (REPUBLISH_RULE_S * 1000) / count : (seconds * 1000 * 0.9) / count
        );
    }
    await delay(seconds * 1000);
    clearInterval(republishTimer);
    const cpu = process.cpuUsage(cpuStart);
    const mainThreadCpuEnd = mainThreadCpuSeconds();
    const kuboEnd = processStats(daemon.pid);
    const elapsedS = (Date.now() - startedAt) / 1000;
    const loopUtilization = performance.eventLoopUtilization(loopUtilizationStart);
    loopDelay.disable();
    if (session) await writeCpuProfile({ session, name });
    await kuboCpuProfile;
    if (kuboProfile) {
        await saveKuboPprof({ kind: "heap", name: `kubo-${name}-heap` });
        await saveKuboPprof({ kind: "goroutine", name: `kubo-${name}-goroutine` });
        await saveKuboPprof({ kind: "goroutine?debug=1", name: `kubo-${name}-goroutine`, extension: "txt" });
        // the text form of the heap profile ends with runtime.MemStats
        await saveKuboPprof({ kind: "heap?debug=1", name: `kubo-${name}-memstats`, extension: "txt" });
    }
    const recordsPublishedInWindow = started.filter((community, index) => community.updatedAt !== updatedAtBefore[index]).length;
    global.gc?.();
    const memory = process.memoryUsage();
    const nodeCpuPct = ((cpu.user + cpu.system) / 1e6 / elapsedS) * 100;
    const result = {
        mode,
        n: count,
        startS,
        updated: started.filter(hasPublished).length,
        publishedBeforeWindow,
        communityErrors: communityErrors - communityErrorsBeforeWindow,
        cpuProfiled: Boolean(profile), // figures of a profiled window include the profiler
        republishedInWindow: Boolean(republish) && count > 0,
        republish,
        recordsRequested,
        recordsPublishedInWindow,
        ...(benchHost
            ? {
                  host: benchHost,
                  providerRequests: {
                      accepted: router.acceptedProviderPublishCount,
                      refused: router.rejectedProviderPublishCount,
                      lookups: router.providerGetCount
                  }
              }
            : {}),
        windowS: round(elapsedS, 0),
        // other work on the machine shows here: the bench itself uses about nodeCpuPct + kuboCpuPct of one core
        loadAverage1m: round(os.loadavg()[0], 1),
        nodeCpuPct: round(nodeCpuPct, 2), // two digits: the gate divides differences of these by the count
        nodeCpuPctPerCommunity: count > 0 ? round(nodeCpuPct / count, 4) : 0,
        mainThreadCpuPct:
            mainThreadCpuStart === undefined || mainThreadCpuEnd === undefined
                ? undefined
                : round(((mainThreadCpuEnd - mainThreadCpuStart) / elapsedS) * 100),
        mainThreadBusyPct: round(loopUtilization.utilization * 100),
        loopDelayMs: {
            p50: round(loopDelay.percentile(50) / 1e6),
            p99: round(loopDelay.percentile(99) / 1e6),
            max: round(loopDelay.max / 1e6)
        },
        nodeRssMb: round(memory.rss / 1048576, 0),
        heapUsedMb: round(memory.heapUsed / 1048576, 0),
        kuboRssMb: round(kuboEnd.rssMb, 0),
        kuboCpuPct: round(((kuboEnd.cpuS - kuboStart.cpuS) / elapsedS) * 100),
        memory: memoryBreakdown()
    };
    console.log(JSON.stringify(result));
    return result;
};

// What the open SQLite connection of each started community holds: see BENCH_DB_CLOSE in the header. Synchronous from
// the first step to the last, so no publish loop runs against a closed connection.
const measureDbClose = () => {
    phase = "db close";
    const handlers = started.map((community) => community._dbHandler);
    const read = () => {
        global.gc?.();
        global.gc?.(); // a statement is finalized when its JS object is collected
        const memory = process.memoryUsage();
        const proc = procMemory(process.pid);
        return {
            rssMb: proc?.rssMb ?? round(memory.rss / 1048576, 0),
            anonMb: proc?.anonMb,
            fileMb: proc?.fileMb,
            brkHeapMb: brkHeapMb(),
            heapUsedMb: round(memory.heapUsed / 1048576, 0),
            fds: proc?.fds
        };
    };
    const steps = { before: read() };
    let cachedStatements = 0;
    for (const handler of handlers) {
        cachedStatements += handler._preparedStatements.size;
        handler._preparedStatements.clear();
    }
    steps.statementsDropped = read();
    // the page cache of each connection, which SQLite otherwise keeps for as long as the connection is open
    for (const handler of handlers) handler._db.pragma("shrink_memory");
    steps.memoryShrunk = read();
    for (const handler of handlers) handler._db.close();
    steps.connectionsClosed = read();
    // what initDbIfNeeded does, without its awaits
    for (const handler of handlers) {
        handler._db = new Database(handler._dbConfig.filename, handler._dbConfig);
        handler._db.pragma("journal_mode = WAL");
        handler._keyv = new KeyvBetterSqlite3(handler._db);
    }
    steps.connectionsReopened = read();
    // glibc keeps most of what a close frees inside its arena, where the reopen takes it again: neither step moves the
    // RSS by what a connection holds. A second connection per community, next to the first, has nothing freed to
    // take: its growth is what one more open connection costs this process.
    const secondConnections = handlers.map((handler) => {
        const second = new Database(handler._dbConfig.filename, handler._dbConfig);
        second.pragma("journal_mode = WAL");
        second.prepare("SELECT count(*) FROM keyv").get(); // reads the schema
        return second;
    });
    steps.secondConnectionsOpened = read();
    for (const second of secondConnections) second.close();
    secondConnections.length = 0;
    steps.secondConnectionsClosed = read();
    const perCommunityKb = (from, to, key) =>
        steps[from][key] === undefined || steps[to][key] === undefined
            ? undefined
            : round(((steps[from][key] - steps[to][key]) * 1024) / handlers.length, 0);
    return {
        n: handlers.length,
        cachedStatementsPerCommunity: round(cachedStatements / handlers.length, 1),
        steps,
        // KB of node RSS and of the malloc arena given back per community by each step, and taken again by the reopen
        perCommunityKb: {
            statementsDropped: {
                rss: perCommunityKb("before", "statementsDropped", "rssMb"),
                brkHeap: perCommunityKb("before", "statementsDropped", "brkHeapMb")
            },
            memoryShrunk: {
                rss: perCommunityKb("statementsDropped", "memoryShrunk", "rssMb"),
                brkHeap: perCommunityKb("statementsDropped", "memoryShrunk", "brkHeapMb")
            },
            connectionsClosed: {
                rss: perCommunityKb("memoryShrunk", "connectionsClosed", "rssMb"),
                brkHeap: perCommunityKb("memoryShrunk", "connectionsClosed", "brkHeapMb")
            },
            connectionsReopened: {
                rss: perCommunityKb("connectionsClosed", "connectionsReopened", "rssMb"),
                brkHeap: perCommunityKb("connectionsClosed", "connectionsReopened", "brkHeapMb")
            },
            secondConnectionsOpened: {
                rss: perCommunityKb("connectionsReopened", "secondConnectionsOpened", "rssMb"),
                brkHeap: perCommunityKb("connectionsReopened", "secondConnectionsOpened", "brkHeapMb")
            },
            secondConnectionsClosed: {
                rss: perCommunityKb("secondConnectionsOpened", "secondConnectionsClosed", "rssMb"),
                brkHeap: perCommunityKb("secondConnectionsOpened", "secondConnectionsClosed", "brkHeapMb")
            }
        }
    };
};

// What the gate decides on: see the header.
const gate = ({ empty, results }) => {
    const costPerCommunity = (result) => (result.nodeCpuPct - empty.nodeCpuPct) / result.n;
    const smallest = results[0];
    const largest = results[results.length - 1];
    const failures = [];
    for (const result of results)
        if (result.publishedBeforeWindow < result.n)
            failures.push(
                `Only ${result.publishedBeforeWindow} of ${result.n} communities had published when the window started, so its cost is not the cost of ${result.n} idle communities`
            );
    // a smallest count that measures no dearer than an empty node gives a ratio that means nothing, and a negative one passes any limit
    if (maxCostRatio !== undefined && results.length > 1 && !(costPerCommunity(smallest) > 0))
        failures.push(
            `${smallest.n} communities measured no more CPU than none (${smallest.nodeCpuPct}% against ${empty.nodeCpuPct}%), so there is no cost to compare ${largest.n} against`
        );
    const summary = {
        costPerCommunityPct: Object.fromEntries(results.map((result) => [result.n, round(costPerCommunity(result), 4)])),
        costRatio: results.length > 1 ? round(costPerCommunity(largest) / costPerCommunity(smallest), 2) : undefined
    };
    if (maxCostRatio !== undefined && summary.costRatio !== undefined && !(summary.costRatio <= maxCostRatio))
        failures.push(
            `A community costs ${summary.costRatio}x as much at ${largest.n} communities as at ${smallest.n} (limit ${maxCostRatio}x)`
        );
    if (maxCpuPctPerCommunity !== undefined && !(costPerCommunity(largest) <= maxCpuPctPerCommunity))
        failures.push(
            `A community costs ${summary.costPerCommunityPct[largest.n]}% of a core at ${largest.n} communities (limit ${maxCpuPctPerCommunity}%)`
        );
    return { ...summary, failures };
};

let exitCode = 0;
try {
    const heapSession = heapProfile ? await startHeapProfile() : undefined;
    const empty = await measure({ count: 0, seconds: Math.min(windowS, 30), profile: false });
    report.empty = empty;
    writeReport();
    const results = report.results;
    for (const target of targets) {
        const isLargest = target === targets[targets.length - 1];
        phase = `create and start up to ${target}`;
        const startSession = startProfile && isLargest ? await startCpuProfile() : undefined;
        const startTime = Date.now();
        while (started.length < target) {
            await Promise.all(Array.from({ length: Math.min(startConcurrency, target - started.length) }, addOne));
            noteProgress({ list: report.startProgress, since: startTime });
        }
        const startS = round((Date.now() - startTime) / 1000, 0);
        if (startSession) await writeCpuProfile({ session: startSession, name: `${mode}-${target}-start` });
        console.error(`${target} started in ${startS}s`);
        // Measured without the profiler. The profile is of a second window, see BENCH_CPU_PROFILE in the header
        const republish = republishInWindow ? "window" : undefined;
        results.push(await measure({ count: target, seconds: windowS, profile: false, startS, republish }));
        writeReport();
        // not when every community republishes in the window: it can do that only once
        if (cpuProfile && isLargest && !republish) {
            report.profiledWindow = await measure({ count: target, seconds: windowS, profile: true, settle: false, kubo: false });
            writeReport();
        }
        if (republishAtRealRate && isLargest) {
            const realRate = { count: target, seconds: windowS, republish: "real", name: `${mode}-${target}-republish`, settle: false };
            report.republish = await measure({ ...realRate, profile: false });
            writeReport();
            if (cpuProfile) {
                report.profiledRepublishWindow = await measure({ ...realRate, profile: true, kubo: false });
                writeReport();
            }
        }
    }
    const largestCount = targets[targets.length - 1];
    if (heapSession) await writeHeapProfile({ session: heapSession, name: `${mode}-${largestCount}` });
    if (heapSnapshot) {
        phase = "heap snapshot";
        global.gc?.();
        const snapshotPath = v8.writeHeapSnapshot(path.join(outDir, `${mode}-${largestCount}.heapsnapshot`));
        console.error(`Heap snapshot written to ${path.relative(repoRoot, snapshotPath)}`);
    }
    if (dbClose) {
        report.dbClose = measureDbClose();
        console.log(JSON.stringify({ dbClose: report.dbClose }));
        writeReport();
    }
    if (restartAfter) {
        report.restart = await restartNode();
        writeReport();
    }
    const verdict = gate({ empty, results });
    Object.assign(report, verdict);
    writeReport();
    console.error(`cost per community (% of a core): ${JSON.stringify(verdict.costPerCommunityPct)}, ratio ${verdict.costRatio}`);
    for (const failure of verdict.failures) console.error(`GATE FAILED: ${failure}`);
    if (verdict.failures.length > 0) exitCode = 1;
} catch (error) {
    // what stopped the run, next to what it had measured by then
    report.error = { phase, started: started.length, message: error?.message, stack: error?.stack };
    writeReport();
    throw error;
} finally {
    await pkc.destroy().catch((error) => console.error("destroy", error?.message));
    daemon.kill("SIGTERM");
    await router?.destroy().catch(() => undefined);
}
process.exit(exitCode);
