import { it, beforeAll, afterAll, afterEach, expect, vi } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "child_process";
import http from "http";
import path from "path";
import fs from "fs";
import { v4 as uuidv4 } from "uuid";
import { path as getKuboBinaryPath } from "@pkcprotocol/kubo";

import { mockPKC, createSubWithNoChallenge, publishRandomPost, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";

import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";

// Issue #644: a pubsub subscription's state comes from its stream, not from polling pubsub.ls().
//
// A subscription is one long response of the Kubo node. When the node goes away (it crashed, it was restarted) the
// response ends, and the subscription has to be asked for again once the node is back, however long that takes. These
// tests run against a Kubo daemon of their own, which they kill and start again, with the real pubsub client: the
// in-process mock client has no stream to lose.

// ports no other test file uses, so that this daemon can run next to theirs when test files run in parallel
const KUBO_API_PORT = 25290;
const KUBO_GATEWAY_PORT = 25291;
const KUBO_SWARM_PORT = 25292;
const KUBO_API_URL = `http://127.0.0.1:${KUBO_API_PORT}/api/v0`;

// longer than any test here: no publish cycle runs after the one start() makes, so nothing a cycle does can be what
// brings a subscription back
const NO_CYCLE_PUBLISH_INTERVAL_MS = 10 * 60 * 1000;

function initKuboRepo(repoDir: string): void {
    const ipfsBin = getKuboBinaryPath();
    fs.mkdirSync(repoDir, { recursive: true });
    const env = { ...process.env, IPFS_PATH: repoDir };
    execFileSync(ipfsBin, ["init", "--profile", "test"], { stdio: "ignore", env });
    execFileSync(ipfsBin, ["config", "Addresses.API", `/ip4/127.0.0.1/tcp/${KUBO_API_PORT}`], { env });
    execFileSync(ipfsBin, ["config", "Addresses.Gateway", `/ip4/127.0.0.1/tcp/${KUBO_GATEWAY_PORT}`], { env });
    execFileSync(ipfsBin, ["config", "--json", "Addresses.Swarm", `["/ip4/127.0.0.1/tcp/${KUBO_SWARM_PORT}"]`], { env });
    execFileSync(ipfsBin, ["config", "--json", "Pubsub.Enabled", "true"], { env });
    execFileSync(ipfsBin, ["bootstrap", "rm", "--all"], { stdio: "ignore", env });
    execFileSync(ipfsBin, ["config", "--json", "Discovery.MDNS.Enabled", "false"], { env });
}

async function startKuboDaemon(repoDir: string): Promise<ChildProcess> {
    const proc = spawn(getKuboBinaryPath(), ["daemon", "--enable-namesys-pubsub"], {
        env: { ...process.env, IPFS_PATH: repoDir },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onStdout: ((data: Buffer) => void) | undefined;
    let onError: ((err: Error) => void) | undefined;
    let onExit: ((code: number | null) => void) | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Kubo daemon failed to become ready within 30s")), 30_000);
            onStdout = (data: Buffer) => {
                if (data.toString().includes("Daemon is ready")) resolve();
            };
            onError = reject;
            onExit = (code) => reject(new Error(`Kubo daemon exited early with code ${code}`));
            proc.stdout?.on("data", onStdout);
            proc.once("error", onError);
            proc.once("exit", onExit);
        });
    } catch (e) {
        // the caller never gets the handle of a daemon that did not start, so it is ended here
        await killKuboDaemon(proc);
        throw e;
    } finally {
        clearTimeout(timer);
        if (onStdout) proc.stdout?.off("data", onStdout);
        if (onError) proc.off("error", onError);
        if (onExit) proc.off("exit", onExit);
    }
    return proc;
}

// as a crash: the node has no time to end anything
async function killKuboDaemon(proc: ChildProcess): Promise<void> {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
        proc.once("exit", () => resolve());
        proc.kill("SIGKILL");
    });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The pubsub client is stubbed and the daemon is killed from the test process, and LocalCommunity runs in the RPC
