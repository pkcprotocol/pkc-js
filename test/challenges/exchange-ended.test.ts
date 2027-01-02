// A community ends a challenge exchange that is still being decided when it is edited or stopped (issue #656). It does
// so by aborting the signal it handed getChallengeVerification(). These tests drive that function directly, with a fake
// community, and abort the signal at each point an exchange can be at.
import { describe, expect, it } from "vitest";
import { createRegistry, registerEntries, type Registry } from "../../dist/node/pkc/registry.js";
import Logger from "@pkcprotocol/pkc-logger";
import { getChallengeVerification } from "../../dist/node/runtime/node/community/challenges/index.js";
import { PKCError } from "../../dist/node/pkc-error.js";
import type { GetChallengeAnswers } from "../../dist/node/runtime/node/community/challenges/index.js";
import type {
    ChallengeFileFactoryInput,
    ChallengeFileInput,
    ChallengeInput,
    ChallengeResultInput,
    CommunityChallengeSetting
} from "../../dist/node/community/types.js";
import type { DecryptedChallengeRequestMessageTypeWithCommunityAuthor } from "../../dist/node/pubsub-messages/types.js";
import type { LocalCommunity } from "../../dist/node/runtime/node/community/local-community.js";

const testLog = Logger({ namespace: "pkc-js:test:exchange-ended" });

const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};
// lets every promise callback that is already due run
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const request = {
    challengeRequestId: new Uint8Array([1]),
    comment: { author: { address: "author" }, signature: { publicKey: "tNabp+H7mA3NqQYsQRK9qci32Lz0F5Z5NnNGPKVZMHs" } }
} as unknown as DecryptedChallengeRequestMessageTypeWithCommunityAuthor;

type GetChallenge = ChallengeFileInput["getChallenge"];

// A fake community whose settings.challenges are the given entries, each run by the getChallenge registered under its name
const fakeCommunity = (challengeSettings: CommunityChallengeSetting[], getChallengeByName: Record<string, GetChallenge>) => {
    const factories: Record<string, ChallengeFileFactoryInput> = Object.fromEntries(
        Object.entries(getChallengeByName).map(([name, getChallenge]) => [name, () => ({ type: "text/plain", getChallenge })])
    );
    return {
        address: "test-community",
        _log: testLog,
        _slowGetChallengeWarningMs: 60_000,
        _pkc: {
            getComment: async (): Promise<undefined> => undefined,
            settings: { challenges: createRegistry({ builtIns: {}, registered: factories }) }
        },
        settings: { challenges: challengeSettings }
    } as unknown as LocalCommunity;
};

const endReason = () => new PKCError("ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE", { communityAddress: "test-community" });
const neverAnswered: GetChallengeAnswers = () => new Promise(() => {});

