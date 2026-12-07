import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import Logger from "@pkcprotocol/pkc-logger";
import { getThumbnailPropsOfLink } from "../../../dist/node/runtime/node/util.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";

// getThumbnailPropsOfLink fetches links that anonymous authors post, from the machine running the community.
// A local origin server plays the linked site and a local HTTP proxy plays settings.fetchThumbnailUrlsProxyUrl.
// Links use a .example hostname, which never resolves, so the page can only be reached through the proxy.

const OG_PAGE = `<!doctype html><html><head><title>Linked page</title>
<meta property="og:image" content="https://images.example/thumbnail.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
</head><body><p>hello</p></body></html>`;

const HUGE_PAGE_BYTES = 50 * 1024 * 1024;

const testLog = Logger({ namespace: "pkc-js:test:get-thumbnail-props-of-link" });

const createFakeCommunity = () => {
    const emit = vi.fn();
    const community = { _log: testLog, address: "thumbnail-test.bso", emit } as unknown as RemoteCommunity;
    return { community, emit };
};

describe("getThumbnailPropsOfLink", () => {
    let origin: http.Server;
    let proxy: http.Server;
    let originPort: number;
    let proxyUrl: string;
    const originRequests: string[] = [];
    const proxyRequests: string[] = [];
    let hugePageBytesSent = 0;

    beforeAll(async () => {
        origin = http.createServer((req, res) => {
            originRequests.push(req.url!);
            if (req.url === "/page") {
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.end(OG_PAGE);
            } else if (req.url === "/relative-og-image") {
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.end(OG_PAGE.replace("https://images.example/thumbnail.png", "/images/thumbnail.png"));
            } else if (req.url === "/redirect-to-loopback") {
                res.writeHead(302, { location: `http://127.0.0.1:${originPort}/page` });
                res.end();
            } else if (req.url === "/huge") {
                // og:image comes first, then 50 MB more of the same <head>
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.write(OG_PAGE.slice(0, OG_PAGE.indexOf("</head>")));
                const padding = Buffer.from(`<meta name="padding" content="${"x".repeat(1000)}">\n`);
                const writeMore = (): void => {
                    while (hugePageBytesSent < HUGE_PAGE_BYTES) {
                        hugePageBytesSent += padding.length;
                        if (!res.write(padding)) {
                            res.once("drain", writeMore);
                            return;
                        }
                    }
                    res.end("</head><body></body></html>");
                };
                res.on("close", () => res.removeListener("drain", writeMore));
                writeMore();
            } else {
                res.writeHead(404);
                res.end();
            }
        });
        // Every host the proxy is asked for is served by the local origin
        proxy = http.createServer((req, res) => {
            proxyRequests.push(req.url!);
            const target = new URL(req.url!);
            const upstream = http.request(
                { host: "127.0.0.1", port: originPort, path: target.pathname + target.search, method: req.method, headers: req.headers },
                (upstreamRes) => {
                    res.writeHead(upstreamRes.statusCode!, upstreamRes.headers);
                    upstreamRes.pipe(res);
                }
            );
            upstream.on("error", () => res.destroy());
            res.on("close", () => upstream.destroy());
            req.pipe(upstream);
        });
        proxy.on("connect", (req, clientSocket: net.Socket, head) => {
            proxyRequests.push(`CONNECT ${req.url}`);
            const upstream = net.connect(originPort, "127.0.0.1", () => {
                clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                upstream.write(head);
                upstream.pipe(clientSocket);
                clientSocket.pipe(upstream);
            });
            upstream.on("error", () => clientSocket.destroy());
            upstream.on("close", () => clientSocket.destroy());
            clientSocket.on("error", () => upstream.destroy());
            clientSocket.on("close", () => upstream.destroy());
        });
        await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
        await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
        originPort = (origin.address() as AddressInfo).port;
        proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        origin.closeAllConnections();
        proxy.closeAllConnections();
        await new Promise((resolve) => origin.close(resolve));
        await new Promise((resolve) => proxy.close(resolve));
    });

    it("fetches the link through settings.fetchThumbnailUrlsProxyUrl", async () => {
        const { community, emit } = createFakeCommunity();
        proxyRequests.length = 0;

        const props = await getThumbnailPropsOfLink("http://thumbnail-proxy-test.example/page", community, proxyUrl);

        expect(emit).not.toHaveBeenCalled();
        expect(proxyRequests.some((request) => request.includes("thumbnail-proxy-test.example"))).to.equal(true);
        expect(props).to.deep.equal({
            thumbnailUrl: "https://images.example/thumbnail.png",
            thumbnailUrlWidth: 1200,
            thumbnailUrlHeight: 630
        });
    });

    it("resolves a relative og:image against the page URL", async () => {
        const { community, emit } = createFakeCommunity();

        const props = await getThumbnailPropsOfLink("http://thumbnail-relative-test.example/relative-og-image", community, proxyUrl);

        expect(emit).not.toHaveBeenCalled();
        expect(props).to.deep.equal({
            thumbnailUrl: "http://thumbnail-relative-test.example/images/thumbnail.png",
            thumbnailUrlWidth: 1200,
            thumbnailUrlHeight: 630
        });
    });

    it("does not fetch a link to a private address", async () => {
        const { community, emit } = createFakeCommunity();
        originRequests.length = 0;

        const props = await getThumbnailPropsOfLink(`http://127.0.0.1:${originPort}/page`, community);

        expect(props).to.equal(undefined);
        expect(originRequests).to.deep.equal([]);
        expect(emit).toHaveBeenCalledOnce();
        expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
    });

    it("does not follow a redirect to a private address", async () => {
        const { community, emit } = createFakeCommunity();
        originRequests.length = 0;

        const props = await getThumbnailPropsOfLink("http://thumbnail-redirect-test.example/redirect-to-loopback", community, proxyUrl);

        expect(props).to.equal(undefined);
        expect(originRequests).to.deep.equal(["/redirect-to-loopback"]);
        expect(emit).toHaveBeenCalledOnce();
        expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
    });

    it("stops reading a huge page after the first 2 MB", async () => {
        const { community, emit } = createFakeCommunity();
        hugePageBytesSent = 0;

        const props = await getThumbnailPropsOfLink("http://thumbnail-huge-test.example/huge", community, proxyUrl);

        expect(emit).not.toHaveBeenCalled();
        expect(props?.thumbnailUrl).to.equal("https://images.example/thumbnail.png");
        // 2 MB read, plus what the socket buffers held when the read stopped
        expect(hugePageBytesSent).to.be.greaterThan(0);
        expect(hugePageBytesSent).to.be.lessThan(10 * 1024 * 1024);
    });
});