// server process under RPC: neither reaches it there. The subscribe path is the same code either way.
describeSkipIfRpc("pubsub subscriptions and the Kubo node they are held on (#644)", () => {
    const repoDir = path.join(process.cwd(), `.tmp/kubo-pubsub-restart-test-${uuidv4()}`);
    let kuboProcess: ChildProcess;
    let pkc: PKC | undefined;
    let community: LocalCommunity | undefined;

    const createPKC = (publishInterval: number, pubsubUrl = KUBO_API_URL) =>
        // not the mock pubsub client: the subscription has to be a stream of the node
        mockPKC({
            kuboRpcClientsOptions: [KUBO_API_URL],
            pubsubKuboRpcClientsOptions: [pubsubUrl],
            httpRoutersOptions: [],
            publishInterval
        });

    // what the node itself holds, asked by the test: the code under test must not need to ask
    const topicsOnNode = async (): Promise<string[]> => {
        const out = execFileSync(getKuboBinaryPath(), ["pubsub", "ls", "--enc=json"], { env: { ...process.env, IPFS_PATH: repoDir } });
        const encoded: string[] = JSON.parse(out.toString()).Strings ?? [];
        // multibase base64url, as the RPC returns topic names
        return encoded.map((topic) => Buffer.from(topic.slice(1), "base64url").toString());
    };

    const waitForTopicsOnNode = async (topics: string[], timeoutMs: number): Promise<string[]> => {
        const deadline = Date.now() + timeoutMs;
        let onNode: string[] = [];
        while (Date.now() < deadline) {
            onNode = await topicsOnNode();
            if (topics.every((topic) => onNode.includes(topic))) break;
            await sleep(100);
        }
        return onNode;
    };

    beforeAll(async () => {
        initKuboRepo(repoDir);
        kuboProcess = await startKuboDaemon(repoDir);
    }, 60_000);

    afterEach(async () => {
        vi.restoreAllMocks();
        if (community) await community.delete().catch(() => {});
        if (pkc) await pkc.destroy().catch(() => {});
        community = undefined;
        pkc = undefined;
    });

    afterAll(async () => {
        if (kuboProcess) await killKuboDaemon(kuboProcess);
        fs.rmSync(repoDir, { recursive: true, force: true });
    });

    it("a started community never lists the node's pubsub topics", async () => {
        pkc = await createPKC(200);
        const pubsub = pkc.clients.pubsubKuboRpcClients[KUBO_API_URL]._client.pubsub;
        const ls = vi.spyOn(pubsub, "ls");

        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        const listen = vi.spyOn(community, "_listenToIncomingRequests");
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community!.updatedAt === "number" });
        // several publish cycles, each of which makes sure the community listens on its topic
        await vi.waitFor(() => expect(listen.mock.calls.length).to.be.greaterThanOrEqual(6), { timeout: 30_000, interval: 50 });

        expect(await topicsOnNode()).to.include(community.pubsubTopic || community.address);
        expect(ls.mock.calls.length, "pubsub.ls() calls").to.equal(0);
    }, 60_000);

    it("subscribes again when the node comes back after being away for seconds", async () => {
        pkc = await createPKC(NO_CYCLE_PUBLISH_INTERVAL_MS);
        const errors: Error[] = [];
        pkc.on("error", (error) => errors.push(error));

        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        const communityTopic = community.pubsubTopic || community.address;

        const ownTopic = `own-topic-${uuidv4()}`;
        await pkc.pubsubSubscribe(ownTopic);
        // one more with a handler of the test's, to see the subscription that comes back deliver
        const handledTopic = `handled-topic-${uuidv4()}`;
        const received: string[] = [];
        await pkc._clientsManager.pubsubSubscribe(handledTopic, (message) => {
            received.push(new TextDecoder().decode(message.data));
        });
        expect(await topicsOnNode()).to.include.members([communityTopic, ownTopic, handledTopic]);

        // the first publish cycle has to finish before the node goes away: a cycle the kill interrupts is not run again
        // within this test, and without a community record the post below could not find the community
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community!.updatedAt === "number" });

        // away for longer than a few quick attempts last: a crash and a restart take seconds
        await killKuboDaemon(kuboProcess);
        await sleep(3000);
        // a node that restarted holds no subscription of its own accord
        kuboProcess = await startKuboDaemon(repoDir);

        const onNode = await waitForTopicsOnNode([communityTopic, ownTopic, handledTopic], 20_000);
        expect(onNode, "the topic subscribed with pkc.pubsubSubscribe").to.include(ownTopic);
        expect(onNode, "the started community's topic").to.include(communityTopic);

        // and the subscription that came back delivers
        expect(onNode, "the topic subscribed through the clients manager").to.include(handledTopic);
        const data = `after-restart-${uuidv4()}`;
        const publisher = pkc.clients.kuboRpcClients[KUBO_API_URL]._client.pubsub;
        await vi.waitFor(
            async () => {
                await publisher.publish(handledTopic, new TextEncoder().encode(data));
                expect(received).to.include(data);
            },
            { timeout: 10_000, interval: 250 }
        );

        // and the community, whose subscription came back, receives a publication and answers it
        await publishRandomPost({ communityAddress: community.address, pkc });

        // a subscription that is being brought back has not failed: nothing is reported as an error of the pkc
        const pubsubErrors = errors.filter((error) => "code" in error && typeof error.code === "string" && error.code.includes("PUBSUB"));
        expect(pubsubErrors.map((error) => ("code" in error ? error.code : error.message))).to.deep.equal([]);
    }, 90_000);

    it("start() fails when the node refuses the subscription, however long the node takes to say so", async () => {
        // a pubsub provider that refuses every subscription after 1.5 s: longer than the second the kubo client used to
        // wait before it called a subscription made
        let subscribeRequests = 0;
        const refusing = http.createServer((req, res) => {
            req.resume();
            if (req.url?.includes("/pubsub/sub")) {
                subscribeRequests++;
                setTimeout(() => {
                    res.writeHead(500, { "content-type": "application/json" });
                    res.end(JSON.stringify({ Message: "refused after a second and a half", Code: 0, Type: "error" }));
                }, 1500);
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ Strings: [] }));
        });
        await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
        const address = refusing.address();
        if (address === null || typeof address === "string") throw new Error("no port");
        const refusingUrl = `http://127.0.0.1:${address.port}/api/v0`;

        try {
            pkc = await createPKC(NO_CYCLE_PUBLISH_INTERVAL_MS, refusingUrl);
            pkc.on("error", () => {});
            community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;

            const failure: (Error & { code?: string }) | undefined = await community.start().then(
                (): undefined => undefined,
                (error: Error & { code?: string }) => error
            );
            expect(failure, "start() resolved although the node refused the subscription").to.not.equal(undefined);
            expect(failure!.code).to.equal("ERR_PUBSUB_FAILED_TO_SUBSCRIBE");
            expect(subscribeRequests).to.be.greaterThanOrEqual(1);
        } finally {
            refusing.closeAllConnections();
            await new Promise<void>((resolve) => refusing.close(() => resolve()));
        }
    }, 60_000);
});
