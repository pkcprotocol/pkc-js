import net, { type AddressInfo } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import type { PinnedFetchOptions } from "linkpeek/node";
import { getThumbnailPropsOfLink } from "../../../dist/node/runtime/node/util.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";
import {
    createThumbnailLinkServers,
    THUMBNAIL_TEST_HTTP_IMAGE_HOST,
    THUMBNAIL_TEST_HTTPS_IMAGE_HOST,
    THUMBNAIL_TEST_HTTPS_PAGE_HOST,
    THUMBNAIL_TEST_IMAGE_HEIGHT,
    THUMBNAIL_TEST_IMAGE_WIDTH,
    THUMBNAIL_TEST_PRIVATE_DNS_HOST,
    type ThumbnailLinkServers
} from "../../helpers/thumbnail-link-servers.js";

// Without settings.fetchThumbnailUrlsProxyUrl, getThumbnailPropsOfLink fetches through linkpeek's createPinnedFetch.
// The real createPinnedFetch runs here; only its DNS lookup is replaced, so that test hostnames resolve to a public
// address (routed to the local origin) or, for THUMBNAIL_TEST_PRIVATE_DNS_HOST, to 127.0.0.1. Whatever options the
// code passes to createPinnedFetch are kept. See test/helpers/thumbnail-link-servers.ts.

vi.mock("linkpeek/node", async (importOriginal) => {
    const linkpeekNode = await importOriginal<typeof import("linkpeek/node")>();
    const { lookupThumbnailTestHost } = await import("../../helpers/thumbnail-link-servers.js");
    return {
        ...linkpeekNode,
        createPinnedFetch: (options?: PinnedFetchOptions) => linkpeekNode.createPinnedFetch({ ...options, lookup: lookupThumbnailTestHost })
    };
});

const testLog = Logger({ namespace: "pkc-js:test:get-thumbnail-props-of-link-without-proxy" });

// Short enough to keep the stalled-host tests fast; the community always uses the 10 s default
const SHORT_TIMEOUT_MS = 500;

const createFakeCommunity = () => {
    const emit = vi.fn();
    const community = { _log: testLog, address: "thumbnail-test.bso", emit } as unknown as RemoteCommunity;
    return { community, emit };
};

