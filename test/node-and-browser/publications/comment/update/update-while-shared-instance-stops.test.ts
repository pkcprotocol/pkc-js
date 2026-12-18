import signers from "../../../../fixtures/signers.js";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import {
    publishRandomPost,
    publishVote,
    resolveWhenConditionIsTrue,
    getAvailablePKCConfigsToTestAgainst
} from "../../../../../dist/node/test/test-util.js";
import {
    findUpdatingComment,
    listUpdatingComments,
    listUpdatingCommunities
} from "../../../../../dist/node/pkc/tracked-instance-registry-util.js";

import { PKCError } from "../../../../../dist/node/pkc-error.js";
import { itIfRpc } from "../../../../helpers/conditional-tests.js";

import type { PKC } from "../../../../../dist/node/pkc/pkc.js";
import type { Comment } from "../../../../../dist/node/publications/comment/comment.js";

const communityAddress = signers[0].address;

// The comments of one cid share one updating instance (pkc._updatingComments). When its last user stops, the shared
// instance is stopped too: its state is "stopped" at once, but it stays in pkc._updatingComments until its teardown is
// done (an RPC unsubscribe round trip, or the cleanup of its community). An update() of another comment of that cid
// in that window attached to the stopped instance, and never received an update again.
getAvailablePKCConfigsToTestAgainst().map((config) =>
    describe(`comment.update() while the shared updating instance of its cid is being stopped - ${config.name}`, async () => {
        let pkc: PKC;

        beforeAll(async () => {
            pkc = await config.pkcInstancePromise();
        });

        afterAll(async () => {
            await pkc.destroy();
        });

        it(`the comment keeps receiving updates`, async () => {
            const post = await publishRandomPost({ communityAddress, pkc });
            const cid = post.cid!;

            const first = await pkc.createComment({ cid });
            await first.update();
            await resolveWhenConditionIsTrue({ toUpdate: first, predicate: async () => typeof first.updatedAt === "number" });

            const shared = findUpdatingComment(pkc, { cid })!;
            expect(shared).to.not.equal(first);

            // update() is called at the moment the shared instance turns "stopped", which is inside the window
            const second = await pkc.createComment({ cid });
            let secondUpdate: Promise<void> | undefined;
            const updateSecondOnceStopped = (state: Comment["state"]) => {
                if (state === "stopped" && !secondUpdate) secondUpdate = second.update();
            };
            shared.on("statechange", updateSecondOnceStopped);
            await first.stop();
            shared.removeListener("statechange", updateSecondOnceStopped);
            expect(secondUpdate, "the shared instance never turned stopped").to.not.be.undefined;
            await secondUpdate;

            expect(second.state).to.equal("updating");
            const sharedOfSecond = findUpdatingComment(pkc, { cid });
            expect(sharedOfSecond, "an updating comment has no entry in pkc._updatingComments").to.not.be.undefined;
            expect(sharedOfSecond!.state).to.equal("updating");

            await publishVote({ commentCid: cid, communityAddress, vote: 1, pkc });
            await resolveWhenConditionIsTrue({ toUpdate: second, predicate: async () => second.upvoteCount === 1 });
            await second.stop();
        });

        // Only an RPC client is told about a failed load by its server, and tears its subscription down for it
        itIfRpc(`an update() made when the shared instance stops over a failed load gets a new shared instance`, async () => {
            const cid = "QmYHzA8euDgUpNy3fh7JRwpPwt6jCgF35YTutYkyGGyr8f"; // resolves to nothing, so no CommentIpfs is loaded
            const first = await pkc.createComment({ cid });
            first.on("error", () => {});
            await first.update();
            const shared = findUpdatingComment(pkc, { cid })!;

            const second = await pkc.createComment({ cid });
            second.on("error", () => {});
            let secondUpdate: Promise<void> | undefined;
            shared.on("statechange", (state: Comment["state"]) => {
                if (state === "stopped" && !secondUpdate) secondUpdate = second.update();
            });
            const failedLoad = new PKCError("ERR_INVALID_COMMENT_IPFS_SCHEMA", { cid });
            await (shared as unknown as { _handleErrorEventFromRpc: (args: unknown) => Promise<void> })._handleErrorEventFromRpc({
                params: { result: failedLoad }
            });
            expect(secondUpdate, "the shared instance never turned stopped").to.not.be.undefined;
            await secondUpdate;

            expect(second.state).to.equal("updating");
            const sharedOfSecond = findUpdatingComment(pkc, { cid });
            expect(sharedOfSecond).to.not.equal(shared);
            expect(sharedOfSecond?.state).to.equal("updating");
            await second.stop();
        });

        it(`pkc.destroy() called while the shared instance is being stopped leaves nothing updating`, async () => {
            const destroyedPKC = await config.pkcInstancePromise();
            const errors: Error[] = [];
            destroyedPKC.on("error", (error) => errors.push(error));
            const post = await publishRandomPost({ communityAddress, pkc });
            const comment = await destroyedPKC.createComment({ cid: post.cid! });
            await comment.update();
            await resolveWhenConditionIsTrue({ toUpdate: comment, predicate: async () => typeof comment.updatedAt === "number" });
            const shared = findUpdatingComment(destroyedPKC, { cid: post.cid! })!;

            const stopping = comment.stop();
            await destroyedPKC.destroy();
            await stopping;

            expect(comment.state).to.equal("stopped");
            expect(shared.state).to.equal("stopped");
            expect(listUpdatingComments(destroyedPKC)).to.deep.equal([]);
            expect(listUpdatingCommunities(destroyedPKC)).to.deep.equal([]);
            expect(errors).to.deep.equal([]);
        });
    })
);
