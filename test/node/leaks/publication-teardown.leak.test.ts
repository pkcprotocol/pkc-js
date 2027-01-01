// Leak suite (#496): non-RPC publisher. Each test asserts the clean behaviour.
import { mockPKC, mockGatewayPKC, generateMockPost, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import { it, beforeAll, afterAll, expect } from "vitest";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { ChallengeFileInput, ChallengeInput, ChallengeResultInput } from "../../../dist/node/community/types.js";
import { describeOnKuboHostOnly } from "../../helpers/community-host.js";

// it.fails: this is a known leak with no fix yet (#516). The body asserts the clean behaviour, so the test
// starts failing once the leak is fixed: remove the .fails then.

type PublishThresholds = {
    _publishToDifferentProviderThresholdSeconds: number;
    _setProviderFailureThresholdSeconds: number;
};

const THRESHOLD_SECONDS = 2;

const waitFor = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
};

// Skipped under RPC: registers in-process challenge factories and drives a non-RPC publisher's watchdog
// Not on a Helia host: the publisher's Kubo pubsub is an in-process mock, which the host's real gossipsub never hears
describeOnKuboHostOnly("leak: publications that never leave pkc._publishingPublications", () => {
    let pkc: PKCType;
    let publisherPKC: PKCType;
    let silentCommunity: LocalCommunity;
    let neverVerifyingCommunity: LocalCommunity;
    let openCommunity: LocalCommunity;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));

    const neverAnsweringChallenge = (): ChallengeFileInput => ({
        type: "text/plain",
        description: "Holds every challenge until the test is over",
        getChallenge: async () => {
            await held;
            return { success: false, error: "test is over" };
        }
    });
    const neverVerifyingChallenge = (): ChallengeFileInput => {
        const type: ChallengeInput["type"] = "text/plain";
        return {
            type,
            description: "Sends a challenge and then never verifies the answer",
            getChallenge: async (): Promise<ChallengeInput> => ({
                challenge: "1+1=?",
                type,
                verify: async (): Promise<ChallengeResultInput> => {
                    await held;
                    return { success: false, error: "test is over" };
                }
            })
        };
    };

    const startCommunity = async (challenges: { name: string }[]) => {
        const community = (await pkc.createCommunity()) as LocalCommunity;
        await community.edit({ settings: { challenges } });
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        return community;
    };

    beforeAll(async () => {
        pkc = await mockPKC();
        pkc.settings.challenges = { "never-answering": neverAnsweringChallenge, "never-verifying": neverVerifyingChallenge };
        silentCommunity = await startCommunity([{ name: "never-answering" }]);
        neverVerifyingCommunity = await startCommunity([{ name: "never-verifying" }]);
        openCommunity = await startCommunity([]);
        publisherPKC = await mockGatewayPKC({
            forceMockPubsub: true,
            pkcOptions: { pubsubKuboRpcClientsOptions: ["http://localhost:15002/api/v0"] }
        });
    });

    afterAll(async () => {
        release();
        await publisherPKC?.destroy();
        await silentCommunity?.delete();
        await neverVerifyingCommunity?.delete();
        await openCommunity?.delete();
        await pkc?.destroy();
    });

    const shortenThresholds = (post: object) => {
        const internals = post as unknown as PublishThresholds;
        internals._publishToDifferentProviderThresholdSeconds = THRESHOLD_SECONDS;
        internals._setProviderFailureThresholdSeconds = THRESHOLD_SECONDS;
    };

    // A second publish() on the same instance used to start a second exchange whose requests the first one's
    // bookkeeping miscounted, so it never reached "failed" and never left the registry (#516). An instance now runs one
    // exchange: the second call rejects, and a retry is a new instance
    it("a second publish() on the same instance rejects and leaves nothing registered", async () => {
        const post = await generateMockPost({ communityAddress: silentCommunity.address, pkc: publisherPKC });
        const errors: string[] = [];
        post.on("error", (e: Error & { code?: string }) => errors.push(e.code ?? e.message));
        shortenThresholds(post);
        try {
            await post.publish();
            const firstRunLeft = await waitFor(() => !publisherPKC._publishingPublications.has(post), 30_000);
            const firstRun = { left: firstRunLeft, publishingState: post.publishingState, errors: errors.length };

            const secondPublishCode = await post.publish().then(
                (): string | undefined => undefined,
                (e: { code?: string }) => e.code
            );
            const secondRun = {
                code: secondPublishCode,
                registered: publisherPKC._publishingPublications.has(post),
                state: post.state,
                publishingState: post.publishingState,
                errors: errors.length
            };

            expect({ firstRun, secondRun }).toEqual({
                firstRun: { left: true, publishingState: "failed", errors: 1 },
                secondRun: {
                    code: "ERR_PUBLICATION_PUBLISH_ALREADY_CALLED",
                    registered: false,
                    state: "stopped",
                    publishingState: "failed",
                    errors: 1
                }
            });
        } finally {
            await post.stop();
        }
    });

    it.fails("an answered challenge whose verification never arrives is given up on", async () => {
        const post = await generateMockPost({ communityAddress: neverVerifyingCommunity.address, pkc: publisherPKC });
        post.on("error", () => {});
        shortenThresholds(post);
        try {
            const challenged = new Promise<void>((resolve) => post.once("challenge", () => resolve()));
            await post.publish();
            await challenged;
            await post.publishChallengeAnswers({ challengeAnswers: { "0": "2" } });
            const left = await waitFor(() => !publisherPKC._publishingPublications.has(post), THRESHOLD_SECONDS * 10 * 1000);
            expect({ left, publishingState: post.publishingState }).toEqual({ left: true, publishingState: "failed" });
        } finally {
            await post.stop();
        }
    });
});
