import { describe, it, beforeAll, afterAll, expect } from "vitest";
import {
    createSubWithNoChallenge,
    generateMockPost,
    mockPKC,
    publishWithExpectedResult,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import type { PKC } from "../../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";

// A community used to publish `pseudonymityAuthorTag` in the CommentUpdate of every comment it aliased
// (issue #381). The tag was removed (issue #661): it is derived from a static key exchange between the
// author key and the community key, so anyone who recovers the community private key can link each
// aliased comment to its author from public, archived records alone.
// Reads the LocalCommunity's DB directly, so it cannot run under RPC.
describeSkipIfRpc("an aliased comment's CommentUpdate carries no pseudonymityAuthorTag (issue #661)", () => {
    for (const mode of ["per-post", "per-reply", "per-author"] as const) {
        describe(`pseudonymityMode="${mode}"`, () => {
            let pkc: PKC;
            let community: LocalCommunity;
            let cid: string;

            beforeAll(async () => {
                pkc = await mockPKC();
                community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
                await community.edit({ features: { pseudonymityMode: mode } });
                await community.start();
                await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

                const post = await generateMockPost({ communityAddress: community.address, pkc });
                await publishWithExpectedResult({ publication: post, expectedChallengeSuccess: true });
                cid = post.cid!;
                await resolveWhenConditionIsTrue({
                    toUpdate: community,
                    predicate: async () => typeof community._dbHandler.queryStoredCommentUpdate({ cid })?.updatedAt === "number"
                });
            });

            afterAll(async () => {
                await community?.delete();
                await pkc?.destroy();
            });

            it("the comment was aliased", () => {
                expect(community._dbHandler.queryPseudonymityAliasByCommentCid(cid)).to.be.an("object");
            });

            it("the stored CommentUpdate has no tag", () => {
                const stored = community._dbHandler.queryStoredCommentUpdate({ cid });
                expect(stored).to.be.an("object");
                expect(Object.keys(stored!)).to.not.include("pseudonymityAuthorTag");
            });

            it("the CommentUpdate a reader loads has no tag", async () => {
                const loaded = await pkc.createComment({ cid, communityAddress: community.address });
                await loaded.update();
                await resolveWhenConditionIsTrue({ toUpdate: loaded, predicate: async () => typeof loaded.updatedAt === "number" });
                await loaded.stop();
                expect(Object.keys(loaded.raw.commentUpdate!)).to.not.include("pseudonymityAuthorTag");
                expect(Object.keys(loaded)).to.not.include("pseudonymityAuthorTag");
            });
        });
    }
});
