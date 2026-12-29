// A browser against a community hosted on the PKC's own libp2p-js (Helia) node, with no Kubo anywhere (issue #708).
//
// The host listens on a WebSocket address and has its AutoTLS certificate, so it announces to the router what a host
// on a public machine announces: /ip4/<public ip>/tcp/<port>/tls/sni/<ip>.<peer id>.libp2p.direct/ws. Chromium runs
// pkc-js's browser build with the options an app has, finds the host through the router, and reaches it over WebSocket
// Secure at that address. The two things a test machine lacks are stood in for in Chromium alone: every name and
// address resolves to this machine (so nothing leaves it), and a certificate nobody signed is accepted.
//
// Not in the default test run, since it needs Chromium (`npx playwright install chromium`, or PLAYWRIGHT_EXECUTABLE_PATH
// for a browser already on the machine). It needs no test server:
//   node test/run-test-config.js --no-test-server --pkc-config local-kubo-rpc test/e2e/helia-host-browser.e2e.test.ts
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import PKC from "../../dist/node/index.js";
import { MockHttpRouter } from "../../dist/node/runtime/node/test/mock-http-router.js";
import { giveAutoTlsCertificate } from "../helpers/helia-host-certificate.js";
import type { PKC as PKCType } from "../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../dist/node/runtime/node/community/local-community.js";
import type { E2eReader } from "./helia-host-browser.page.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const timeoutMs = 60_000;

