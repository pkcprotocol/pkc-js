import {
    publishRandomPost,
    publishWithExpectedResult,
    resolveWhenConditionIsTrue,
    createSubWithNoChallenge,
    mockPKC,
    isHeliaHostTestMode
} from "../../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import type { PKC } from "../../../../dist/node/pkc/pkc.js";
import type { Comment } from "../../../../dist/node/publications/comment/comment.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { SignerWithPublicKeyAddress } from "../../../../dist/node/signer/index.js";
import { getCommunityIpfsBackend } from "../../../../dist/node/runtime/node/community/ipfs-backend/index.js";
import { hostedPostUpdateSize } from "../../../helpers/community-host.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Deterministic repro of issue #304: a purge that lands between syncPostUpdatesWithIpfs's
// commentExistsInDb filter and its MFS writes gets resurrected. The purge's own MFS cleanup has
// already run by the time the held write goes through, and the comment is gone from the DB, so on
// buggy code nothing ever removes the resurrected postUpdates entry again. The write is the swap of
// the post's bucket, built with the post's new file in it: the test holds the cp that stages it.
//
// Skipped under RPC: the test instruments LocalCommunity internals (wraps the community's kubo
// files.cp and reads _dbHandler/_mfsPathsToRemove), which is impossible when the community
// lives in a separate RPC server process.
describeSkipIfRpc("Purge landing during postUpdates MFS writes (issue #304)", () => {
    let pkc: PKC;
    let community: LocalCommunity;
    let moderatorSigner: SignerWithPublicKeyAddress;
    let post: Comment;
    let postMfsPath: string;
    let restoreWrite: (() => void) | undefined;

    beforeAll(async () => {
        pkc = await mockPKC();
        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => typeof community.updatedAt === "number"
        });

        moderatorSigner = await pkc.createSigner();
        await community.edit({ roles: { [moderatorSigner.address]: { role: "moderator" } } });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.roles?.[moderatorSigner.address]?.role === "moderator"
        });

        post = await publishRandomPost({ communityAddress: community.address, pkc });
        if (!post.cid) throw Error("Published post has no cid");

        // Wait until the post's CommentUpdate has landed in the community's postUpdates MFS directory
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => typeof community.postUpdates === "object" && Object.keys(community.postUpdates).length > 0
        });
        const postUpdatesBuckets = Object.keys(community.postUpdates!);
        expect(postUpdatesBuckets.length).to.equal(1);
        postMfsPath = `/${community.address}/postUpdates/${postUpdatesBuckets[0]}/${post.cid}/update`;

        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => (await hostedPostUpdateSize({ community, path: postMfsPath })) !== undefined
        });
    });

    afterAll(async () => {
        restoreWrite?.();
        await community.delete();
        await pkc.destroy();
    });

    it(`Purged post's postUpdates MFS entry is removed even when the purge lands mid-write`, async () => {
        const purgeWhileWriteIsHeld = async () => {
            const purgeMod = await pkc.createCommentModeration({
                communityAddress: community.address,
                commentCid: post.cid,
                commentModeration: { reason: "Purge mid-sync (issue #304)", purged: true },
                signer: moderatorSigner
            });
            await publishWithExpectedResult({ publication: purgeMod, expectedChallengeSuccess: true });

            // The purge must have finished both its DB delete and its MFS cleanup before the held
            // write is released, otherwise the interleaving under test is not reproduced
            const deadline = Date.now() + 60_000;
            while (community._dbHandler.commentExistsInDb(post.cid!)) {
                if (Date.now() > deadline) throw Error("Timed out waiting for the purge to delete the post from the DB");
                await sleep(100);
            }
            // until the purge's own removal has run
            while ((await hostedPostUpdateSize({ community, path: postMfsPath })) !== undefined) {
                if (Date.now() > deadline) throw Error("Timed out waiting for the purge to remove the post's MFS entry");
                await sleep(100);
            }
        };

        let raceExercised = false;
        let purgeDuringHeldWrite: Promise<void> | undefined;
        const holdWriteOnce = async () => {
            if (raceExercised) return;
            raceExercised = true;
            purgeDuringHeldWrite = purgeWhileWriteIsHeld();
            await purgeDuringHeldWrite;
        };
        if (isHeliaHostTestMode()) {
            // On Helia a bucket is built and swapped in under one lock, so the write is held where it starts
            const backend = getCommunityIpfsBackend(community);
            const originalWrite = backend.writePostUpdatesBucket.bind(backend);
            const heldWrite = vi.spyOn(backend, "writePostUpdatesBucket").mockImplementation(async (args) => {
                if (args.community === community) await holdWriteOnce();
                return originalWrite(args);
            });
            restoreWrite = () => heldWrite.mockRestore();
        } else {
            const kuboFilesApi = community._clientsManager.getDefaultKuboRpcClient()._client.files;
            const originalWrite = kuboFilesApi.cp.bind(kuboFilesApi);
            const stagedBucketPath = `${postMfsPath.split("/").slice(0, -2).join("/")}.next`;
            kuboFilesApi.cp = (async (...args: Parameters<typeof originalWrite>): Promise<void> => {
                if (args[1] === stagedBucketPath) await holdWriteOnce();
                return originalWrite(...args);
            }) as typeof kuboFilesApi.cp;
            restoreWrite = () => {
                kuboFilesApi.cp = originalWrite;
            };
        }

        // Make the next sync cycle rewrite the post's CommentUpdate so the interceptor gets to hold
        // that exact write while the purge runs to completion
        community._dbHandler.forceUpdateOnAllCommentsWithCid([post.cid!]);
        // The row is flagged past the write path, so nothing has asked for a cycle: ask as a write does (issue #643)
        community._communityUpdateTrigger = true;

        const raceDeadline = Date.now() + 60_000;
        while (!raceExercised) {
            if (Date.now() > raceDeadline) throw Error("Timed out waiting for the sync loop to write the post's CommentUpdate");
            await sleep(100);
        }
        await purgeDuringHeldWrite;
        restoreWrite?.();
        restoreWrite = undefined;

        // The held write has now resurrected the purged post's update file. Fixed code detects the
        // mid-write purge in the same sync cycle and removes the entry; buggy code leaves it forever
        const cleanupDeadline = Date.now() + 45_000;
        while (true) {
            if ((await hostedPostUpdateSize({ community, path: postMfsPath })) === undefined) return; // entry removed, race closed
            if (Date.now() > cleanupDeadline)
                expect.fail(
                    `MFS path ${postMfsPath} still exists 45s after a purge landed mid-write - resurrected entry was never cleaned up`
                );
            await sleep(1000);
        }
    });
});
