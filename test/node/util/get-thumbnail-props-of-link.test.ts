import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { getThumbnailPropsOfLink } from "../../../dist/node/runtime/node/util.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";
import {
    createThumbnailLinkServers,
    THUMBNAIL_TEST_HTTPS_IMAGE_HOST,
    THUMBNAIL_TEST_HTTPS_PAGE_HOST,
    THUMBNAIL_TEST_HTTP_IMAGE_HOST,
    THUMBNAIL_TEST_IMAGE_HEIGHT,
    THUMBNAIL_TEST_IMAGE_WIDTH,
    type ThumbnailLinkServers
} from "../../helpers/thumbnail-link-servers.js";

// getThumbnailPropsOfLink fetches links that anonymous authors post, from the machine running the community.
// Local origin servers play the linked sites and a local HTTP proxy plays settings.fetchThumbnailUrlsProxyUrl
// (see test/helpers/thumbnail-link-servers.ts). Links use .example hostnames, which never resolve, so a page or
// an image can only be reached through the proxy.

const testLog = Logger({ namespace: "pkc-js:test:get-thumbnail-props-of-link" });

const createFakeCommunity = () => {
    const emit = vi.fn();
    const community = { _log: testLog, address: "thumbnail-test.bso", emit } as unknown as RemoteCommunity;
    return { community, emit };
};