describe("A browser reads and publishes to a community hosted on Helia", () => {
    const publicIp = "1.2.3.4"; // what the operator says the machine's address is; Chromium is sent to this machine instead
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const dataPath = path.resolve(".tmp", `helia-host-browser-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const question = "What is the password?";
    const answer = "open sesame";

    let router: MockHttpRouter;
    let host: PKCType;
    let community: LocalCommunity;
    let pageServer: http.Server;
    let pageUrl: string;
    let browser: Browser;
    const contexts: BrowserContext[] = [];
    const postsOfTheHost: string[] = [];
    let firstReader: Page;
    let postOfFirstReader: { cid: string; title: string; authorAddress: string };

    const makeHost = (appendAnnounce: string[]) =>
        PKC({
            kuboRpcClientsOptions: [],
            pubsubKuboRpcClientsOptions: [],
            httpRoutersOptions: [router.url],
            dataPath,
            resolveAuthorNames: false,
            publishInterval: 1000,
            updateInterval: 500,
            libp2pJsClientsOptions: [
                { key: "e2e-host", libp2pOptions: { addresses: { listen: [`/ip4/0.0.0.0/tcp/${port}/ws`], appendAnnounce } } }
            ]
        });
    const addressesOf = (pkc: PKCType) => Object.values(pkc.clients.libp2pJsClients)[0]._helia.libp2p.getMultiaddrs().map(String);

    const startCommunity = async (pkc: PKCType, address?: string) => {
        const created = (await pkc.createCommunity(address ? { address } : { title: "Hosted on Helia" })) as LocalCommunity;
        if (!address) await created.edit({ settings: { challenges: [{ name: "question", options: { question, answer } }] } });
        const updatedBefore = created.updatedAt;
        await created.start();
        await vi.waitFor(() => expect(created.updatedAt).to.be.a("number").and.not.equal(updatedBefore), { timeout: timeoutMs });
        return created;
    };

    const postCidsOf = (hosted: LocalCommunity) => {
        const pages = hosted.posts.pages;
        return ((pages?.hot ?? Object.values(pages ?? {})[0])?.comments ?? []).map((comment) => comment.cid);
    };
    const hostHasPost = (cid: string) => vi.waitFor(() => expect(postCidsOf(community)).to.include(cid), { timeout: timeoutMs });

    // From the host's own PKC, with the answer in the request
    const publishFromHost = async (title: string) => {
        const post = await host.createComment({
            communityAddress: community.address,
            signer: await host.createSigner(),
            title,
            content: "from the host",
            challengeRequest: { challengeAnswers: { "0": answer } }
        });
        const verdict = new Promise<{ challengeSuccess: boolean }>((resolve) => post.once("challengeverification", resolve));
        await post.publish();
        expect((await verdict).challengeSuccess).to.equal(true);
        await post.stop();
        await hostHasPost(post.cid!);
        return post.cid!;
    };

    // A page with storage of its own, its node started
    const openReader = async () => {
        const context = await browser.newContext();
        contexts.push(context);
        const page = await context.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        await page.goto(pageUrl);
        await page
            .waitForFunction(() => globalThis.e2eReader !== undefined, undefined, { timeout: 30_000 })
            .catch(() => Promise.reject(new Error(`The reader page did not start: ${pageErrors.join("; ")}`)));
        await page.evaluate((routerUrl) => globalThis.e2eReader!.start({ router: routerUrl }), router.url);
        return page;
    };

    const inBrowser = async <Method extends keyof E2eReader>(
        page: Page,
        method: Method,
        args?: Parameters<E2eReader[Method]>[0]
    ): Promise<Awaited<ReturnType<E2eReader[Method]>>> => {
        try {
            return (await page.evaluate(([name, given]) => (globalThis.e2eReader![name] as (given: unknown) => Promise<unknown>)(given), [
                method,
                args
            ] as const)) as Awaited<ReturnType<E2eReader[Method]>>;
        } catch (error) {
            const reported = await page.evaluate(() => globalThis.e2eReader!.errors()).catch((): string[] => []);
            throw new Error(
                `${method} failed in the browser: ${(error as Error).message.split("\n")[0]} [${[...new Set(reported)].join(", ")}]`
            );
        }
    };

    const wssAddressOfTheHost = /\/tls\/sni\/1-2-3-4\.[a-z0-9]+\.libp2p\.direct\/ws/;
    const expectOnlyWssToTheHost = async (page: Page) => {
        const connections = await inBrowser(page, "connections");
        expect(connections.length).to.be.greaterThan(0);
        for (const address of connections) expect(address).to.match(wssAddressOfTheHost);
    };

    beforeAll(async () => {
        router = new MockHttpRouter({ verifySignatures: true });
        await router.start();

        // A first run with no public address, which asks for no certificate, then the run that has one: as on a machine
        // whose certificate was issued before
        const firstRun = await makeHost([]);
        await giveAutoTlsCertificate(firstRun);
        await firstRun.destroy();
        host = await makeHost([`/ip4/${publicIp}/tcp/${port}/ws`]);
        host.on("error", (error) => console.error("host error", error));
        expect(addressesOf(host).some((address) => wssAddressOfTheHost.test(address))).to.equal(true);

        community = await startCommunity(host);
        postsOfTheHost.push(await publishFromHost("first post of the host"), await publishFromHost("second post of the host"));

        const { outputFiles } = await build({
            entryPoints: [path.join(here, "helia-host-browser.page.ts")],
            bundle: true,
            format: "esm",
            platform: "browser",
            conditions: ["browser"],
            mainFields: ["browser", "module", "main"],
            define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
            write: false,
            logLevel: "error"
        });
        // Loopback counts as a secure context, which crypto.subtle needs
        pageServer = http.createServer((req, res) => {
            if (req.url === "/reader.js") res.writeHead(200, { "content-type": "text/javascript" }).end(outputFiles[0].contents);
            else
                res.writeHead(200, { "content-type": "text/html" }).end(
                    '<!doctype html><script>globalThis.process ??= { env: {} }</script><script type="module" src="/reader.js"></script>'
                );
        });
        await new Promise<void>((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
        pageUrl = `http://127.0.0.1:${(pageServer.address() as AddressInfo).port}/`;
        browser = await chromium.launch({
            ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}),
            args: ["--host-resolver-rules=MAP * 127.0.0.1", "--ignore-certificate-errors", "--no-sandbox", "--disable-dev-shm-usage"]
        });
    }, 180_000);

    afterAll(async () => {
        for (const context of contexts) await context.close().catch((): void => undefined);
        await browser?.close();
        if (pageServer) await new Promise<void>((resolve) => pageServer.close(() => resolve()));
        await host?.destroy();
        await router?.destroy();
        fs.rmSync(dataPath, { recursive: true, force: true });
    }, 120_000);

    it("loads the community and a post, over WebSocket Secure at the address the host announced", async () => {
        firstReader = await openReader();
        const loaded = await inBrowser(firstReader, "loadCommunity", {
            address: community.address,
            untilPostCids: postsOfTheHost,
            timeoutMs
        });
        expect(loaded.title).to.equal("Hosted on Helia");
        expect(loaded.postCids).to.include.members(postsOfTheHost);

        const post = await inBrowser(firstReader, "loadComment", { cid: postsOfTheHost[0], timeoutMs });
        expect(post.title).to.equal("first post of the host");
        expect(post.content).to.equal("from the host");
        expect(post.updatedAt).to.be.a("number");
        await expectOnlyWssToTheHost(firstReader);
    });

    it("is refused a post when it answers the community's challenge wrong", async () => {
        const refused = await inBrowser(firstReader, "publishPost", {
            address: community.address,
            title: "a post with the wrong answer",
            content: "from a browser",
            answer: "open says me",
            timeoutMs
        });
        expect(refused.challenges).to.deep.equal([{ type: "text/plain", challenge: question }]);
        expect(refused.challengeSuccess).to.equal(false);
        expect(refused.challengeErrors).to.have.property("0");
        expect(refused.cid).to.equal(undefined);
    });

    it("publishes a post by answering the challenge, and the host has it", async () => {
        const title = "a post from the first browser";
        const published = await inBrowser(firstReader, "publishPost", {
            address: community.address,
            title,
            content: "from a browser",
            answer,
            timeoutMs
        });
        expect(published.challenges).to.deep.equal([{ type: "text/plain", challenge: question }]);
        expect(published.challengeSuccess, JSON.stringify(published)).to.equal(true);
        expect(published.cid).to.be.a("string");
        postOfFirstReader = { cid: published.cid!, title, authorAddress: published.authorAddress };
        await hostHasPost(postOfFirstReader.cid);
    });

    it("gives another browser the post the first one published", async () => {
        const secondReader = await openReader();
        const everyPost = [...postsOfTheHost, postOfFirstReader.cid];
        const loaded = await inBrowser(secondReader, "loadCommunity", { address: community.address, untilPostCids: everyPost, timeoutMs });
        expect(loaded.postCids).to.include.members(everyPost);

        const post = await inBrowser(secondReader, "loadComment", { cid: postOfFirstReader.cid, timeoutMs });
        expect(post.title).to.equal(postOfFirstReader.title);
        expect(post.authorAddress).to.equal(postOfFirstReader.authorAddress);
        expect(post.updatedAt).to.be.a("number");
        await expectOnlyWssToTheHost(secondReader);
    });

    describe("after the host restarts", () => {
        beforeAll(async () => {
            const peerIdBefore = Object.values(host.clients.libp2pJsClients)[0]._helia.libp2p.peerId.toString();
            await host.destroy();
            host = await makeHost([`/ip4/${publicIp}/tcp/${port}/ws`]);
            host.on("error", (error) => console.error("host error", error));
            // The same node: its address, and so what the router and the browsers know of it, still holds
            expect(Object.values(host.clients.libp2pJsClients)[0]._helia.libp2p.peerId.toString()).to.equal(peerIdBefore);
            community = await startCommunity(host, community.address);
        }, 180_000);

        it("gives a new browser every post from before", async () => {
            const newReader = await openReader();
            const everyPost = [...postsOfTheHost, postOfFirstReader.cid];
            const loaded = await inBrowser(newReader, "loadCommunity", { address: community.address, untilPostCids: everyPost, timeoutMs });
            expect(loaded.postCids).to.include.members(everyPost);
            const post = await inBrowser(newReader, "loadComment", { cid: postOfFirstReader.cid, timeoutMs });
            expect(post.title).to.equal(postOfFirstReader.title);
            await expectOnlyWssToTheHost(newReader);
        });

        it("takes a post from a browser that was connected before the restart", async () => {
            const published = await inBrowser(firstReader, "publishPost", {
                address: community.address,
                title: "a post after the restart",
                content: "from a browser",
                answer,
                timeoutMs
            });
            expect(published.challengeSuccess, JSON.stringify(published)).to.equal(true);
            await hostHasPost(published.cid!);
            const loaded = await inBrowser(firstReader, "loadCommunity", {
                address: community.address,
                untilPostCids: [published.cid!],
                timeoutMs
            });
            expect(loaded.postCids).to.include(published.cid);
        });
    });
});
