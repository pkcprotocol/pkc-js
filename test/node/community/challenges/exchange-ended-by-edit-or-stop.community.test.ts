// A community ends every challenge exchange it is still deciding when an edit of it is accepted and when it is stopped
// (issue #656). The author gets a failed challenge verification that says which, at once, and can publish again.
//
// Before, an edit that landed during an exchange changed the community under it: the exchange's challenges are indexed
// into the settings.challenges list it started with, so a deferred challenge was loaded from another entry, and a
// challenge read another entry's options. A stop left the authors of running exchanges waiting for their timeout.
//
// The first two suites use only the public API and the built-in question challenge, so they also run over RPC, where
// the community lives on the RPC server. The last one drives a LocalCommunity in this process.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuidV4 } from "uuid";
import {
    generateMockPost,
    mockPKC,
    mockPKCNoDataPathWithOnlyKuboClient,
    publishWithExpectedResult,
    resolveWhenConditionIsTrue
} from "../../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import { messages } from "../../../../dist/node/errors.js";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { PKCError } from "../../../../dist/node/pkc-error.js";
import type { Comment } from "../../../../dist/node/publications/comment/comment.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../../dist/node/community/rpc-local-community.js";
import type { ChallengeFileInput, ChallengeResultInput, CommunityChallengeSetting } from "../../../../dist/node/community/types.js";
import type {
    DecryptedChallengeMessageType,
    DecryptedChallengeVerificationMessageType
} from "../../../../dist/node/pubsub-messages/types.js";

const EDITED = messages.ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE;
const STOPPED = messages.ERR_COMMUNITY_STOPPED_DURING_CHALLENGE_EXCHANGE;

const question = (text: string, answer: string): CommunityChallengeSetting => ({ name: "question", options: { question: text, answer } });
const QUESTION = question("1+1=?", "2");

