import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import type { PinnedFetchOptions } from "linkpeek/node";
import { getThumbnailPropsOfLink } from "../../../dist/node/runtime/node/util.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";
import {
    createThumbnailLinkServers,
    THUMBNAIL_TEST_HTTP_IMAGE_HOST,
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
        await servers.close();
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
    });
});
