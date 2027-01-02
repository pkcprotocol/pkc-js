// Drives browser-read.entry.mjs in Chromium (issue #763): node browser-read.mjs <host ws multiaddr through the proxy> <board.json> [samples]
import http from "node:http";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const [hostAddress, boardFile, samplesArg] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const board = JSON.parse(readFileSync(boardFile, "utf8"));
const bundle = await build({
    entryPoints: [path.join(here, "browser-read.entry.mjs")],
    bundle: true,
    format: "iife",
    platform: "browser",
    write: false,
    define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
    logLevel: "error"
});
const script = bundle.outputFiles[0].text;
const server = http.createServer((request, response) => {
    if (request.url === "/app.js") response.setHeader("content-type", "text/javascript").end(script);
    else response.setHeader("content-type", "text/html").end('<!doctype html><script src="/app.js"></script>');
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch();
const page = await browser.newPage();
page.on("pageerror", (error) => console.error("page error", error.message));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction(() => typeof window.runReader === "function");
const results = await page.evaluate((params) => window.runReader(params), {
    hostAddress,
    cids: board.samples.posts,
    samples: Number(samplesArg ?? 7)
});
console.log(JSON.stringify(results));
await browser.close();
server.close();
process.exit(0);
