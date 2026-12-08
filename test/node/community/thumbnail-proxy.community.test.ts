import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mockPKC, publishRandomPost, createSubWithNoChallenge, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import {
    createThumbnailLinkServers,
    THUMBNAIL_TEST_HTTP_IMAGE_HOST,
    THUMBNAIL_TEST_IMAGE_HEIGHT,
    THUMBNAIL_TEST_IMAGE_WIDTH,
    type ThumbnailLinkServers
} from "../../helpers/thumbnail-link-servers.js";

import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";

// A running community with settings.fetchThumbnailUrls and settings.fetchThumbnailUrlsProxyUrl, and a post with
// a link published to it. The link and its og:image are on .example hostnames, which never resolve, so the
// thumbnail can only come back if both the page and the image were fetched through the proxy. The servers are
// local (test/helpers/thumbnail-link-servers.ts), so the test does not need the network.

describe("settings.fetchThumbnailUrlsProxyUrl", () => {
    let pkc: PKC;
    let community: LocalCommunity | RpcLocalCommunity;
    let servers: ThumbnailLinkServers;

    beforeAll(async () => {
        servers = await createThumbnailLinkServers();
        pkc = await mockPKC();
        community = await createSubWithNoChallenge({}, pkc);
        await community.edit({
            settings: { ...community.settings!, fetchThumbnailUrls: true, fetchThumbnailUrlsProxyUrl: servers.proxyUrl }
        });
        expect(community.settings!.fetchThumbnailUrls).to.equal(true);
        expect(community.settings!.fetchThumbnailUrlsProxyUrl).to.equal(servers.proxyUrl);

        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
    });

    afterAll(async () => {
        try {
            await community?.delete();
            await pkc?.destroy();
        } finally {
            await servers?.close();
        }
    });

    it("a post's link is fetched through the proxy, and the post gets the thumbnail the page declares", async () => {
        servers.reset();
        const link = "http://thumbnail-community-page-test.example/page";

        const post = await publishRandomPost({ communityAddress: community.address, pkc, postProps: { link } });

        expect(post.link).to.equal(link);
        expect(post.thumbnailUrl).to.equal("https://images.example/thumbnail.png");
        expect(post.thumbnailUrlWidth).to.equal(1200);
        expect(post.thumbnailUrlHeight).to.equal(630);
        expect(servers.proxyRequests.some((request) => request.includes("thumbnail-community-page-test.example"))).to.equal(true);
        expect(servers.originRequestUrls()).to.deep.equal(["/page"]);
        expect(servers.directOriginRequestUrls()).to.deep.equal([]);
    });

    it("a post's link and its og:image are fetched through the proxy when the page declares no image dimensions", async () => {
        servers.reset();
        const link = "http://thumbnail-community-test.example/page-without-dimensions";

        const post = await publishRandomPost({ communityAddress: community.address, pkc, postProps: { link } });

        expect(post.link).to.equal(link);
        expect(post.thumbnailUrl).to.equal(`http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png`);
        expect(post.thumbnailUrlWidth).to.equal(THUMBNAIL_TEST_IMAGE_WIDTH);
        expect(post.thumbnailUrlHeight).to.equal(THUMBNAIL_TEST_IMAGE_HEIGHT);
        expect(servers.proxyRequests.some((request) => request.includes("thumbnail-community-test.example"))).to.equal(true);
        expect(servers.proxyRequests.some((request) => request.includes(THUMBNAIL_TEST_HTTP_IMAGE_HOST))).to.equal(true);
        expect(servers.originRequestUrls()).to.deep.equal(["/page-without-dimensions", "/image.png"]);
        expect(servers.directOriginRequestUrls()).to.deep.equal([]);
    });
});
