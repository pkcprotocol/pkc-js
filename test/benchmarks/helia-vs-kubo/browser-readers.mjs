// Browser readers for seed-bench.mjs (issue #708): Chromium pages running pkc-js's browser build (browser-reader.page.mjs),
// which reach the host only over WebSocket Secure, at the name it announces to the router. Plus what both hosts need for
// that: a certificate, and a TLS proxy for Kubo, which takes no certificate of ours.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { createPrivateKey, webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { build } from "esbuild";
import { chromium } from "playwright";
import { procCpuMs } from "./common.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

// The name in the host's address. Chromium is told that it is this machine, and to accept the bench's certificate
export const hostName = "bench-host.libp2p.direct";

// RSA 2048, what AutoTLS asks for
export async function makeCertificate(dir) {
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
    x509.cryptoProvider.set(webcrypto);
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const day = 24 * 60 * 60 * 1000;
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
        name: `CN=${hostName}`,
        notBefore: new Date(Date.now() - day),
        notAfter: new Date(Date.now() + 30 * day),
        signingAlgorithm: algorithm,
        keys,
        extensions: [new x509.SubjectAlternativeNameExtension([{ type: "dns", value: hostName }])]
    });
    const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey));
    const pem = {
        cert: certificate.toString("pem"),
        key: createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs8" })
    };
    const files = { certPath: path.join(dir, "cert.pem"), keyPath: path.join(dir, "key.pem") };
    fs.writeFileSync(files.certPath, pem.cert);
    fs.writeFileSync(files.keyPath, pem.key, { mode: 0o600 });
    return { ...pem, ...files };
}

// Ends TLS in front of Kubo's plain /ws listener, as `bitsocial reachability setup` has Caddy do. A process of its own, so its
// CPU can be told apart from the host's
export async function startTlsProxy({ certPath, keyPath, port, targetPort }) {
    const child = spawn(process.execPath, [path.join(here, "tls-proxy.mjs"), certPath, keyPath, String(port), String(targetPort)], {
        stdio: ["ignore", "pipe", "inherit"]
    });
    await new Promise((resolve, reject) => {
        child.stdout.once("data", resolve);
        child.once("exit", (code) => reject(new Error(`The TLS proxy exited with ${code} before it was ready`)));
    });
    return { cpuMs: () => procCpuMs(child.pid), stop: () => child.kill("SIGTERM") };
}

export async function startBrowserReaders({ routerUrl, timeoutMs = 120_000 }) {
    const { outputFiles } = await build({
        entryPoints: [path.join(here, "browser-reader.page.mjs")],
        bundle: true,
        format: "esm",
        platform: "browser",
        conditions: ["browser"],
        mainFields: ["browser", "module", "main"],
        define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
        minify: true,
        write: false,
        logLevel: "error"
    });
    // Loopback counts as a secure context, which crypto.subtle needs
    const pageServer = http.createServer((req, res) => {
        if (req.url === "/reader.js") res.writeHead(200, { "content-type": "text/javascript" }).end(outputFiles[0].contents);
        else
            res.writeHead(200, { "content-type": "text/html" }).end(
                '<!doctype html><script>globalThis.process ??= { env: {} }</script><script type="module" src="/reader.js"></script>'
            );
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;
    const browser = await chromium.launch({
        args: [`--host-resolver-rules=MAP ${hostName} 127.0.0.1`, "--ignore-certificate-errors"]
    });

    return {
        // `count` readers with their node running, and nothing loaded yet
        async open(count) {
            const contexts = [];
            const pages = [];
            for (let i = 0; i < count; i++) {
                const context = await browser.newContext(); // storage of its own
                const page = await context.newPage();
                const pageErrors = [];
                page.on("pageerror", (error) => pageErrors.push(error.message));
                await page.goto(pageUrl);
                await page
                    .waitForFunction(() => globalThis.benchReader !== undefined, undefined, { timeout: 30_000 })
                    .catch(() => Promise.reject(new Error(`The reader page did not start: ${pageErrors.join("; ")}`)));
                await page.evaluate((options) => globalThis.benchReader.start(options), { router: routerUrl });
                contexts.push(context);
                pages.push(page);
            }
            const onEach = (method, { only, ...options }) =>
                Promise.all(
                    (only === undefined ? pages : [pages[only]]).map(async (page) => {
                        try {
                            return await page.evaluate(
                                ([name, args]) => globalThis.benchReader[name](args),
                                [method, { timeoutMs, ...options }]
                            );
                        } catch (error) {
                            const reported = await page.evaluate(() => globalThis.benchReader.errors()).catch(() => []);
                            return { error: `${String(error?.message ?? error).split("\n")[0]} ${[...new Set(reported)].join(", ")}` };
                        }
                    })
                );
            return {
                load: (options) => onEach("load", options),
                publish: (options) => onEach("publish", options),
                close: () => Promise.all(contexts.map((context) => context.close()))
            };
        },
        async stop() {
            await browser.close();
            await new Promise((resolve) => pageServer.close(resolve));
        }
    };
}
