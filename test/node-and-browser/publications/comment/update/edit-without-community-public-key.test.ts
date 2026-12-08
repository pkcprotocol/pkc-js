// Issue #689: BSIP-7 requires the author edit embedded in a CommentUpdate (commentUpdate.edit) to carry communityPublicKey.
// A client loading a comment whose CommentUpdate carries an edit without it must reject that CommentUpdate, and a client
// loading a page that carries such a CommentUpdate must reject the page (here, the community record preloading it).
// Each red case has a control built the same way with the key, which loads and shows the edit, so the missing key is
// the only reason for the rejection.
//
// Static fixtures (publishStaticCommunityWithPostInPages): a fresh community published exactly once, so no other suite's
// publishes reach it.
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import {
    getAvailablePKCConfigsToTestAgainst,
    publishStaticCommunityWithPostInPages,
    resolveWhenConditionIsTrue
} from "../../../../../dist/node/test/test-util.js";
import type { PKC } from "../../../../../dist/node/pkc/pkc.js";
import type { PKCError } from "../../../../../dist/node/pkc-error.js";

// Long enough for a static community to load on every config; the red cases wait for an error or a loaded record,
// whichever comes first, so without the fix they fail on the accepted record instead of timing out
const loadTimeoutMs = 60_000;

type StaticFixture = Awaited<ReturnType<typeof publishStaticCommunityWithPostInPages>>;

const errorCodesOf = (error: PKCError): string[] => {
    const codes = [error.code];
    const gatewayToError = (error.details as { gatewayToError?: Record<string, PKCError> } | undefined)?.gatewayToError;
    if (gatewayToError) for (const gatewayError of Object.values(gatewayToError)) codes.push(gatewayError.code);
    return codes;
};

getAvailablePKCConfigsToTestAgainst().map((config) => {
    describe.concurrent(`commentUpdate.edit without communityPublicKey (issue #689) - ${config.name}`, () => {
        let pkc: PKC;
        const fixtures: StaticFixture[] = [];
        const publishFixture = async (opts: Parameters<typeof publishStaticCommunityWithPostInPages>[0]) => {
            const fixture = await publishStaticCommunityWithPostInPages(opts);
            fixtures.push(fixture);
            return fixture;
        };

        beforeAll(async () => {
            pkc = await config.pkcInstancePromise();
        });

        afterAll(async () => {
            await pkc.destroy();
            await Promise.all(fixtures.map((fixture) => fixture.ipnsObj.pkc.destroy()));
        });

        describe("a post loading its CommentUpdate from postUpdates", () => {
            it("loads the CommentUpdate and shows the edit when the edit carries communityPublicKey (control)", async () => {
                const fixture = await publishFixture({
                    withPostOnlyInPostUpdates: true,
                    withAuthorEditInPostUpdate: { withoutCommunityPublicKey: false }
                });
                const post = await pkc.createComment({ cid: fixture.commentCid });
                post.on("error", () => {});
                await post.update();
                await resolveWhenConditionIsTrue({ toUpdate: post, predicate: async () => typeof post.updatedAt === "number" });
                await post.stop();
                expect(post.edit?.content).to.equal(fixture.editContent);
                expect(post.content).to.equal(fixture.editContent);
            });

            it("rejects the CommentUpdate when the edit has no communityPublicKey", async () => {
                const fixture = await publishFixture({
                    withPostOnlyInPostUpdates: true,
                    withAuthorEditInPostUpdate: { withoutCommunityPublicKey: true }
                });
                const post = await pkc.createComment({ cid: fixture.commentCid });
                const errors: PKCError[] = [];
                post.on("error", (error) => errors.push(error as PKCError));
                await post.update();
                await vi.waitFor(() => expect(errors.length > 0 || typeof post.updatedAt === "number").to.be.true, {
                    timeout: loadTimeoutMs,
                    interval: 50
                });
                await post.stop();
                expect(post.edit?.content, "the client accepted the CommentUpdate carrying the edit").to.be.undefined;
                // A gateway client wraps it in ERR_FAILED_TO_FETCH_COMMENT_UPDATE_FROM_GATEWAYS, one inner error per gateway
                for (const error of errors) expect(errorCodesOf(error)).to.include("ERR_INVALID_COMMENT_UPDATE_SCHEMA");
                expect(post.updatedAt).to.be.undefined;
                expect(post.edit).to.be.undefined;
                expect(post.content).to.not.equal(fixture.editContent);
            });
        });

        describe("a community whose preloaded posts page carries the post's CommentUpdate", () => {
            it("loads the community and shows the edit when the edit carries communityPublicKey (control)", async () => {
                const fixture = await publishFixture({ withAuthorEditInPostUpdate: { withoutCommunityPublicKey: false } });
                const community = await pkc.createCommunity({ publicKey: fixture.communityAddress });
                community.on("error", () => {});
                await community.update();
                await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
                await community.stop();
                const pagePost = community.posts.pages.hot?.comments.find((comment) => comment.cid === fixture.commentCid);
                expect(pagePost?.edit?.content).to.equal(fixture.editContent);
                expect(pagePost?.content).to.equal(fixture.editContent);
            });

            it("rejects the community record when the edit has no communityPublicKey", async () => {
                const fixture = await publishFixture({ withAuthorEditInPostUpdate: { withoutCommunityPublicKey: true } });
                const community = await pkc.createCommunity({ publicKey: fixture.communityAddress });
                const errors: PKCError[] = [];
                community.on("error", (error) => errors.push(error as PKCError));
                await community.update();
                await vi.waitFor(() => expect(errors.length > 0 || typeof community.updatedAt === "number").to.be.true, {
                    timeout: loadTimeoutMs,
                    interval: 50
                });
                await community.stop();
                expect(community.updatedAt, "the client accepted the community record carrying the edit").to.be.undefined;
                // A gateway client wraps it in ERR_FAILED_TO_FETCH_COMMUNITY_FROM_GATEWAYS, one inner error per gateway
                for (const error of errors) expect(errorCodesOf(error)).to.include("ERR_INVALID_COMMUNITY_IPFS_SCHEMA");
                expect(community.updatedAt).to.be.undefined;
                expect(community.posts.pages.hot).to.be.undefined;
            });
        });
    });
});