const waitFor = async (predicate: () => boolean, message: string, timeoutMs = 30_000): Promise<void> => {
    const startedAt = Date.now();
    while (!predicate()) {
        if (Date.now() - startedAt > timeoutMs) throw new Error(message);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const clonePublication = <T>(value: T): T => JSON.parse(JSON.stringify(value));

type Exchange = {
    post: Comment;
    challenges: DecryptedChallengeMessageType[];
    verifications: DecryptedChallengeVerificationMessageType[];
};

const listenToExchange = (post: Comment): Exchange => {
    const exchange: Exchange = { post, challenges: [], verifications: [] };
    post.on("challenge", (challenge) => exchange.challenges.push(challenge));
    post.on("challengeverification", (verification) => exchange.verifications.push(verification));
    post.on("error", () => {}); // a failed publish is asserted through its verification
    return exchange;
};

// Publishes a post and returns once its author has been sent the challenge and has not answered it
const publishUntilChallenged = async (publisher: PKCType, communityAddress: string): Promise<Exchange> => {
    const exchange = listenToExchange(await generateMockPost({ communityAddress, pkc: publisher }));
    await exchange.post.publish();
    await waitFor(() => exchange.challenges.length >= 1, "the author was never sent a challenge");
    return exchange;
};

const expectEndedWith = async (exchange: Exchange, reason: string) => {
    await waitFor(() => exchange.verifications.length >= 1, `the exchange was not failed (expected: ${reason})`);
    expect(exchange.verifications).to.have.length(1);
    expect(exchange.verifications[0].challengeSuccess).to.equal(false);
    expect(exchange.verifications[0].reason).to.equal(reason);
    expect(exchange.post.cid).to.equal(undefined);
};

const answerAndExpectAccepted = async (exchange: Exchange, answer: string) => {
    await exchange.post.publishChallengeAnswers({ challengeAnswers: { "0": answer } });
    await waitFor(() => exchange.verifications.length >= 1, "the answered exchange got no verification");
    expect(exchange.verifications[0].reason).to.equal(undefined);
    expect(exchange.verifications[0].challengeSuccess).to.equal(true);
    expect(exchange.post.cid).to.be.a("string");
};

const startCommunityWithChallenges = async (pkc: PKCType, challenges: CommunityChallengeSetting[]) => {
    const community = (await pkc.createCommunity()) as LocalCommunity | RpcLocalCommunity;
    community.setMaxListeners(100);
    await community.edit({ settings: { challenges } });
    await community.start();
    await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
    return community;
};

// "same PKC": the author publishes through the PKC that runs the community (in this process, or over RPC to the server
// that runs it), so the exchange never goes over pubsub. "another node": the author is a separate node with no
// communities of its own, so the request, the challenge and the verification all cross pubsub.
for (const publisherKind of ["same PKC", "another node"] as const)
    describe(`a challenge exchange its community is still deciding, author on ${publisherKind} (issue #656)`, () => {
        let pkc: PKCType;
        let publisher: PKCType;
        let community: LocalCommunity | RpcLocalCommunity;

        beforeAll(async () => {
            pkc = await mockPKC();
            publisher = publisherKind === "same PKC" ? pkc : await mockPKCNoDataPathWithOnlyKuboClient();
            community = await startCommunityWithChallenges(pkc, [QUESTION]);
        });

        afterAll(async () => {
            await community.delete();
            if (publisher !== pkc) await publisher.destroy();
            await pkc.destroy();
        });

        it("is failed at once by an accepted edit, and its author is told why", async () => {
            const exchange = await publishUntilChallenged(publisher, community.address);
            await community.edit({ title: `edited ${uuidV4()}` });
            await expectEndedWith(exchange, EDITED);
            await exchange.post.stop();
        });

        it("is failed by an edit that changes nothing, too: every accepted edit ends it", async () => {
            const exchange = await publishUntilChallenged(publisher, community.address);
            await community.edit({});
            await expectEndedWith(exchange, EDITED);
            await exchange.post.stop();
        });

        it("goes on when an edit is refused: the author answers and is accepted", async () => {
            const exchange = await publishUntilChallenged(publisher, community.address);
            await expect(community.edit({ title: 5 as unknown as string })).rejects.toBeTruthy();
            await sleep(500); // room for a failed verification that should not come
            expect(exchange.verifications).to.have.length(0);
            await answerAndExpectAccepted(exchange, "2");
            await exchange.post.stop();
        });

        it("the same signed publication, published again after its exchange was ended, gets an exchange of its own", async () => {
            const exchange = await publishUntilChallenged(publisher, community.address);
            await community.edit({ title: `edited ${uuidV4()}` });
            await expectEndedWith(exchange, EDITED);

            const retry = listenToExchange(await publisher.createComment(clonePublication(exchange.post.raw.pubsubMessageToPublish!)));
            await retry.post.publish();
            await waitFor(() => retry.challenges.length >= 1, "the republished publication was never challenged");
            await answerAndExpectAccepted(retry, "2");
            await retry.post.stop();
            await exchange.post.stop();
        });

        it("a publication made after the edit runs on the edited challenges", async () => {
            await community.edit({ settings: { ...community.settings, challenges: [question("2+2=?", "4")] } });
            try {
                const exchange = await publishUntilChallenged(publisher, community.address);
                expect(JSON.stringify(exchange.challenges[0].challenges)).to.include("2+2=?");
                await answerAndExpectAccepted(exchange, "4");
                await exchange.post.stop();
            } finally {
                await community.edit({ settings: { ...community.settings, challenges: [QUESTION] } });
            }
        });

        it("an admin's CommunityEdit ends the other exchanges, and not its own", async () => {
            const adminSigner = await publisher.createSigner();
            await community.edit({
                roles: { [adminSigner.address]: { role: "admin" } },
                settings: { ...community.settings, challenges: [{ ...QUESTION, exclude: [{ roles: ["admin"] }] }] }
            });
            try {
                const waitingAuthor = await publishUntilChallenged(publisher, community.address);
                const description = `edited by an admin ${uuidV4()}`;
                const communityEdit = await publisher.createCommunityEdit({
                    communityEdit: { description },
                    communityAddress: community.address,
                    signer: adminSigner
                });
                // Its exchange has its verdict by the time the edit it carries is applied, so it is stored and verified
                await publishWithExpectedResult({ publication: communityEdit, expectedChallengeSuccess: true });
                await expectEndedWith(waitingAuthor, EDITED);
                await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.description === description });
                await waitingAuthor.post.stop();
            } finally {
                await community.edit({ settings: { ...community.settings, challenges: [QUESTION] } });
            }
        });

        it("is failed by stop(), which tells its author that the community was stopped", async () => {
            const exchange = await publishUntilChallenged(publisher, community.address);
            await community.stop();
            // stop() resolves once the verification went out, so the author has it by now or within the pubsub hop
            await expectEndedWith(exchange, STOPPED);
            await exchange.post.stop();

            // and the community runs its exchanges again once it is started
            await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.startedState === "succeeded" });
            const next = await publishUntilChallenged(publisher, community.address);
            await answerAndExpectAccepted(next, "2");
            await next.post.stop();
        });
    });

