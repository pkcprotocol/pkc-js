// A Kubo daemon on the test server's port 15001 with a repo of its own, for running the large-board e2e on a Kubo host
// while the test server is stopped (issue #708). Its Routing points at a verifying MockHttpRouter started here, so it
// announces providers like the Helia host does in the same e2e. Prints "ready" and the router's url, stops on SIGTERM
// or SIGINT, and prints the provider requests the router accepted and refused.
//
//   node test/benchmarks/helia-vs-kubo/kubo-for-e2e.mjs &
//   E2E_POSTS=2000 node test/run-test-config.js --pkc-config local-kubo-rpc test/manual-e2e/large-board-publish.e2e.test.ts
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { path as kuboBinaryPath } from "@pkcprotocol/kubo";
import { MockHttpRouter } from "../../../dist/node/runtime/node/test/mock-http-router.js";

const repo = path.resolve(".tmp/708-bench/kubo-for-e2e");
fs.rmSync(repo, { recursive: true, force: true });
const router = new MockHttpRouter({ verifySignatures: true });
await router.start();
const ipfs = kuboBinaryPath();
const kuboEnv = { ...process.env, IPFS_PATH: repo, IPFS_TELEMETRY: "off" };
execFileSync(ipfs, ["init"], { env: kuboEnv, stdio: "pipe" });
const configPath = path.join(repo, "config");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
config.Addresses = {
    ...config.Addresses,
    API: "/ip4/127.0.0.1/tcp/15001",
    Gateway: "/ip4/127.0.0.1/tcp/18080",
    Swarm: ["/ip4/127.0.0.1/tcp/24001"]
};
config.Bootstrap = [];
config.Discovery = { MDNS: { Enabled: false } };
config.AutoConf = { Enabled: false };
config.DNS = { ...(config.DNS ?? {}), Resolvers: {} };
config.Ipns = { ...(config.Ipns ?? {}), DelegatedPublishers: [] };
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
const daemon = spawn(ipfs, ["daemon", "--enable-pubsub-experiment", "--enable-namesys-pubsub"], {
    env: kuboEnv,
    stdio: ["ignore", "pipe", "inherit"]
});
await new Promise((resolve, reject) => {
    daemon.stdout.on("data", (chunk) => chunk.toString().includes("Daemon is ready") && resolve());
    daemon.on("exit", () => reject(new Error("Kubo exited before it was ready")));
});
console.log(`ready router=${router.url} kuboPid=${daemon.pid}`);
const stop = async () => {
    console.log(`providerRequests accepted=${router.acceptedProviderPublishCount} refused=${router.rejectedProviderPublishCount}`);
    daemon.kill("SIGTERM");
    await new Promise((resolve) => daemon.once("exit", resolve));
    await router.destroy();
    process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
