// A private mod queue larger than one page (issue #717). A page is read with pkc.fetchCid(), which refuses a file over
// 1 MiB, and is stored as base64 inside its envelope, so every page holds at most 700 KiB of the queue and the pages are
// chained by the cid of the next encrypted page.

import {
    createPendingApprovalChallenge,
    mockGatewayPKC,
    mockPKC,
    publishCommentToModQueue,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import {
    chunkQueuedComments,
    PRIVATE_MOD_QUEUE_PAGE_PLAINTEXT_BYTES
} from "../../../../dist/node/runtime/node/community/local-community/private-mod-queue.js";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { SignerType } from "../../../../dist/node/signer/types.js";
import type { ModQueueCommentInPage } from "../../../../dist/node/pages/types.js";

const COMMENT_CONTENT_BYTES = 36 * 1000; // under the 40kb limit of a publication
const PENDING_COMMENTS = 22; // about 800 KB of queue, so two pages

// LocalCommunity-only: imports the community's Node-only chunking and reads its private settings.
describeSkipIfRpc.sequential("Private mod queue: more than one page", async () => {
    let pkc: PKCType;
    let remotePKC: PKCType;
    let community: LocalCommunity;
    let modSigner: SignerType;
    const pendingCids: string[] = [];

    beforeAll(async () => {
        pkc = await mockPKC();
        remotePKC = await mockGatewayPKC();
        community = (await pkc.createCommunity()) as LocalCommunity;
        community.setMaxListeners(100);
        modSigner = await pkc.createSigner();
        await community.edit({
            settings: { ...community.settings, challenges: [createPendingApprovalChallenge()] },
            roles: { [modSigner.address]: { role: "moderator" } }
        });
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

        for (let i = 0; i < PENDING_COMMENTS; i++) {
            const { comment } = await publishCommentToModQueue({
                community,
                pkc: remotePKC,
                commentProps: {
                    content: `${i} `.padEnd(COMMENT_CONTENT_BYTES, "x"),
                    challengeRequest: { challengeAnswers: { "0": "pending" } }
                }
            });
            pendingCids.push(comment.cid!);
        }
    });

    afterAll(async () => {
        await community.delete();
        await pkc.destroy();
        await remotePKC.destroy();
    });

    it("chunkQueuedComments fills every page up to the same size and keeps every comment once, in order", () => {
        const entry = (index: number) => ({ comment: { content: "y".repeat(1000), index } }) as unknown as ModQueueCommentInPage;
        const entries = Array.from({ length: 25 }, (_, index) => entry(index));
        const chunks = chunkQueuedComments(entries, 10 * 1000);
        expect(chunks.length).to.be.greaterThan(2);
        expect(chunks.flat()).to.deep.equal(entries);
        for (const chunk of chunks) expect(Buffer.byteLength(JSON.stringify({ comments: chunk }))).to.be.at.most(10 * 1000);
        // one entry that alone is over the size still gets a page of its own rather than being dropped
        const huge = { comment: { content: "z".repeat(20 * 1000) } } as unknown as ModQueueCommentInPage;
        expect(chunkQueuedComments([huge, entries[0]], 10 * 1000)).to.deep.equal([[huge], [entries[0]]]);
        expect(chunkQueuedComments([])).to.deep.equal([]);
    });

    it("a moderator pages through the whole queue, and every encrypted page fits pkc.fetchCid()", async () => {
        const query = await remotePKC.createCommunityQuery({
            communityAddress: community.address,
            signer: modSigner,
            queries: { modQueue: true }
        });
        const verification = new Promise((resolve) => query.once("challengeverification", resolve));
        await query.publish();
        await verification;

        const modQueue = query.results.modQueue!;
        const readCids: string[] = [];
        const pageCids: string[] = [];
        let pageCid = modQueue.pageCids.pendingApproval as string | undefined;
        while (pageCid) {
            pageCids.push(pageCid);
            const { content } = await remotePKC.fetchCid({ cid: pageCid }); // throws over 1 MiB
            expect(Buffer.byteLength(content)).to.be.at.most(1024 * 1024);
            expect(JSON.parse(content).type).to.equal("aes-256-gcm");

            const page = await modQueue.getPage({ cid: pageCid });
            expect(Buffer.byteLength(JSON.stringify(page.comments.map((comment) => comment.raw)))).to.be.at.most(
                PRIVATE_MOD_QUEUE_PAGE_PLAINTEXT_BYTES
            );
            readCids.push(...page.comments.map((comment) => comment.cid));
            pageCid = page.nextCid;
        }
        expect(pageCids.length).to.be.greaterThan(1);
        expect(new Set(pageCids).size).to.equal(pageCids.length);
        expect(readCids.length).to.equal(PENDING_COMMENTS);
        expect(new Set(readCids)).to.deep.equal(new Set(pendingCids));
    });
});