describe("a challenge exchange of a community that is deleted or renamed (issue #656)", () => {
    it("delete() fails it as a stop does", async () => {
        const pkc = await mockPKC();
        const community = await startCommunityWithChallenges(pkc, [QUESTION]);
        try {
            const exchange = await publishUntilChallenged(pkc, community.address);
            await community.delete();
            await expectEndedWith(exchange, STOPPED);
            await exchange.post.stop();
        } finally {
            await pkc.destroy();
        }
    });

    it("a rename fails it as an edit does, though the rename stops the community on its way", async () => {
        const pkc = await mockPKC(undefined, false, false, true); // real storage and the mock resolver, as a rename needs
        const community = await startCommunityWithChallenges(pkc, [QUESTION]);
        try {
            const exchange = await publishUntilChallenged(pkc, community.address);
            const newAddress = `exchange-ended-by-rename-${uuidV4()}.bso`;
            await community.edit({ address: newAddress });
            expect(community.address).to.equal(newAddress);
            await expectEndedWith(exchange, EDITED);
            await exchange.post.stop();
        } finally {
            await community.delete();
            await pkc.destroy();
        }
    });
});

// Not over RPC: registers challenge code on this process's pkc.settings.challenges, which the RPC server's pkc does not
// have, creates a second instance of the community in this process, and reads and patches the community's private state.
describeSkipIfRpc("a challenge exchange ended while its challenges run, in this process (issue #656)", () => {
    let pkc: PKCType;
    let remotePublisher: PKCType;
    let community: LocalCommunity;

    // What the gated challenge of one exchange waits on, and what it was handed
    type Gate = {
        entered: Promise<void>; // settles once the challenge is running
        markEntered: () => void;
        released: Promise<ChallengeResultInput>; // what the challenge returns, once the test releases it
        release: (result: ChallengeResultInput) => void;
        signal: AbortSignal | undefined; // the abortSignal the challenge received
    };
    let gate: Gate;
    let laterChallengeCalls = 0;
    const newGate = (): Gate => {
        let markEntered!: () => void;
        const entered = new Promise<void>((resolve) => (markEntered = resolve));
        let release!: (result: ChallengeResultInput) => void;
        const released = new Promise<ChallengeResultInput>((resolve) => (release = resolve));
        return { entered, markEntered, released, release, signal: undefined };
    };
    // An automatic challenge that waits until the test releases it, and one after it that counts its calls
    const gatedChallenge = (): ChallengeFileInput => ({
        type: "text/plain",
        description: "Waits until the test releases it",
        getChallenge: async ({ abortSignal }) => {
            const current = gate;
            current.signal = abortSignal;
            current.markEntered();
            return current.released;
        }
    });
    const countedChallenge = (): ChallengeFileInput => ({
        type: "text/plain",
        description: "Counts its calls",
        getChallenge: async () => {
            laterChallengeCalls++;
            return { success: true };
        }
    });
    const GATED = [{ name: "gated" }, { name: "counted" }];

    const countCommentRows = (signature: string): number => {
        const dbHandler = community._dbHandler as unknown as { _db: { prepare(sql: string): { get(...params: string[]): { n: number } } } };
        return dbHandler._db.prepare("SELECT COUNT(*) AS n FROM comments WHERE json_extract(signature, '$.signature') = ?").get(signature)
            .n;
    };

    const publishIntoGate = async (publisher: PKCType, target: LocalCommunity = community): Promise<Exchange> => {
        gate = newGate();
        laterChallengeCalls = 0;
        const exchange = listenToExchange(await generateMockPost({ communityAddress: target.address, pkc: publisher }));
        await exchange.post.publish();
        await gate.entered;
        return exchange;
    };

    beforeAll(async () => {
        pkc = await mockPKC();
        remotePublisher = await mockPKCNoDataPathWithOnlyKuboClient();
        pkc.settings.challenges = { gated: gatedChallenge, counted: countedChallenge };
        community = (await startCommunityWithChallenges(pkc, GATED)) as LocalCommunity;
    });

    afterAll(async () => {
        await community.delete();
        await remotePublisher.destroy();
        await pkc.destroy();
    });

    it("an edit fails it without waiting for the challenge, calls no later challenge and stores nothing", async () => {
        const exchange = await publishIntoGate(pkc);
        const signature = exchange.post.signature!.signature;
        expect(gate.signal).to.be.instanceOf(AbortSignal);
        expect(gate.signal!.aborted).to.equal(false);
        expect(community._challengeExchangesBeingDecided.size).to.equal(1);

        await community.edit({ title: `edited ${uuidV4()}` });
        await expectEndedWith(exchange, EDITED); // the gated challenge has not returned
        expect(gate.signal!.aborted).to.equal(true);
        expect((gate.signal!.reason as PKCError).code).to.equal("ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE");
        expect(community._challengeExchangesBeingDecided.size).to.equal(0);

        // The challenge ignored the signal and now passes the author. Nothing comes of it.
        gate.release({ success: true });
        await sleep(500);
        expect(laterChallengeCalls).to.equal(0);
        expect(exchange.verifications).to.have.length(1);
        expect(countCommentRows(signature)).to.equal(0);
        expect(community._inFlightPublicationExchanges.has(signature)).to.equal(false);
        await exchange.post.stop();
    });

    it("an edit made through another instance of the community ends it too", async () => {
        const exchange = await publishIntoGate(pkc);
        const otherInstance = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
        expect(otherInstance.state).to.equal("stopped");
        await otherInstance.edit({ title: `edited through another instance ${uuidV4()}` });
        await expectEndedWith(exchange, EDITED);
        gate.release({ success: true });
        await exchange.post.stop();
    });

    it("an exchange that has its verdict when the edit lands is stored and verified", async () => {
        const exchange = await publishIntoGate(pkc);
        gate.release({ success: true });
        // The exchange is decided as soon as the last challenge returned: an edit called in the turn after that does not end it
        await waitFor(() => community._challengeExchangesBeingDecided.size === 0, "the exchange never left the challenge stage");
        await community.edit({ title: `edited ${uuidV4()}` });
        await waitFor(() => exchange.verifications.length >= 1, "the decided exchange got no verification");
        expect(exchange.verifications[0].challengeSuccess).to.equal(true);
        expect(exchange.post.cid).to.be.a("string");
        expect(laterChallengeCalls).to.equal(1);
        expect(countCommentRows(exchange.post.signature!.signature)).to.equal(1);
        await exchange.post.stop();
    });

    it("stop() fails it, hands the challenge the reason, and still resolves when the verification cannot be published", async () => {
        // the author is another node, so the verification has to cross pubsub
        const exchange = await publishIntoGate(remotePublisher);
        const clientsManager = community._clientsManager;
        const pubsubPublish = clientsManager.pubsubPublish.bind(clientsManager);
        let failedPublishes = 0;
        clientsManager.pubsubPublish = async () => {
            failedPublishes++;
            throw new Error("the verification could not be published");
        };
        try {
            await community.stop();
        } finally {
            clientsManager.pubsubPublish = pubsubPublish;
        }
        expect(community.state).to.equal("stopped");
        expect(failedPublishes).to.equal(1);
        expect(gate.signal!.aborted).to.equal(true);
        expect((gate.signal!.reason as PKCError).code).to.equal("ERR_COMMUNITY_STOPPED_DURING_CHALLENGE_EXCHANGE");
        expect(community._challengeExchangesBeingDecided.size).to.equal(0);
        gate.release({ success: true });
        await exchange.post.stop();

        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.startedState === "succeeded" });
    });

    // Issue #721: stop() did not wait for an exchange that already had its verdict. Its publication was still being
    // stored when stop() closed the DB, so the store failed on the closed connection, the author got a failed
    // verification after stop() resolved, and the publication was lost.
    it("stop() waits for an exchange that has its verdict: the publication is stored and verified before stop() resolves", async () => {
        const exchange = await publishIntoGate(pkc);
        const content = exchange.post.content!;
        const signature = exchange.post.signature!.signature;

        // Hold the store of this post at its kubo add, the await before its DB write
        const kuboClient = community._clientsManager.getDefaultKuboRpcClient()._client;
        const addBefore = kuboClient.add;
        let releaseStore!: () => void;
        const storeReleased = new Promise<void>((resolve) => (releaseStore = resolve));
        let markStoreHeld!: () => void;
        const storeHeld = new Promise<void>((resolve) => (markStoreHeld = resolve));
        kuboClient.add = (async (...args: Parameters<typeof addBefore>) => {
            if (typeof args[0] === "string" && args[0].includes(content)) {
                markStoreHeld();
                await storeReleased;
            }
            return addBefore(...args);
        }) as typeof addBefore;
        // On current master stop() closes the DB under the held store: release it right then. A stop() that waits for
        // the store never gets here before it, and the store is released after a second instead
        const dbHandler = community._dbHandler;
        const destoryConnectionBefore = dbHandler.destoryConnection.bind(dbHandler);
        dbHandler.destoryConnection = async () => {
            await destoryConnectionBefore();
            releaseStore();
        };
        try {
            gate.release({ success: true });
            await storeHeld; // the exchange has its verdict and its publication is being stored
            const stopping = community.stop();
            setTimeout(releaseStore, 1000);
            await stopping;
            // stop() waited for the request to be handled: its publication stored and its verification sent
            expect(community._challengeRequestsBeingHandled?.size ?? 0, "a request was still being handled when stop() resolved").to.equal(
                0
            );
            // The author is in this process, and its comment gets the verification a moment after it was sent
            await waitFor(() => exchange.verifications.length >= 1, "the accepted exchange got no verification");
            expect(exchange.verifications.map((v) => ({ challengeSuccess: v.challengeSuccess, reason: v.reason }))).toEqual([
                { challengeSuccess: true, reason: undefined }
            ]);
        } finally {
            releaseStore();
            kuboClient.add = addBefore;
            dbHandler.destoryConnection = destoryConnectionBefore;
            await exchange.post.stop();
            // the next tests use the community started
            await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.startedState === "succeeded" });
        }
        expect(countCommentRows(signature), "the accepted publication was not stored").to.equal(1);
    });

    it("stop() also fails the request that was waiting behind the exchange it ended, and waits for both", async () => {
        const verifiedByCommunity: string[] = [];
        const recordVerification = (verification: DecryptedChallengeVerificationMessageType) =>
            verifiedByCommunity.push(verification.reason ?? "no reason");
        community.on("challengeverification", recordVerification);
        const requestsBefore = community._ongoingChallengeExchanges.size;
        const exchange = await publishIntoGate(pkc);
        // The same signed publication under a new challengeRequestId, as a client sends it when it hears nothing (issue
        // #228). It waits for the first exchange. When stop() ended that one, this request used to begin an exchange of
        // its own on the community that was going down: its challenge ran, and its author was told nothing.
        const retry = listenToExchange(await pkc.createComment(clonePublication(exchange.post.raw.pubsubMessageToPublish!)));
        await retry.post.publish();
        await waitFor(() => community._ongoingChallengeExchanges.size === requestsBefore + 2, "the second request never arrived");
        try {
            await community.stop();
            // both verifications went out before stop() resolved
            expect(verifiedByCommunity).to.deep.equal([STOPPED, STOPPED]);
            expect(community._challengeExchangesBeingDecided.size).to.equal(0);
            await expectEndedWith(exchange, STOPPED);
            await expectEndedWith(retry, STOPPED);
            expect(laterChallengeCalls).to.equal(0);
        } finally {
            community.off("challengeverification", recordVerification);
            gate.release({ success: true });
            await exchange.post.stop();
            await retry.post.stop();
            if (community.state === "stopped") await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.startedState === "succeeded" });
        }
    });

    it("stop() waits no longer than its limit for a verification whose publish never settles", async () => {
        const exchange = await publishIntoGate(remotePublisher);
        const clientsManager = community._clientsManager;
        const pubsubPublish = clientsManager.pubsubPublish.bind(clientsManager);
        let releaseStuckPublish!: () => void;
        const stuckPublish = new Promise<void>((resolve) => (releaseStuckPublish = resolve));
        clientsManager.pubsubPublish = () => stuckPublish;
        const limit = community._maxMsStopWaitsForChallengeRequests;
        community._maxMsStopWaitsForChallengeRequests = 300;
        const stopPromise = community.stop();
        try {
            const outcome = await Promise.race([stopPromise.then(() => "stopped"), sleep(5000).then(() => "still waiting")]);
            expect(outcome).to.equal("stopped");
            expect(community.state).to.equal("stopped");
        } finally {
            community._maxMsStopWaitsForChallengeRequests = limit;
            clientsManager.pubsubPublish = pubsubPublish;
            releaseStuckPublish();
            gate.release({ success: true });
            await stopPromise;
            await exchange.post.stop();
            await community.start();
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.startedState === "succeeded" });
        }
    });

    it("a local author's exchange is failed without a pubsub publish, so a pubsub that is down does not cost them the verification", async () => {
        const exchange = await publishIntoGate(pkc);
        const clientsManager = community._clientsManager;
        const pubsubPublish = clientsManager.pubsubPublish.bind(clientsManager);
        let publishes = 0;
        clientsManager.pubsubPublish = async () => {
            publishes++;
            throw new Error("pubsub is down");
        };
        try {
            await community.edit({ title: `edited ${uuidV4()}` });
            await expectEndedWith(exchange, EDITED);
            expect(publishes).to.equal(0);
        } finally {
            clientsManager.pubsubPublish = pubsubPublish;
            gate.release({ success: true });
            await exchange.post.stop();
        }
    });

    // The author is another node. It sent its request to the topic the community was on, and that is where it listens.
    const editsThatChangeTheChallengeTopic: [string, (edited: LocalCommunity) => Parameters<LocalCommunity["edit"]>[0]][] = [
        ["moves the community to another pubsubTopic", () => ({ pubsubTopic: `exchange-ended-moved-${uuidV4()}` })],
        [
            "turns the pubsub challenge exchange off",
            // a community without a challenge exchange cannot keep the private mod queue a new community has (issue #717)
            (edited) => ({
                settings: { ...edited.settings, disablePubsubChallengeExchange: true, modQueue: { visibility: "public" } }
            })
        ]
    ];
    for (const [what, editOf] of editsThatChangeTheChallengeTopic)
        it(`an edit that ${what} fails the exchange on the topic its request came in on`, async () => {
            const edited = (await startCommunityWithChallenges(pkc, GATED)) as LocalCommunity;
            const clientsManager = edited._clientsManager;
            const pubsubPublish = clientsManager.pubsubPublish.bind(clientsManager);
            const topicsPublishedTo: string[] = [];
            try {
                const topicOfRequest = edited.pubsubTopic ?? edited.address;
                const exchange = await publishIntoGate(remotePublisher, edited);
                clientsManager.pubsubPublish = async (topic, message) => {
                    topicsPublishedTo.push(topic);
                    return pubsubPublish(topic, message);
                };
                await edited.edit(editOf(edited));
                await expectEndedWith(exchange, EDITED);
                expect(topicsPublishedTo).to.deep.equal([topicOfRequest]);
                gate.release({ success: true });
                await exchange.post.stop();
            } finally {
                clientsManager.pubsubPublish = pubsubPublish;
                await edited.delete();
            }
        });

    it("no exchange stays registered, whichever way it ends: accepted, refused, ended, or never answered", async () => {
        const registered = () => community._challengeExchangesBeingDecided.size;
        await community.edit({ settings: { ...community.settings, challenges: [QUESTION] } });
        const ttl = community._challengeExchangeTtlMs;
        try {
            const accepted = await publishUntilChallenged(pkc, community.address);
            expect(registered()).to.equal(1);
            await answerAndExpectAccepted(accepted, "2");
            expect(registered()).to.equal(0);

            const refused = await publishUntilChallenged(pkc, community.address);
            await refused.post.publishChallengeAnswers({ challengeAnswers: { "0": "3" } });
            await waitFor(() => refused.verifications.length >= 1, "the wrongly answered exchange got no verification");
            expect(refused.verifications[0].challengeSuccess).to.equal(false);
            expect(registered()).to.equal(0);

            const ended = await publishUntilChallenged(pkc, community.address);
            await community.edit({ title: `edited ${uuidV4()}` });
            await expectEndedWith(ended, EDITED);
            expect(registered()).to.equal(0);
            // what makes the community answer a late challenge answer with "no prior challenge request"
            expect(community._ongoingChallengeExchanges.has(ended.verifications[0].challengeRequestId.toString())).to.equal(false);

            community._challengeExchangeTtlMs = 1500;
            const unanswered = await publishUntilChallenged(pkc, community.address);
            await expectEndedWith(unanswered, messages.ERR_COMMUNITY_TIMED_OUT_WAITING_FOR_CHALLENGE_ANSWER);
            expect(registered()).to.equal(0);

            for (const exchange of [accepted, refused, ended, unanswered]) await exchange.post.stop();
        } finally {
            community._challengeExchangeTtlMs = ttl;
            await community.edit({ settings: { ...community.settings, challenges: GATED } });
        }
    });
});