describe("getThumbnailPropsOfLink without a proxy", () => {
    let servers: ThumbnailLinkServers;

    beforeAll(async () => {
        servers = await createThumbnailLinkServers();
    });

    afterAll(async () => {
        await servers?.close();
    });

    beforeEach(() => {
        servers.reset();
    });

    it("gets the thumbnail of a page and probes its og:image", async () => {
        const { community, emit } = createFakeCommunity();

        const props = await getThumbnailPropsOfLink("http://thumbnail-pinned-test.example/page-without-dimensions", community);

        expect(emit).not.toHaveBeenCalled();
        expect(servers.originRequestUrls()).to.deep.equal(["/page-without-dimensions", "/image.png"]);
        expect(props).to.deep.equal({
            thumbnailUrl: `http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png`,
            thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
            thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
        });
    });

    it("gets an https page and probes its https og:image", async () => {
        const { community, emit } = createFakeCommunity();

        const props = await getThumbnailPropsOfLink(`https://${THUMBNAIL_TEST_HTTPS_PAGE_HOST}/page-without-dimensions`, community);

        expect(emit).not.toHaveBeenCalled();
        expect(servers.originRequests.map(({ url, secure }) => ({ url, secure }))).to.deep.equal([
            { url: "/page-without-dimensions", secure: true },
            { url: "/image.png", secure: true }
        ]);
        expect(props).to.deep.equal({
            thumbnailUrl: `https://${THUMBNAIL_TEST_HTTPS_IMAGE_HOST}/image.png`,
            thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
            thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
        });
    });

    describe("hostnames that resolve to a private address", () => {
        it("does not fetch a page whose hostname resolves to 127.0.0.1", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(`http://${THUMBNAIL_TEST_PRIVATE_DNS_HOST}/page`, community);

            expect(props).to.equal(undefined);
            expect(servers.originRequestUrls()).to.deep.equal([]);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
            // Refused by the DNS answer: the hostname itself passes validateUrl
            expect(emit.mock.calls[0][1].details.error.code).to.equal("PRIVATE_NETWORK_BLOCKED");
        });

        it("does not probe an og:image whose hostname resolves to 127.0.0.1", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-pinned-test.example/page-with-private-dns-og-image", community);

            expect(props).to.equal(undefined);
            expect(servers.originRequestUrls()).to.deep.equal(["/page-with-private-dns-og-image"]);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
            expect(emit.mock.calls[0][1].details.error.code).to.equal("PRIVATE_NETWORK_BLOCKED");
        });
    });

    describe("limits", () => {
        it("closes the connection to an image host that stalls after the header", async () => {
            const { community, emit } = createFakeCommunity();
            const link = `http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/stalled-image.png`;

            const props = await getThumbnailPropsOfLink(link, community);

            expect(emit).not.toHaveBeenCalled();
            expect(props).to.deep.equal({
                thumbnailUrl: link,
                thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
                thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
            });
            expect(servers.originRequestUrls()).to.deep.equal(["/stalled-image.png"]);
            await vi.waitFor(() => expect(servers.originRequests[0].connectionClosed).to.equal(true), { timeout: 2000 });
        });

        it("gives up on a page that never finishes and closes its connection", { timeout: 10_000 }, async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-stalled-page-test.example/stalled-page", community, undefined, {
                timeoutMs: SHORT_TIMEOUT_MS
            });

            expect(props).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
            expect(emit.mock.calls[0][1].details.error.code).to.equal("TIMEOUT");
            expect(servers.originRequestUrls()).to.deep.equal(["/stalled-page"]);
            await vi.waitFor(() => expect(servers.originRequests[0].connectionClosed).to.equal(true), { timeout: 2000 });
        });

        it("gives up on an image that stalls before its header and closes its connection", { timeout: 10_000 }, async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(
                `http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image-stalled-before-header.png`,
                community,
                undefined,
                { timeoutMs: SHORT_TIMEOUT_MS }
            );

            expect(props).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
            expect(emit.mock.calls[0][1].details.error.message).to.equal(`Fetching the image took longer than ${SHORT_TIMEOUT_MS} ms`);
            expect(servers.originRequestUrls()).to.deep.equal(["/image-stalled-before-header.png"]);
            await vi.waitFor(() => expect(servers.originRequests[0].connectionClosed).to.equal(true), { timeout: 2000 });
        });

        it("stops reading an image that has no readable dimensions in its first 2 MB", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(`http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/huge-image.jpg`, community);

            expect(props).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
            expect(emit.mock.calls[0][1].details.error.message).to.equal("The image has no readable dimensions in its first 2000000 bytes");
            await vi.waitFor(() => expect(servers.originRequests[0].connectionClosed).to.equal(true), { timeout: 2000 });
            // /huge-image.jpg is 50 MB: 2 MB read, plus what the socket buffers held when the read stopped
            expect(servers.originRequests[0].bytesSent).to.be.greaterThan(2_000_000);
            expect(servers.originRequests[0].bytesSent).to.be.lessThan(10 * 1024 * 1024);
        });

        it("does not follow a page that redirects more than 5 times", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-redirect-test.example/redirect/6/page", community);

            expect(props).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
            // The first request and 5 redirects, and not the 6th redirect to /page
            expect(servers.originRequestUrls()).to.deep.equal([
                "/redirect/6/page",
                "/redirect/5/page",
                "/redirect/4/page",
                "/redirect/3/page",
                "/redirect/2/page",
                "/redirect/1/page"
            ]);
        });

        it("does not follow an image that redirects more than 5 times", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(`http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/redirect/6/image.png`, community);

            expect(props).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
            expect(servers.originRequestUrls()).to.deep.equal([
                "/redirect/6/image.png",
                "/redirect/5/image.png",
                "/redirect/4/image.png",
                "/redirect/3/image.png",
                "/redirect/2/image.png",
                "/redirect/1/image.png"
            ]);
        });

        // The page never ends and its padding compresses about a thousandfold, so the thumbnail only comes back
        // if the 2 MB cap counts decompressed bytes
        for (const [encoding, path] of [
            ["gzip", "/endless-gzip-page"],
            ["brotli", "/endless-brotli-page"]
        ]) {
            it(`stops inflating a ${encoding} page at 2 MB`, { timeout: 10_000 }, async () => {
                const { community, emit } = createFakeCommunity();

                const props = await getThumbnailPropsOfLink(`http://thumbnail-compressed-test.example${path}`, community, undefined, {
                    timeoutMs: 4000
                });

                expect(emit).not.toHaveBeenCalled();
                expect(props).to.deep.equal({
                    thumbnailUrl: "https://images.example/thumbnail.png",
                    thumbnailUrlWidth: 1200,
                    thumbnailUrlHeight: 630
                });
                expect(servers.originRequestUrls()).to.deep.equal([path]);
                await vi.waitFor(() => expect(servers.originRequests[0].connectionClosed).to.equal(true), { timeout: 2000 });
            });
        }

        it("rejects an og:image URL longer than 2,000 characters", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-long-og-image-test.example/page-with-long-og-image", community);

            expect(props).to.equal(undefined);
            expect(servers.originRequestUrls()).to.deep.equal(["/page-with-long-og-image"]);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
        });

        for (const [label, path] of [
            ["is 0", "/page-with-zero-width"],
            ["is above 100,000", "/page-with-huge-width"]
        ]) {
            it(`probes dimensions when og:image:width ${label} instead of returning it`, async () => {
                const { community, emit } = createFakeCommunity();

                const props = await getThumbnailPropsOfLink(`http://thumbnail-zero-width-test.example${path}`, community);

                expect(emit).not.toHaveBeenCalled();
                expect(servers.originRequestUrls()).to.deep.equal([path, "/image.png"]);
                expect(props).to.deep.equal({
                    thumbnailUrl: `http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png`,
                    thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
                    thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
                });
            });
        }

        for (const [label, rawResponse] of [
            ["an out-of-range HTTP status code (999)", "HTTP/1.1 999 X\r\nContent-Length: 0\r\n\r\n"],
            ["a reason phrase with a control byte", "HTTP/1.1 200 a\x01b\r\nContent-Length: 0\r\n\r\n"]
        ]) {
            it(`emits the thumbnail error and returns undefined on ${label}`, async () => {
                const rawServer = net.createServer((socket) => {
                    socket.on("error", () => {});
                    socket.once("data", () => {
                        socket.end(rawResponse);
                    });
                });
                await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
                const rawPort = (rawServer.address() as AddressInfo).port;
                const { community, emit } = createFakeCommunity();

                try {
                    const props = await getThumbnailPropsOfLink(
                        `http://thumbnail-bad-status-test.example:${rawPort}/`,
                        community,
                        undefined,
                        { timeoutMs: SHORT_TIMEOUT_MS }
                    );

                    expect(props).to.equal(undefined);
                    expect(emit).toHaveBeenCalledOnce();
                    expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
                    expect(emit.mock.calls[0][1].details.error.code).to.equal("FETCH_FAILED");
                } finally {
                    await new Promise<void>((resolve) => rawServer.close(() => resolve()));
                }
            });
        }
    });

    // A server can send its body in 1-byte chunks (Transfer-Encoding: chunked). Each case must finish well within the
    // timeout, without blocking the event loop (the node keeps handling pubsub and RPC) and without using hundreds of MB
    describe("a body sent in 1-byte chunks", () => {
        const ONE_BYTE_HOST = "thumbnail-one-byte-chunks-test.example";
        let rawServer: net.Server;
        let rawPort: number;
        const bodies: Record<string, { headers: string; body: string }> = {
            "/whitespace": { headers: "", body: " ".repeat(100_000) },
            "/large-page": {
                headers: "Content-Type: text/html\r\n",
                body: `<html><head><title>Large</title></head><body>${"a".repeat(2_000_000)}`
            },
            "/page-with-one-byte-image": {
                headers: "Content-Type: text/html\r\n",
                body: `<html><head><meta property="og:image" content="http://${ONE_BYTE_HOST}:PORT/image.jpg"></head></html>`
            },
            // A JPEG start followed by fill bytes: probe-image-size keeps reading to the 2 MB cap
            "/image.jpg": { headers: "Content-Type: image/jpeg\r\n", body: `\xff\xd8${"\xff".repeat(2_000_000)}` }
        };

        beforeAll(async () => {
            rawServer = net.createServer((socket) => {
                socket.on("error", () => {});
                socket.once("data", (request) => {
                    const path = request.toString("latin1").split(" ")[1];
                    const { headers, body } = bodies[path];
                    socket.write(`HTTP/1.1 200 OK\r\n${headers}Transfer-Encoding: chunked\r\n\r\n`);
                    const content = body.replace("PORT", String(rawPort));
                    let sent = 0;
                    const pump = (): void => {
                        while (sent < content.length) {
                            const piece = content.slice(sent, sent + 10_000);
                            sent += piece.length;
                            const framed = Array.from(piece, (character) => `1\r\n${character}\r\n`).join("");
                            if (!socket.write(Buffer.from(framed, "latin1"))) return void socket.once("drain", pump);
                        }
                        socket.end("0\r\n\r\n");
                    };
                    pump();
                });
            });
            await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
            rawPort = (rawServer.address() as AddressInfo).port;
        });

        afterAll(async () => {
            await new Promise<void>((resolve) => rawServer.close(() => resolve()));
        });

        const measure = async <T>(run: () => Promise<T>) => {
            const resolution = 10;
            const delay = monitorEventLoopDelay({ resolution });
            delay.enable();
            // Let the histogram tick before and after run() so it records a stall even at the very end.
            await wait(resolution * 2);
            const rssBefore = process.memoryUsage.rss();
            let peakRss = rssBefore;
            const sampler = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage.rss())), 5);
            const started = performance.now();
            try {
                const result = await run();
                const elapsedMs = performance.now() - started;
                await wait(resolution * 2);
                return {
                    result,
                    elapsedMs,
                    longestStallMs: delay.max / 1e6,
                    rssGrowthMb: (peakRss - rssBefore) / 1e6
                };
            } finally {
                clearInterval(sampler);
                delay.disable();
            }
        };

        it("decides a whitespace body without Content-Type is not a page", { timeout: 30_000 }, async () => {
            const { community, emit } = createFakeCommunity();

            const { result, elapsedMs, longestStallMs, rssGrowthMb } = await measure(() =>
                getThumbnailPropsOfLink(`http://${ONE_BYTE_HOST}:${rawPort}/whitespace`, community)
            );

            expect(result).to.equal(undefined);
            expect(emit).not.toHaveBeenCalled();
            expect(elapsedMs).to.be.lessThan(5_000);
            expect(longestStallMs).to.be.lessThan(500);
            expect(rssGrowthMb).to.be.lessThan(300);
        });

        it("reads a 2 MB page", { timeout: 30_000 }, async () => {
            const { community, emit } = createFakeCommunity();

            const { result, elapsedMs, longestStallMs, rssGrowthMb } = await measure(() =>
                getThumbnailPropsOfLink(`http://${ONE_BYTE_HOST}:${rawPort}/large-page`, community)
            );

            expect(result).to.equal(undefined);
            expect(emit).not.toHaveBeenCalled();
            expect(elapsedMs).to.be.lessThan(5_000);
            expect(longestStallMs).to.be.lessThan(500);
            expect(rssGrowthMb).to.be.lessThan(300);
        });

        it("gives up on an image without readable dimensions in its first 2 MB", { timeout: 30_000 }, async () => {
            const { community, emit } = createFakeCommunity();

            const { result, elapsedMs, longestStallMs, rssGrowthMb } = await measure(() =>
                getThumbnailPropsOfLink(`http://${ONE_BYTE_HOST}:${rawPort}/page-with-one-byte-image`, community)
            );

            expect(result).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
            expect(elapsedMs).to.be.lessThan(5_000);
            expect(longestStallMs).to.be.lessThan(500);
            expect(rssGrowthMb).to.be.lessThan(300);
        });
    });
});
