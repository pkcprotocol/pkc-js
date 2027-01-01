import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { PinnedFetchOptions } from "linkpeek/node";
import {
    mockPKC,
    publishRandomPost,
    createSubWithNoChallenge,
    resolveWhenConditionIsTrue,
    isRpcFlagOn
} from "../../../dist/node/test/test-util.js";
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

// A running community with settings.fetchThumbnailUrls and no settings.fetchThumbnailUrlsProxyUrl, and a post with a
// link published to it. The thumbnail is fetched with the real createPinnedFetch from linkpeek/node; only its DNS
// lookup is replaced, so that the link's .example hostnames resolve to a public address that is routed to the local
// origin (see test/helpers/thumbnail-link-servers.ts). The test does not need the network.
//
// With USE_RPC=1 the community runs in the RPC server's process, where this lookup is not installed, so the test
// only runs against a community in this process.

vi.mock("linkpeek/node", async (importOriginal) => {
    const linkpeekNode = await importOriginal<typeof import("linkpeek/node")>();
    const { lookupThumbnailTestHost } = await import("../../helpers/thumbnail-link-servers.js");
    return {
        ...linkpeekNode,
        createPinnedFetch: (options?: PinnedFetchOptions) => linkpeekNode.createPinnedFetch({ ...options, lookup: lookupThumbnailTestHost })
    };
});

describe.skipIf(isRpcFlagOn())("settings.fetchThumbnailUrls without settings.fetchThumbnailUrlsProxyUrl", () => {
    let pkc: PKC;
    let community: LocalCommunity | RpcLocalCommunity;
    let servers: ThumbnailLinkServers;

    beforeAll(async () => {
        servers = await createThumbnailLinkServers();
        pkc = await mockPKC();
        community = await createSubWithNoChallenge({}, pkc);
        await community.edit({ settings: { ...community.settings!, fetchThumbnailUrls: true } });
        expect(community.settings!.fetchThumbnailUrls).to.equal(true);
        expect(community.settings!.fetchThumbnailUrlsProxyUrl).to.equal(undefined);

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

    it("a post's link and its og:image are fetched directly, and the post gets the thumbnail and its probed size", async () => {
        servers.reset();
        const link = "http://thumbnail-community-without-proxy-test.example/page-without-dimensions";

        const post = await publishRandomPost({ communityAddress: community.address, pkc, postProps: { link } });

        expect(post.link).to.equal(link);
        expect(post.thumbnailUrl).to.equal(`http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png`);
        expect(post.thumbnailUrlWidth).to.equal(THUMBNAIL_TEST_IMAGE_WIDTH);
        expect(post.thumbnailUrlHeight).to.equal(THUMBNAIL_TEST_IMAGE_HEIGHT);
        expect(servers.originRequestUrls()).to.deep.equal(["/page-without-dimensions", "/image.png"]);
    });
});
