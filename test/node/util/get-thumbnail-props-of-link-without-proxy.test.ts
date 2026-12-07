import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { getThumbnailPropsOfLink } from "../../../dist/node/runtime/node/util.js";
import type { RemoteCommunity } from "../../../dist/node/community/remote-community.js";
import {
    createThumbnailLinkServers,
    THUMBNAIL_TEST_HTTP_IMAGE_HOST,
    THUMBNAIL_TEST_IMAGE_HEIGHT,
    THUMBNAIL_TEST_IMAGE_WIDTH,
    type ThumbnailLinkServers
} from "../../helpers/thumbnail-link-servers.js";

// Without settings.fetchThumbnailUrlsProxyUrl, getThumbnailPropsOfLink fetches through linkpeek's createPinnedFetch,
// which refuses the loopback address the local test origin listens on. This file swaps it for a fetch that sends
// THUMBNAIL_TEST_HTTP_IMAGE_HOST to that origin, so the path without a proxy can be tested.

const testState = vi.hoisted(() => ({ originPort: 0 }));

vi.mock("linkpeek/node", async (importOriginal) => ({
    ...(await importOriginal<typeof import("linkpeek/node")>()),
    createPinnedFetch: () =>
        ((input: string | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            if (url.hostname !== THUMBNAIL_TEST_HTTP_IMAGE_HOST) throw new Error(`This test only serves ${THUMBNAIL_TEST_HTTP_IMAGE_HOST}`);
            url.host = `127.0.0.1:${testState.originPort}`;
            return fetch(url, init);
        }) as typeof fetch
}));

const testLog = Logger({ namespace: "pkc-js:test:get-thumbnail-props-of-link-without-proxy" });

describe("getThumbnailPropsOfLink without a proxy", () => {
    let servers: ThumbnailLinkServers;

    beforeAll(async () => {
        servers = await createThumbnailLinkServers();
        testState.originPort = servers.originPort;
    });

    afterAll(async () => {
        await servers.close();
    });

    it("closes the connection to an image host that stalls after the header", async () => {
        const emit = vi.fn();
        const community = { _log: testLog, address: "thumbnail-test.bso", emit } as unknown as RemoteCommunity;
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