describe("getThumbnailPropsOfLink", () => {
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

    describe("with settings.fetchThumbnailUrlsProxyUrl", () => {
        it("fetches an http link through the proxy", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-proxy-test.example/page", community, servers.proxyUrl);

            expect(emit).not.toHaveBeenCalled();
            expect(servers.proxyRequests.some((request) => request.includes("thumbnail-proxy-test.example"))).to.equal(true);
            expect(servers.originRequestUrls()).to.deep.equal(["/page"]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.deep.equal({
                thumbnailUrl: "https://images.example/thumbnail.png",
                thumbnailUrlWidth: 1200,
                thumbnailUrlHeight: 630
            });
        });

        it("fetches an https link through a CONNECT tunnel on the proxy", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(`https://${THUMBNAIL_TEST_HTTPS_PAGE_HOST}/page`, community, servers.proxyUrl);

            expect(emit).not.toHaveBeenCalled();
            expect(servers.proxyRequests).to.deep.equal([`CONNECT ${THUMBNAIL_TEST_HTTPS_PAGE_HOST}:443`]);
            expect(servers.originRequests.map((request) => ({ url: request.url, secure: request.secure }))).to.deep.equal([
                { url: "/page", secure: true }
            ]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.deep.equal({
                thumbnailUrl: "https://images.example/thumbnail.png",
                thumbnailUrlWidth: 1200,
                thumbnailUrlHeight: 630
            });
        });

        it("probes the dimensions of an http og:image through the proxy", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(
                "http://thumbnail-probe-test.example/page-without-dimensions",
                community,
                servers.proxyUrl
            );

            expect(emit).not.toHaveBeenCalled();
            expect(servers.proxyRequests.some((request) => request.includes(THUMBNAIL_TEST_HTTP_IMAGE_HOST))).to.equal(true);
            expect(servers.originRequestUrls()).to.deep.equal(["/page-without-dimensions", "/image.png"]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.deep.equal({
                thumbnailUrl: `http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png`,
                thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
                thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
            });
        });

        it("probes the dimensions of an https og:image through a CONNECT tunnel on the proxy", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(
                `https://${THUMBNAIL_TEST_HTTPS_PAGE_HOST}/page-without-dimensions`,
                community,
                servers.proxyUrl
            );

            expect(emit).not.toHaveBeenCalled();
            expect(servers.proxyRequests).to.deep.equal([
                `CONNECT ${THUMBNAIL_TEST_HTTPS_PAGE_HOST}:443`,
                `CONNECT ${THUMBNAIL_TEST_HTTPS_IMAGE_HOST}:443`
            ]);
            expect(servers.originRequestUrls()).to.deep.equal(["/page-without-dimensions", "/image.png"]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.deep.equal({
                thumbnailUrl: `https://${THUMBNAIL_TEST_HTTPS_IMAGE_HOST}/image.png`,
                thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
                thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
            });
        });

        it("probes a link that is itself an image through the proxy", async () => {
            const { community, emit } = createFakeCommunity();
            const link = `http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png`;

            const props = await getThumbnailPropsOfLink(link, community, servers.proxyUrl);

            expect(emit).not.toHaveBeenCalled();
            expect(servers.originRequestUrls()).to.deep.equal(["/image.png"]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.deep.equal({
                thumbnailUrl: link,
                thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
                thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
            });
        });

        it("probes a body image instead of publishing its width and height attributes", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-body-image-test.example/body-image", community, servers.proxyUrl);

            expect(emit).not.toHaveBeenCalled();
            expect(servers.originRequestUrls()).to.deep.equal(["/body-image", "/image.png"]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.deep.equal({
                thumbnailUrl: "http://thumbnail-body-image-test.example/image.png",
                thumbnailUrlWidth: THUMBNAIL_TEST_IMAGE_WIDTH,
                thumbnailUrlHeight: THUMBNAIL_TEST_IMAGE_HEIGHT
            });
        });

        it("resolves a relative og:image against the page URL", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(
                "http://thumbnail-relative-test.example/relative-og-image",
                community,
                servers.proxyUrl
            );

            expect(emit).not.toHaveBeenCalled();
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.deep.equal({
                thumbnailUrl: "http://thumbnail-relative-test.example/images/thumbnail.png",
                thumbnailUrlWidth: 1200,
                thumbnailUrlHeight: 630
            });
        });

        it("does not follow a redirect to a private address", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(
                "http://thumbnail-redirect-test.example/redirect-to-loopback",
                community,
                servers.proxyUrl
            );

            expect(props).to.equal(undefined);
            expect(servers.originRequestUrls()).to.deep.equal(["/redirect-to-loopback"]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
        });

        it("emits the thumbnail error for a malformed proxy URL", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-proxy-test.example/page", community, "not a url");

            expect(props).to.equal(undefined);
            expect(servers.originRequestUrls()).to.deep.equal([]);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
        });

        it("stops reading a huge page after the first 2 MB", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink("http://thumbnail-huge-test.example/huge", community, servers.proxyUrl);

            expect(emit).not.toHaveBeenCalled();
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props?.thumbnailUrl).to.equal("https://images.example/thumbnail.png");
            // 2 MB read, plus what the socket buffers held when the read stopped
            expect(servers.hugePageBytesSent()).to.be.greaterThan(0);
            expect(servers.hugePageBytesSent()).to.be.lessThan(10 * 1024 * 1024);
        });
    });

    describe("private addresses", () => {
        it("does not fetch a link to a private address", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(`http://127.0.0.1:${servers.originPort}/page`, community);

            expect(props).to.equal(undefined);
            expect(servers.originRequestUrls()).to.deep.equal([]);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK");
        });

        // The two tests below cover the image-size probe (probe-image-size), which is a second fetch after the page

        it("does not fetch a link that is an image on a private address", async () => {
            const { community } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(`http://127.0.0.1:${servers.originPort}/image.png`, community);

            expect(servers.originRequestUrls()).to.deep.equal([]);
            expect(props).to.equal(undefined);
        });

        it("does not follow a redirect from an og:image to a private address", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(
                "http://thumbnail-redirecting-image-test.example/page-with-redirecting-og-image",
                community,
                servers.proxyUrl
            );

            expect(servers.originRequestUrls()).to.deep.equal(["/page-with-redirecting-og-image", "/redirect-image-to-loopback"]);
            expect(servers.directOriginRequestUrls()).to.deep.equal([]);
            expect(props).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
        });

        it("does not probe an og:image on a private address", async () => {
            const { community } = createFakeCommunity();

            await getThumbnailPropsOfLink(
                "http://thumbnail-private-image-test.example/page-with-private-og-image",
                community,
                servers.proxyUrl
            );

            expect(servers.originRequestUrls()).to.deep.equal(["/page-with-private-og-image"]);
        });

        it("does not return an og:image on a private address when the page gives its size", async () => {
            const { community, emit } = createFakeCommunity();

            const props = await getThumbnailPropsOfLink(
                "http://thumbnail-private-image-test.example/page-with-sized-private-og-image",
                community,
                servers.proxyUrl
            );

            expect(servers.originRequestUrls()).to.deep.equal(["/page-with-sized-private-og-image"]);
            expect(props).to.equal(undefined);
            expect(emit).toHaveBeenCalledOnce();
            expect(emit.mock.calls[0][1].code).to.equal("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK");
        });
    });
});
