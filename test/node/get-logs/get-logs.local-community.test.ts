import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Logger, { createLogger } from "@pkcprotocol/pkc-logger";
import {
    mockPKC,
    createSubWithNoChallenge,
    publishRandomPost,
    generateMockPost,
    publishWithExpectedResult,
    publishVote,
    resolveWhenConditionIsTrue
} from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { Comment } from "../../../dist/node/publications/comment/comment.js";
import type Vote from "../../../dist/node/publications/vote/vote.js";

// The tags a community puts on its own lines and on each challenge exchange (issue #539). pkc-logger captures a line
// only when its namespace is enabled, so the suite enables pkc-js* for its own duration and restores the selection.
const previousDebugSelection = process.env.DEBUG;
const restoreDebugSelection = () => (previousDebugSelection ? Logger.enable(previousDebugSelection) : Logger.disable());

// Reads the community-side buffer of an in-process LocalCommunity. An RPC client holds no such buffer, and the server's
// buffer over RPC is covered by get-logs.rpc.test.ts.
describeSkipIfRpc("log tags of a local community and its challenge exchanges (#539)", () => {
    let pkc: PKCType;
    let community: LocalCommunity;
    let post: Comment;
    let vote: Vote;
    const root = createLogger({ buffer: { maxBytes: 16 * 1024 * 1024 } });
    const exchangeLines = (tags: Record<string, string>) =>
        root.getLogs({ tags, regex: { source: "^pkc-js:local-community:challenge-exchange" }, limit: 10000 }).entries;

    beforeAll(async () => {
        Logger.enable("pkc-js*");
        pkc = await mockPKC({ logger: { instance: root } });
        community = <LocalCommunity>await createSubWithNoChallenge({}, pkc);
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        post = await publishRandomPost({ communityAddress: community.address, pkc });
        vote = await publishVote({ commentCid: post.cid!, communityAddress: community.address, vote: 1, pkc });
    });

    afterAll(async () => {
        await community.delete();
        await pkc.destroy();
        restoreDebugSelection();
    });

    it("a comment's exchange lines carry the author's key from the request on, and the cid once the comment is stored", async () => {
        const bySignature = exchangeLines({ publicKey: community.publicKey!, signature: post.signature.signature });
        expect(bySignature.length).to.be.greaterThan(0);
        for (const entry of bySignature) expect(entry.tags.authorPublicKey).to.equal(post.signature.publicKey);

        const byCid = exchangeLines({ publicKey: community.publicKey!, cid: post.cid! });
        expect(byCid.length).to.be.greaterThan(0);
        for (const entry of byCid) expect(entry.tags.signature).to.equal(post.signature.signature);
        // Every line by cid is also a line by signature: the cid is added to the exchange's tags, it replaces nothing
        const signatureSeqs = new Set(bySignature.map((entry) => entry.seq));
        expect(byCid.every((entry) => signatureSeqs.has(entry.seq))).to.equal(true);
    });

    it("a pseudonymous community's exchange keeps the request's signature and author key once the cid is added", async () => {
        // With features.pseudonymityMode the community stores the comment re-signed with an alias key. The exchange is
        // the author's request, so its lines must stay under the signature and key the author sent.
        const pseudonymousCommunity = <LocalCommunity>await createSubWithNoChallenge({}, pkc);
        try {
            await pseudonymousCommunity.edit({ features: { pseudonymityMode: "per-author" } });
            await pseudonymousCommunity.start();
            await resolveWhenConditionIsTrue({
                toUpdate: pseudonymousCommunity,
                predicate: async () => typeof pseudonymousCommunity.updatedAt === "number"
            });
            const pseudonymousPost = await generateMockPost({ communityAddress: pseudonymousCommunity.address, pkc });
            // read before publishing: the verification replaces the instance's signature with the stored comment's
            const requestSignature = pseudonymousPost.raw.pubsubMessageToPublish?.signature.signature;
            await publishWithExpectedResult({ publication: pseudonymousPost, expectedChallengeSuccess: true });
            expect(requestSignature).to.be.a("string");

            const byCid = exchangeLines({ publicKey: pseudonymousCommunity.publicKey!, cid: pseudonymousPost.cid! });
            expect(byCid.length).to.be.greaterThan(0);
            for (const entry of byCid) {
                expect(entry.tags.signature).to.equal(requestSignature);
                expect(entry.tags.authorPublicKey).to.equal(pseudonymousPost.signer.publicKey);
            }
        } finally {
            await pseudonymousCommunity.delete();
        }
    });

    it("a stored comment's cid never lands on the community's own logger", async () => {
        const communityOwnLines = root.getLogs({ tags: { publicKey: community.publicKey! }, limit: 10000 }).entries;
        const leaked = communityOwnLines.filter((entry) => entry.tags.cid === post.cid && !entry.namespace.includes("challenge-exchange"));
        expect(leaked.map((entry) => entry.namespace + " " + entry.msg)).to.deep.equal([]);
    });

    it("a vote's exchange lines carry the commentCid it targets and the voter's key", async () => {
        const byCommentCid = exchangeLines({ publicKey: community.publicKey!, commentCid: post.cid! });
        expect(byCommentCid.length).to.be.greaterThan(0);
        for (const entry of byCommentCid) {
            expect(entry.tags.signature).to.equal(vote.signature.signature);
            expect(entry.tags.authorPublicKey).to.equal(vote.signature.publicKey);
            expect(entry.tags.cid).to.equal(undefined); // a vote has no cid of its own
        }
    });

    it("everything one author published is one query by authorPublicKey, on both sides of the exchange", async () => {
        const byAuthor = root.getLogs({ tags: { authorPublicKey: post.signature.publicKey }, limit: 10000 }).entries;
        expect(byAuthor.some((entry) => entry.namespace.startsWith("pkc-js:comment"))).to.equal(true);
        expect(byAuthor.some((entry) => entry.namespace.startsWith("pkc-js:local-community:challenge-exchange"))).to.equal(true);
        expect(byAuthor.every((entry) => entry.tags.signature === post.signature.signature)).to.equal(true);
    });

    it("the publishing side tags a publication with its community, and a vote with its commentCid", async () => {
        const commentSide = root.getLogs({ tags: { communityPublicKey: community.publicKey!, cid: post.cid! }, limit: 10000 }).entries;
        expect(commentSide.length).to.be.greaterThan(0);
        expect(commentSide.every((entry) => entry.namespace.startsWith("pkc-js:comment"))).to.equal(true);

        const voteSide = root.getLogs({ tags: { communityPublicKey: community.publicKey!, commentCid: post.cid! }, limit: 10000 }).entries;
        expect(voteSide.length).to.be.greaterThan(0);
        expect(voteSide.every((entry) => entry.namespace.startsWith("pkc-js:vote"))).to.equal(true);
        expect(voteSide.every((entry) => entry.tags.authorPublicKey === vote.signature.publicKey)).to.equal(true);
    });
});