describe("a challenge exchange that the community ends (issue #656)", () => {
    it("rejects with the signal's reason at once, while a challenge is still running", async () => {
        const entered = deferred();
        const released = deferred<ChallengeResultInput>();
        const community = fakeCommunity([{ name: "slow" }], {
            slow: async () => {
                entered.resolve();
                return released.promise;
            }
        });
        const controller = new AbortController();
        const exchange = getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: neverAnswered,
            abortSignal: controller.signal
        });
        await entered.promise;

        const reason = endReason();
        controller.abort(reason);
        // the challenge has not returned: the exchange does not wait for it
        await expect(exchange).rejects.toBe(reason);
        released.resolve({ success: true });
    });

    it("calls no later challenge, and drops what the running one returns", async () => {
        const entered = deferred();
        const released = deferred<ChallengeResultInput>();
        let laterChallengeCalls = 0;
        const community = fakeCommunity([{ name: "slow" }, { name: "later" }], {
            slow: async () => {
                entered.resolve();
                return released.promise;
            },
            later: async () => {
                laterChallengeCalls++;
                return { success: true };
            }
        });
        const controller = new AbortController();
        const exchange = getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: neverAnswered,
            abortSignal: controller.signal
        });
        await entered.promise;
        const reason = endReason();
        controller.abort(reason);
        await expect(exchange).rejects.toBe(reason);

        // The challenge that was running ignores the signal and passes the author. Nothing comes of it.
        released.resolve({ success: true });
        await flush();
        expect(laterChallengeCalls).to.equal(0);
    });

    it("hands every challenge the signal, which carries the reason once the exchange is ended", async () => {
        const entered = deferred();
        const released = deferred<ChallengeResultInput>();
        const seenSignals: (AbortSignal | undefined)[] = [];
        const community = fakeCommunity([{ name: "first" }, { name: "slow" }], {
            first: async ({ abortSignal }) => {
                seenSignals.push(abortSignal);
                return { success: true };
            },
            slow: async ({ abortSignal }) => {
                seenSignals.push(abortSignal);
                entered.resolve();
                return released.promise;
            }
        });
        const controller = new AbortController();
        const exchange = getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: neverAnswered,
            abortSignal: controller.signal
        });
        await entered.promise;
        expect(seenSignals).to.have.length(2);
        expect(seenSignals[0]).to.be.instanceOf(AbortSignal);
        expect(seenSignals[1]).to.equal(seenSignals[0]);
        expect(seenSignals[0]!.aborted).to.equal(false);

        const reason = endReason();
        controller.abort(reason);
        await expect(exchange).rejects.toBe(reason);
        expect(seenSignals[0]!.aborted).to.equal(true);
        expect(seenSignals[0]!.reason).to.equal(reason);
        released.resolve({ success: true });
    });

    it("a challenge that stops its own work on the signal, and throws, is not reported as a broken challenge", async () => {
        const entered = deferred();
        const community = fakeCommunity([{ name: "cancellable" }], {
            // what a fetch(url, { signal: abortSignal }) inside a challenge does
            cancellable: ({ abortSignal }) =>
                new Promise<ChallengeResultInput>((_resolve, reject) => {
                    abortSignal!.addEventListener("abort", () => reject(new Error("the fetch was aborted")), { once: true });
                    entered.resolve();
                })
        });
        const controller = new AbortController();
        const exchange = getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: neverAnswered,
            abortSignal: controller.signal
        });
        await entered.promise;
        const reason = endReason();
        controller.abort(reason);
        // not ERR_INVALID_RESULT_FROM_GET_CHALLENGE_FUNCTION, which is how a challenge that throws is reported
        await expect(exchange).rejects.toBe(reason);
    });

    it("stops waiting for the author's answer", async () => {
        const challenged = deferred();
        let verifyCalls = 0;
        const community = fakeCommunity([{ name: "interactive" }], {
            interactive: async (): Promise<ChallengeInput> => ({
                challenge: "say anything",
                type: "text/plain",
                verify: async () => {
                    verifyCalls++;
                    return { success: true };
                }
            })
        });
        const controller = new AbortController();
        const exchange = getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: () => {
                challenged.resolve();
                return new Promise(() => {}); // the author is still typing
            },
            abortSignal: controller.signal
        });
        await challenged.promise;
        const reason = endReason();
        controller.abort(reason);
        await expect(exchange).rejects.toBe(reason);
        expect(verifyCalls).to.equal(0);
    });

    it("an answer that arrives in the turn the exchange is ended in is not verified", async () => {
        const answer = deferred<Record<string, string>>();
        let verifyCalls = 0;
        const community = fakeCommunity([{ name: "interactive" }], {
            interactive: async (): Promise<ChallengeInput> => ({
                challenge: "say anything",
                type: "text/plain",
                verify: async () => {
                    verifyCalls++;
                    return { success: true };
                }
            })
        });
        const controller = new AbortController();
        const challenged = deferred();
        const exchange = getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: () => {
                challenged.resolve();
                return answer.promise;
            },
            abortSignal: controller.signal
        });
        await challenged.promise;
        const reason = endReason();
        answer.resolve({ "0": "anything" });
        controller.abort(reason);
        await expect(exchange).rejects.toBe(reason);
        await flush();
        expect(verifyCalls).to.equal(0);
    });

    it("while a deferred challenge runs after the answer: rejects at once and its result is dropped", async () => {
        // The second challenge waits for the first: it is excluded if the author passes the first. The author fails
        // it, so the second one is called once the answer is in.
        const deferredEntered = deferred();
        const deferredReleased = deferred<ChallengeResultInput>();
        const community = fakeCommunity([{ name: "interactive" }, { name: "deferred", exclude: [{ challenges: [0] }] }], {
            interactive: async (): Promise<ChallengeInput> => ({
                challenge: "say the word",
                type: "text/plain",
                verify: async () => ({ success: false, error: "wrong" })
            }),
            deferred: async () => {
                deferredEntered.resolve();
                return deferredReleased.promise;
            }
        });
        const controller = new AbortController();
        const exchange = getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: async () => ({ "0": "not the word" }),
            abortSignal: controller.signal
        });
        await deferredEntered.promise;
        const reason = endReason();
        controller.abort(reason);
        await expect(exchange).rejects.toBe(reason);
        deferredReleased.resolve({ success: true });
    });

    it("an exchange whose signal was aborted before it began calls no challenge", async () => {
        let calls = 0;
        const community = fakeCommunity([{ name: "counted" }], {
            counted: async () => {
                calls++;
                return { success: true };
            }
        });
        const controller = new AbortController();
        const reason = endReason();
        controller.abort(reason);
        await expect(
            getChallengeVerification({
                challengeRequestMessage: request,
                community,
                getChallengeAnswers: neverAnswered,
                abortSignal: controller.signal
            })
        ).rejects.toBe(reason);
        expect(calls).to.equal(0);
    });

    it("an exchange that is decided leaves no listener on its signal", async () => {
        const community = fakeCommunity([{ name: "first" }, { name: "second" }], {
            first: async () => ({ success: true }),
            second: async () => ({ success: true })
        });
        const controller = new AbortController();
        let listeners = 0;
        const addEventListener = controller.signal.addEventListener.bind(controller.signal);
        const removeEventListener = controller.signal.removeEventListener.bind(controller.signal);
        controller.signal.addEventListener = ((...args: Parameters<typeof addEventListener>) => {
            listeners++;
            return addEventListener(...args);
        }) as typeof addEventListener;
        controller.signal.removeEventListener = ((...args: Parameters<typeof removeEventListener>) => {
            listeners--;
            return removeEventListener(...args);
        }) as typeof removeEventListener;

        const verification = await getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: neverAnswered,
            abortSignal: controller.signal
        });
        expect(verification.challengeSuccess).to.equal(true);
        await flush();
        expect(listeners).to.equal(0);
    });

    it("an edit that replaces settings.challenges while the author answers does not change which deferred challenge runs", async () => {
        // Case B of issue #656, without a signal (a standalone caller, whose exchange nothing ends). The second challenge
        // is deferred until the first is answered. The list used to be read again after the answer, so with an entry put
        // in front of the others, index 1 named the first challenge and that one ran in place of the deferred one.
        const ran: string[] = [];
        const community = fakeCommunity([{ name: "first" }, { name: "probe", exclude: [{ challenges: [0] }] }], {
            first: async (): Promise<ChallengeInput> => {
                ran.push("first");
                return { challenge: "say the word", type: "text/plain", verify: async () => ({ success: false, error: "wrong" }) };
            },
            probe: async () => {
                ran.push("probe");
                return { success: true };
            },
            inserted: async () => {
                ran.push("inserted");
                return { success: true };
            }
        });
        await getChallengeVerification({
            challengeRequestMessage: request,
            community,
            getChallengeAnswers: async () => {
                // what an owner's edit does while the author is answering
                community.settings = { ...community.settings, challenges: [{ name: "inserted" }, ...community.settings!.challenges!] };
                return { "0": "not the word" };
            }
        });
        expect(ran).to.deep.equal(["first", "probe"]);
    });

    it("an edit that replaces settings.challenges while a challenge runs does not change which entry the next one gets", async () => {
        // Without a signal nothing ends the exchange (a standalone caller), and it still runs on the list it started with
        const entered = deferred();
        const released = deferred<ChallengeResultInput>();
        const entriesSeen: unknown[] = [];
        const recordsItsEntry: ChallengeFileFactoryInput = ({ challengeSettings }) => ({
            type: "text/plain",
            getChallenge: async () => {
                entriesSeen.push(challengeSettings.options?.id);
                return { success: true };
            }
        });
        const community = fakeCommunity([{ name: "slow" }, { name: "probe", options: { id: "PROBE" } }], {
            slow: async () => {
                entered.resolve();
                return released.promise;
            }
        });
        const fakePkc = community._pkc as unknown as { settings: { challenges: Registry<ChallengeFileFactoryInput> } };
        fakePkc.settings.challenges = registerEntries({
            registry: fakePkc.settings.challenges,
            entries: { probe: recordsItsEntry, inserted: recordsItsEntry }
        }).registry;

        const exchange = getChallengeVerification({ challengeRequestMessage: request, community, getChallengeAnswers: neverAnswered });
        await entered.promise;
        // what an owner's edit does: it replaces settings, and here it puts an entry in front of the others
        community.settings = {
            ...community.settings,
            challenges: [{ name: "inserted", options: { id: "INSERTED" } }, ...community.settings!.challenges!]
        };
        released.resolve({ success: true });
        const verification = await exchange;
        expect(verification.challengeSuccess).to.equal(true);
        expect(entriesSeen).to.deep.equal(["PROBE"]);
    });
});
