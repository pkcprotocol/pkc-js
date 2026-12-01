import { beforeAll, afterAll, it, expect } from "vitest";
import {
    createMockNameResolver,
    publishRandomPost,
    createSubWithNoChallenge,
    resolveWhenConditionIsTrue,
    mockPKCV2
} from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import { verifyCommentIpfs } from "../../../dist/node/signer/signatures.js";
import { messages } from "../../../dist/node/errors.js";

import { v4 as uuidV4 } from "uuid";

import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";
import type { Comment } from "../../../dist/node/publications/comment/comment.js";

// Issue #636. `x.bso` used to be an alias of the ENS name `x.eth`: a community renamed from one to the other kept
// publishing the comments signed for the first, and was found under either spelling. They are different names now, in
// different registries, so going from `x.eth` to `x.bso` is a rename like any other: the comments signed for `x.eth`
// leave the pages, clients reject them as members of `x.bso`, and `x.eth` no longer finds the local community.
// Needs a LocalCommunity whose pages are read as they are generated, so it cannot run under RPC.
for (const editKey of ["address", "name"] as const) {
    describeSkipIfRpc(`x.eth and x.bso are different names (edit({ ${editKey} }))`, async () => {
        let pkc: PKCType;
        let remotePKC: PKCType;
        let community: LocalCommunity | RpcLocalCommunity;
        let ethNameAddress: string;
        let bsoNameAddress: string;
        let postPublishedOnEth: Comment;
        let postPublishedOnBso: Comment;
        let pkcResolverRecords: Map<string, string | undefined>;
        let remoteResolverRecords: Map<string, string | undefined>;
        const cidsInPosts = () => (community?.posts?.pages?.hot?.comments ?? []).map((comment) => comment.cid);

        beforeAll(async () => {
            pkcResolverRecords = new Map();
            remoteResolverRecords = new Map();
            pkc = await mockPKCV2({
                stubStorage: false,
                mockResolve: false,
                pkcOptions: {
                    nameResolvers: [createMockNameResolver({ includeDefaultRecords: true, records: pkcResolverRecords })]
                }
            });
            remotePKC = await mockPKCV2({
                stubStorage: false,
                mockResolve: false,
                remotePKC: true,
                pkcOptions: {
                    nameResolvers: [createMockNameResolver({ includeDefaultRecords: true, records: remoteResolverRecords })]
                }
            });

            community = await createSubWithNoChallenge({}, pkc);
            const domainBase = `test-different-names-${uuidV4()}`;
            ethNameAddress = `${domainBase}.eth`;
            bsoNameAddress = `${domainBase}.bso`;

            // Both names point at this community's key, so nothing below is the resolver's doing
            for (const domain of [ethNameAddress, bsoNameAddress]) {
                pkcResolverRecords.set(domain, community.signer.address);
                remoteResolverRecords.set(domain, community.signer.address);
            }

            await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
            await community.edit({ [editKey]: ethNameAddress });
            await new Promise((resolve) => community.once("update", resolve));
            expect(community.address).to.equal(ethNameAddress);

            postPublishedOnEth = await publishRandomPost({ communityAddress: ethNameAddress, pkc: pkc });
            await resolveWhenConditionIsTrue({
                toUpdate: community,
                predicate: async () => cidsInPosts().includes(postPublishedOnEth.cid)
            });

            await community.edit({ [editKey]: bsoNameAddress });
            await new Promise((resolve) => community.once("update", resolve));
            expect(community.address).to.equal(bsoNameAddress);

            postPublishedOnBso = await publishRandomPost({ communityAddress: bsoNameAddress, pkc: pkc });
            await resolveWhenConditionIsTrue({
                toUpdate: community,
                predicate: async () => cidsInPosts().includes(postPublishedOnBso.cid)
            });
        });

        afterAll(async () => {
            await community.stop();
            await pkc.destroy();
            await remotePKC.destroy();
        });

        it(`the community named .bso publishes the post signed for .bso and not the one signed for .eth`, async () => {
            expect(cidsInPosts()).to.include(postPublishedOnBso.cid);
            expect(cidsInPosts()).to.not.include(postPublishedOnEth.cid);
        });

        it(`verifyCommentIpfs rejects a comment signed for .eth as a comment of the .bso community, and the other way round`, async () => {
            const asMemberOf = async (comment: Comment, communityNameFromInstance: string) =>
                verifyCommentIpfs({
                    comment: comment.raw.comment!,
                    clientsManager: remotePKC._clientsManager,
                    resolveAuthorNames: false,
                    calculatedCommentCid: comment.cid!,
                    communityNameFromInstance
                });
            expect(await asMemberOf(postPublishedOnEth, bsoNameAddress)).to.deep.equal({
                valid: false,
                reason: messages.ERR_COMMENT_IPFS_COMMUNITY_NAME_MISMATCH
            });
            expect(await asMemberOf(postPublishedOnBso, ethNameAddress)).to.deep.equal({
                valid: false,
                reason: messages.ERR_COMMENT_IPFS_COMMUNITY_NAME_MISMATCH
            });
            expect((await asMemberOf(postPublishedOnBso, bsoNameAddress)).valid).to.be.true;
        });

        it(`a remote client loads the .bso community and its pages, which hold no comment signed for .eth`, async () => {
            const remoteCommunity = await remotePKC.createCommunity({ address: bsoNameAddress });
            await remoteCommunity.update();
            try {
                await resolveWhenConditionIsTrue({
                    toUpdate: remoteCommunity,
                    predicate: async () =>
                        Boolean(remoteCommunity.posts?.pages?.hot?.comments?.some((comment) => comment.cid === postPublishedOnBso.cid))
                });
                const comments = remoteCommunity.posts.pages.hot!.comments;
                expect(comments.map((comment) => comment.cid)).to.not.include(postPublishedOnEth.cid);
                for (const comment of comments) expect(comment.communityAddress).to.equal(bsoNameAddress);
            } finally {
                await remoteCommunity.stop();
            }
        });

        it(`a remote client loads the post signed for .bso by its cid`, async () => {
            const comment = await remotePKC.getComment({ cid: postPublishedOnBso.cid! });
            expect(comment.communityAddress).to.equal(bsoNameAddress);
            expect(comment.cid).to.equal(postPublishedOnBso.cid);
        });

        it(`the .eth spelling does not find the local community`, async () => {
            expect(pkc.communities.map((entry) => entry.address)).to.include(bsoNameAddress);
            expect(pkc.communities.map((entry) => entry.address)).to.not.include(ethNameAddress);
            const byEthName = await pkc.createCommunity({ address: ethNameAddress });
            expect(byEthName).to.not.equal(community);
            expect((byEthName as Partial<LocalCommunity>).signer).to.be.undefined; // a remote community has no signer
            const byBsoName = await pkc.createCommunity({ address: bsoNameAddress });
            expect((byBsoName as LocalCommunity).signer?.address).to.equal(community.signer.address);
        });
    });
}
