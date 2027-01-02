// The pins of a private mod queue's encrypted pages (issue #717). Nothing stored names those pages: only the answer to
// a communityQuery points at them. They are kept on a lease in the unreferencedPins table, so that:
// - a garbage collection never takes a page a moderator can still be given,
// - a page the queue moved on from stays for the grace period readers get (issue #305), then is unpinned,
// - a restart leaves no pin behind, although the key and the page list live in memory only.

import {
    createPendingApprovalChallenge,
    mockGatewayPKC,
    mockPKC,
    publishCommentToModQueue,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import { unpinStaleCids } from "../../../../dist/node/runtime/node/community/local-community/cleanup.js";
import { calculateIpfsCidV0 } from "../../../../dist/node/util.js";
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { SignerType } from "../../../../dist/node/signer/types.js";
import type { CommunityQueryResultWithoutKey } from "../../../../dist/node/publications/community-query/types.js";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";

const pendingApprovalCommentProps = { challengeRequest: { challengeAnswers: { "0": "pending" } } };

// LocalCommunity-only: the tests read the community's database, drive its unpin flush and talk to its Kubo node, none
// of which an RPC client can reach.
describeSkipIfRpc.sequential("Private mod queue: the pins of its encrypted pages", async () => {
    let pkc: PKCType;
    let remotePKC: PKCType;
    let community: LocalCommunity;
    let modSigner: SignerType;

    const kubo = () => community._clientsManager.getDefaultKuboRpcClient()._client;

    const isPinned = async (cid: string): Promise<boolean> => {
        try {
            for await (const _pin of kubo().pin.ls({ paths: [cid] })) return true;
            return false;
        } catch (e) {
            if (/not pinned/.test((e as Error).message)) return false;
            throw e;
        }
    };

    const runGarbageCollection = async () => {
        for await (const _removed of kubo().repo.gc({ quiet: true })) {
            // drain
        }
    };

    const queryModQueue = async (): Promise<{
        answer: CommunityQueryResultWithoutKey & { key?: string };
        commentCids: string[];
    }> => {
        const query = await remotePKC.createCommunityQuery({
            communityAddress: community.address,
            signer: modSigner,
            query: { name: "modQueue" }
        });
        const verification = new Promise((resolve) => query.once("challengeverification", resolve));
        await query.publish();
        await verification;
        if (!query.raw.queryResult) throw Error("the query was not answered: " + JSON.stringify(query.publishingState));
        // the key of the pages is not in raw.queryResult: it stays on the pages instance, in memory
        const pagesKey = query.result!._key;
        const answer = { ...query.raw.queryResult, ...(pagesKey ? { key: uint8ArrayToString(pagesKey, "base64") } : undefined) };
        const commentCids: string[] = [];
        let pageCid = query.result!.pageCids.pendingApproval as string | undefined;
        while (pageCid) {
            const page = await query.result!.getPage({ cid: pageCid });
            commentCids.push(...page.comments.map((comment) => comment.cid));
            pageCid = page.nextCid;
        }
        return { answer, commentCids };
    };

    const pageCidOf = (answer: CommunityQueryResultWithoutKey): string => {
        const cid = answer.pageCids?.pendingApproval;
        if (!cid) throw Error("the answer has no page");
        return cid;
    };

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
    });

    afterAll(async () => {
        vi.useRealTimers();
        await community.delete();
        await pkc.destroy();
        await remotePKC.destroy();
    });

    let firstPageCid: string;
    let firstCommentCid: string;

    it("the page a moderator is given is pinned and survives a garbage collection", async () => {
        const { comment } = await publishCommentToModQueue({ community, pkc: remotePKC, commentProps: pendingApprovalCommentProps });
        firstCommentCid = comment.cid!;

        const { answer, commentCids } = await queryModQueue();
        firstPageCid = pageCidOf(answer);
        expect(commentCids).to.deep.equal([firstCommentCid]);
        expect(await isPinned(firstPageCid)).to.be.true;
        expect(community._dbHandler.arePinsStillHeld([firstPageCid])).to.be.true;

        await runGarbageCollection();

        expect(await isPinned(firstPageCid)).to.be.true;
        const again = await queryModQueue();
        expect(pageCidOf(again.answer)).to.equal(firstPageCid);
        expect(again.commentCids).to.deep.equal([firstCommentCid]);
    });

    let secondPageCid: string;

    it("a page the queue moved on from stays pinned for the grace period, then is unpinned, while the current one stays", async () => {
        const { comment } = await publishCommentToModQueue({ community, pkc: remotePKC, commentProps: pendingApprovalCommentProps });
        const { answer, commentCids } = await queryModQueue();
        secondPageCid = pageCidOf(answer);
        expect(secondPageCid).to.not.equal(firstPageCid);
        expect(answer.key).to.be.a("string");
        expect(new Set(commentCids)).to.deep.equal(new Set([firstCommentCid, comment.cid]));

        // Superseded, and a moderator who was given it may still be reading: pinned through a flush and a collection
        await unpinStaleCids(community);
        await runGarbageCollection();
        expect(await isPinned(firstPageCid)).to.be.true;

        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(Date.now() + 31 * 60 * 1000); // past UNPIN_GRACE_PERIOD_MS
            await community._privateModQueue.queriesForRecord(); // what every publish cycle does: renews the current lease
            await unpinStaleCids(community);
        } finally {
            vi.useRealTimers();
        }
        expect(await isPinned(firstPageCid)).to.be.false;
        expect(community._dbHandler.arePinsStillHeld([firstPageCid])).to.be.false;
        expect(await isPinned(secondPageCid)).to.be.true;
        expect(community._dbHandler.arePinsStillHeld([secondPageCid])).to.be.true;
    });

    it("pages whose pins a flush took are built again under a new key, not handed out", async () => {
        const before = await queryModQueue();
        expect(pageCidOf(before.answer)).to.equal(secondPageCid);

        // What a pending purge does: it unpins everything queued, whatever its time (issue #336)
        await unpinStaleCids(community, { bypassGracePeriod: true });
        expect(await isPinned(secondPageCid)).to.be.false;

        const after = await queryModQueue();
        const rebuiltPageCid = pageCidOf(after.answer);
        expect(rebuiltPageCid).to.not.equal(secondPageCid);
        expect(after.answer.key).to.not.equal(before.answer.key);
        expect(after.answer.stateId).to.equal(before.answer.stateId); // the queue did not change, only its pages
        expect(new Set(after.commentCids)).to.deep.equal(new Set(before.commentCids));
        expect(await isPinned(rebuiltPageCid)).to.be.true;
        secondPageCid = rebuiltPageCid;
    });

    it("a restart leaves no pin of the old pages and gives the queue a new state and key", async () => {
        const before = await queryModQueue();
        const pageCidBeforeRestart = pageCidOf(before.answer);

        await community.stop();
        expect(await isPinned(pageCidBeforeRestart)).to.be.false;

        await community.start();
        expect(community._dbHandler.arePinsStillHeld([pageCidBeforeRestart])).to.be.false; // no row left to unpin later
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.queries?.modQueue?.stateId !== before.answer.stateId
        });

        const after = await queryModQueue();
        expect(after.answer.stateId).to.not.equal(before.answer.stateId);
        expect(after.answer.key).to.not.equal(before.answer.key);
        expect(pageCidOf(after.answer)).to.not.equal(pageCidBeforeRestart);
        expect(new Set(after.commentCids)).to.deep.equal(new Set(before.commentCids));
        expect(await isPinned(pageCidOf(after.answer))).to.be.true;
        expect(await isPinned(pageCidBeforeRestart)).to.be.false;
    });

    // Holds the add of every encrypted page until the test lets it go, the way a slow Kubo would
    const holdEncryptedPageAdds = () => {
        const client = kubo();
        const realAdd = client.add.bind(client);
        let addReached = () => {};
        const reached = new Promise<void>((resolve) => (addReached = resolve));
        let letGo = () => {};
        const mayGo = new Promise<void>((resolve) => (letGo = resolve));
        const addedPageCids: string[] = [];
        const spy = vi.spyOn(client, "add").mockImplementation(async (...args: Parameters<typeof client.add>) => {
            const content = args[0];
            if (typeof content !== "string" || !content.includes('"aes-256-gcm"')) return realAdd(...args);
            addReached();
            await mayGo;
            const added = await realAdd(...args);
            addedPageCids.push(added.path);
            return added;
        });
        return { reached, letGo, addedPageCids, restore: () => spy.mockRestore() };
    };

    it("a flush that ignores the grace period while a query's pages are being added leaves no pin without a lease", async () => {
        // Drop the current pages, so the next query builds them
        await unpinStaleCids(community, { bypassGracePeriod: true });

        const held = holdEncryptedPageAdds();
        try {
            const query = await remotePKC.createCommunityQuery({
                communityAddress: community.address,
                signer: modSigner,
                query: { name: "modQueue" }
            });
            const verification = new Promise((resolve) => query.once("challengeverification", resolve));
            await query.publish();
            await held.reached; // the lease row is written, the page is not pinned yet

            // What a pending purge does in the publish cycle: it unpins everything queued, whatever its time
            await unpinStaleCids(community, { bypassGracePeriod: true });
            held.letGo();
            await verification;

            // The query is answered, with a page that is pinned and leased
            const answer = query.raw.queryResult;
            if (!answer) throw Error("the query was not answered: " + JSON.stringify(query.publishingState));
            const answeredPageCid = pageCidOf(answer);
            expect(await isPinned(answeredPageCid)).to.be.true;
            expect(community._dbHandler.arePinsStillHeld([answeredPageCid])).to.be.true;

            // And every page that was added is either unpinned or has a lease the flush will find
            expect(held.addedPageCids.length).to.be.greaterThan(0);
            for (const pageCid of held.addedPageCids)
                if (await isPinned(pageCid))
                    expect(community._dbHandler.arePinsStillHeld([pageCid]), `page ${pageCid} is pinned without a lease`).to.be.true;
        } finally {
            held.letGo();
            held.restore();
        }
    });

    it("a flush that is still unpinning other cids when a query's page is added leaves no pin without a lease", async () => {
        // Drop the current pages, so the next query builds them
        await unpinStaleCids(community, { bypassGracePeriod: true });

        // Something else for the flush to unpin, which the test holds, so that the flush is still running when the
        // page is added. It was never added to Kubo, so unpinning it changes nothing
        const otherCid = await calculateIpfsCidV0("a cid queued for unpin next to a private mod queue page " + Date.now());
        community._dbHandler.holdPinsUntil([otherCid], Date.now() + 60 * 60 * 1000);

        const held = holdEncryptedPageAdds();
        const client = kubo();
        const realPinRm = client.pin.rm.bind(client.pin);
        let letOtherUnpinGo = () => {};
        const otherUnpinMayGo = new Promise<void>((resolve) => (letOtherUnpinGo = resolve));
        let otherUnpinReached = () => {};
        const otherUnpinReachedPromise = new Promise<void>((resolve) => (otherUnpinReached = resolve));
        const unpinsInFlight = new Set<Promise<unknown>>();
        const pinRmSpy = vi.spyOn(client.pin, "rm").mockImplementation(async (...args: Parameters<typeof client.pin.rm>) => {
            if (String(args[0]) === otherCid) {
                otherUnpinReached();
                await otherUnpinMayGo;
                return realPinRm(...args);
            }
            const unpin = realPinRm(...args);
            unpinsInFlight.add(unpin.catch(() => {}));
            return unpin;
        });
        try {
            const query = await remotePKC.createCommunityQuery({
                communityAddress: community.address,
                signer: modSigner,
                query: { name: "modQueue" }
            });
            const verification = new Promise((resolve) => query.once("challengeverification", resolve));
            await query.publish();
            await held.reached; // the lease row is written, the page is not pinned yet

            // The flush has dealt with every cid but the held one, the page's lease included if it took it
            const flush = unpinStaleCids(community, { bypassGracePeriod: true });
            await otherUnpinReachedPromise;
            await Promise.all(unpinsInFlight);

            // The page is added and handed out while the flush is still running, then the flush finishes
            held.letGo();
            await verification;
            const answer = query.raw.queryResult;
            if (!answer) throw Error("the query was not answered: " + JSON.stringify(query.publishingState));
            letOtherUnpinGo();
            await flush;

            expect(held.addedPageCids.length).to.be.greaterThan(0);
            for (const pageCid of held.addedPageCids)
                if (await isPinned(pageCid))
                    expect(community._dbHandler.arePinsStillHeld([pageCid]), `page ${pageCid} is pinned without a lease`).to.be.true;
        } finally {
            held.letGo();
            letOtherUnpinGo();
            held.restore();
            pinRmSpy.mockRestore();
        }
    });

    it("a moderator whose role is removed while their query waits for the pages is not answered", async () => {
        const secondModSigner = await pkc.createSigner();
        await community.edit({
            roles: { [modSigner.address]: { role: "moderator" }, [secondModSigner.address]: { role: "moderator" } }
        });
        const publishQueryOf = async (signer: SignerType) => {
            const query = await remotePKC.createCommunityQuery({
                communityAddress: community.address,
                signer,
                query: { name: "modQueue" }
            });
            const verification = new Promise<{ challengeSuccess: boolean; reason?: string }>((resolve) =>
                query.once("challengeverification", resolve)
            );
            await query.publish();
            return { query, verification };
        };

        // The readers changed, so the next query builds the pages of a new state
        const held = holdEncryptedPageAdds();
        const answerSpy = vi.spyOn(community._privateModQueue, "answer");
        try {
            const first = await publishQueryOf(modSigner);
            await held.reached; // the first query holds the queue while its page is added

            // The second query passed its challenges and the role check, and waits behind the first
            const second = await publishQueryOf(secondModSigner);
            await vi.waitFor(() => expect(answerSpy.mock.calls.length).to.equal(2), { timeout: 30000, interval: 50 });

            await community.edit({ roles: { [modSigner.address]: { role: "moderator" } } });
            held.letGo();

            expect((await first.verification).challengeSuccess).to.be.true;
            const secondVerification = await second.verification;
            expect(second.query.raw.queryResult).to.be.undefined;
            expect(secondVerification.challengeSuccess).to.be.false;
            expect(secondVerification.reason).to.be.a("string");
        } finally {
            held.letGo();
            held.restore();
            answerSpy.mockRestore();
        }
    });

    it("the record names the roles that may ask as they are when its stateId is made, not as they were before it waited", async () => {
        // Drop the current pages, so the next query builds them and holds the queue while it does
        await unpinStaleCids(community, { bypassGracePeriod: true });
        const settingsBefore = community.settings!;

        const held = holdEncryptedPageAdds();
        try {
            const query = await remotePKC.createCommunityQuery({
                communityAddress: community.address,
                signer: modSigner,
                query: { name: "modQueue" }
            });
            await query.publish();
            await held.reached;

            // What the publish cycle asks for the record. It waits behind the query, and the roles change meanwhile
            const forRecord = community._privateModQueue.queriesForRecord();
            await community.edit({ settings: { ...settingsBefore, queries: { modQueue: { roles: ["admin"] } } } });
            held.letGo();

            const queries = await forRecord;
            expect(queries?.roles).to.deep.equal(["admin"]);
            // and the stateId next to them is the one of the state made for those roles
            expect(queries?.stateId).to.equal((await community._privateModQueue.queriesForRecord())?.stateId);
        } finally {
            held.letGo();
            held.restore();
            await community.edit({ settings: settingsBefore });
        }
    });

    it("a stop() while a query's pages are being added to Kubo leaves no pin behind", async () => {
        // Drop the current pages, so the next query builds them
        await unpinStaleCids(community, { bypassGracePeriod: true });

        // Hold the add of the encrypted page until the test lets it go, the way a slow Kubo would
        const client = kubo();
        const realAdd = client.add.bind(client);
        let addReached = () => {};
        const addReachedPromise = new Promise<void>((resolve) => (addReached = resolve));
        let letAddGo = () => {};
        const addMayGo = new Promise<void>((resolve) => (letAddGo = resolve));
        let addDone = (_pageCid: string) => {};
        const addDonePromise = new Promise<string>((resolve) => (addDone = resolve));
        const addSpy = vi.spyOn(client, "add").mockImplementation(async (...args: Parameters<typeof client.add>) => {
            const content = args[0];
            if (typeof content !== "string" || !content.includes('"aes-256-gcm"')) return realAdd(...args);
            addReached();
            await addMayGo;
            const added = await realAdd(...args);
            addDone(added.path);
            return added;
        });

        try {
            const query = await remotePKC.createCommunityQuery({
                communityAddress: community.address,
                signer: modSigner,
                query: { name: "modQueue" }
            });
            await query.publish();
            await addReachedPromise; // the lease row is written, the page is not pinned yet

            // stop() flushes every lease. The add finishes once stop() is done, or, if stop() waits for the page
            // being built, after a moment so that it can
            const stopPromise = community.stop();
            await Promise.race([stopPromise, new Promise((resolve) => setTimeout(resolve, 3000))]);
            letAddGo();
            const pageCid = await addDonePromise;
            await stopPromise;

            expect(await isPinned(pageCid)).to.be.false;
        } finally {
            letAddGo();
            addSpy.mockRestore();
        }
    });
});
