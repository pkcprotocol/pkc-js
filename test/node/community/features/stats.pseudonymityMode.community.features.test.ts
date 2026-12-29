import { describe, it, beforeAll, afterAll } from "vitest";
import {
    createSubWithNoChallenge,
    mockPKC,
    publishRandomPost,
    publishRandomReply,
    publishWithExpectedResult,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import type { PKC } from "../../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../../dist/node/community/rpc-local-community.js";
import type { CommunityStats } from "../../../../dist/node/community/types.js";
import type { CommentIpfsWithCidDefined } from "../../../../dist/node/publications/comment/types.js";
import type { SignerWithPublicKeyAddress } from "../../../../dist/node/signer/index.js";

// The active user counts a community publishes are the signer keys a reader finds on the comments in its pages, plus
// the keys that signed votes (issue #767). On a pseudonymous board the community re-signs each comment with an alias,
// so the count follows the aliases and never tells a reader which of them are one person.

type CommentInPage = {
    cid: string;
    upvoteCount?: number;
    signature: { publicKey: string };
    replies?: { pages: Record<string, { comments: CommentInPage[] } | undefined> };
};

// Every comment in the preloaded pages of the community record: the posts and the replies nested under them
function commentsInPreloadedPages(community: LocalCommunity | RpcLocalCommunity): CommentInPage[] {
    const collected: CommentInPage[] = [];
    const walk = (pages: Record<string, { comments: CommentInPage[] } | undefined> | undefined) => {
        const page = pages && Object.values(pages).find((candidate) => candidate !== undefined);
        for (const comment of page?.comments ?? []) {
            collected.push(comment);
            walk(comment.replies?.pages);
        }
    };
    walk(community.posts.pages as unknown as Record<string, { comments: CommentInPage[] } | undefined>);
    return collected;
}

const activeUserCountKeys = [
    "hourActiveUserCount",
    "dayActiveUserCount",
    "weekActiveUserCount",
    "monthActiveUserCount",
    "yearActiveUserCount",
    "allActiveUserCount"
] as const;

for (const { mode, aliasesInPages } of [
    // the author gets one alias per thread (two threads), the other author one alias in the thread they replied in
    { mode: "per-post" as const, aliasesInPages: 3 },
    // every one of the six comments gets an alias of its own
    { mode: "per-reply" as const, aliasesInPages: 6 },
    // one alias per author
    { mode: "per-author" as const, aliasesInPages: 2 }
])
    describe(`community.stats active user counts with pseudonymityMode="${mode}"`, () => {
        let pkc: PKC;
        let community: LocalCommunity | RpcLocalCommunity;
        let author: SignerWithPublicKeyAddress;
        let otherAuthor: SignerWithPublicKeyAddress;
        let voter: SignerWithPublicKeyAddress;
        let publishedCids: string[];
        let publishedStats: CommunityStats | undefined;

        const fetchStats = async (): Promise<CommunityStats | undefined> => {
            if (!community.statsCid) return undefined;
            const { content } = await pkc.fetchCid({ cid: community.statsCid });
            return JSON.parse(content) as CommunityStats;
        };

        beforeAll(async () => {
            pkc = await mockPKC();
            community = await createSubWithNoChallenge({}, pkc);
            await community.edit({ features: { pseudonymityMode: mode } });
            await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

            author = await pkc.createSigner();
            otherAuthor = await pkc.createSigner();
            voter = await pkc.createSigner();

            // one person writes two threads and replies in both, another person replies in the first thread
            const firstPost = await publishRandomPost({ communityAddress: community.address, pkc, postProps: { signer: author } });
            const secondPost = await publishRandomPost({ communityAddress: community.address, pkc, postProps: { signer: author } });
            const asParent = (comment: { cid?: string }) => comment as unknown as CommentIpfsWithCidDefined;
            const replies = [
                await publishRandomReply({ parentComment: asParent(firstPost), pkc, commentProps: { signer: author } }),
                await publishRandomReply({ parentComment: asParent(firstPost), pkc, commentProps: { signer: author } }),
                await publishRandomReply({ parentComment: asParent(secondPost), pkc, commentProps: { signer: author } }),
                await publishRandomReply({ parentComment: asParent(firstPost), pkc, commentProps: { signer: otherAuthor } })
            ];
            publishedCids = [firstPost, secondPost, ...replies].map((comment) => comment.cid!);

            // a person who only votes, and the first author voting with their own key
            for (const [signer, commentCid] of [
                [voter, firstPost.cid!],
                [author, secondPost.cid!]
            ] as const) {
                const vote = await pkc.createVote({ communityAddress: community.address, commentCid, vote: 1, signer });
                await publishWithExpectedResult({ publication: vote, expectedChallengeSuccess: true });
            }

            // Wait for a record whose pages hold every comment and both votes. The stats of a record are computed in the
            // same cycle as its pages, so they have seen the same comments and votes.
            await resolveWhenConditionIsTrue({
                toUpdate: community,
                predicate: async () => {
                    const inPages = new Map(commentsInPreloadedPages(community).map((comment) => [comment.cid, comment]));
                    if (!publishedCids.every((cid) => inPages.has(cid))) return false;
                    return inPages.get(firstPost.cid!)?.upvoteCount === 1 && inPages.get(secondPost.cid!)?.upvoteCount === 1;
                }
            });
            publishedStats = await fetchStats();
        });

        afterAll(async () => {
            await community.delete();
            await pkc.destroy();
        });

        it(`the pages show ${aliasesInPages} signer keys, none of them an author's own key`, () => {
            const keysInPages = new Set(commentsInPreloadedPages(community).map((comment) => comment.signature.publicKey));
            expect(keysInPages.size).to.equal(aliasesInPages);
            expect(keysInPages.has(author.publicKey)).to.equal(false);
            expect(keysInPages.has(otherAuthor.publicKey)).to.equal(false);
        });

        it(`the published active user counts are the signer keys in the pages plus the two keys that voted`, () => {
            const keysInPages = new Set(commentsInPreloadedPages(community).map((comment) => comment.signature.publicKey)).size;
            expect(publishedStats).to.exist;
            for (const key of activeUserCountKeys) expect(publishedStats![key], key).to.equal(keysInPages + 2);
            expect(publishedStats!.allActiveUserCount).to.equal(aliasesInPages + 2);
        });

        it(`the published post and reply counts are those of the pages`, () => {
            expect(publishedStats!.allPostCount).to.equal(2);
            expect(publishedStats!.allReplyCount).to.equal(4);
        });
    });
