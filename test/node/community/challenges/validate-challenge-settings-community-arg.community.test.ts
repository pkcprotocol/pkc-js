import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { mockPKC, resolveWhenConditionIsTrue } from "../../../../dist/node/test/test-util.js";
import { updateDbInternalState } from "../../../../dist/node/runtime/node/community/local-community/db-state.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import { getChallengeVerification } from "../../../../dist/node/runtime/node/community/challenges/index.js";
import type {
    ChallengeFileFactoryInput,
    ChallengeFileInput,
    ChallengeValidationCommunity,
    CommunityChallengeSetting,
    ValidateChallengeSettingsArgsInput
} from "../../../../dist/node/community/types.js";
import type { DecryptedChallengeRequestMessageTypeWithCommunityAuthor } from "../../../../dist/node/pubsub-messages/types.js";
import type { PKCError } from "../../../../dist/node/pkc-error.js";

// validateChallengeSettings receives the community, in the state the creation or edit would produce, and runs on every
// edit whatever the edit changes (issue #649). The case that needs it is a challenge that cannot work on some kind of
// community: @bitsocial/tipping-challenge on a board with features.pseudonymityMode (bitsocialnet/tipping-challenge#27).
//
// Skipped under RPC: the challenge used here is registered on this process's pkc.settings.challenges, which the RPC
// test server's pkc does not have, and the start and persisted-config cases write the community's internal DB state
// directly. The RPC refusal is covered in test/node/pkc/pkc-settings-challenges-rpc.test.ts.

const NO_PSEUDONYMITY = "test-no-pseudonymity";
const MUTATES_SNAPSHOT = "test-mutates-snapshot";
const TO_UNINSTALL = "test-to-uninstall";
const RECORDS_ARGS = "test-records-args";

// What each hook was called with, for the case that checks the hooks' arguments (issue #650): which keys, the entry
// at community.settings.challenges[challengeIndex], and the entry the factory received.
type SeenArgs = { where: string; keys: string[]; challengeIndex: number; entryByIndex: unknown; factoryEntry: unknown };
const seenArgsByMarker = new Map<string, SeenArgs[]>();
const recordsArgsChallenge: ChallengeFileFactoryInput = ({ challengeSettings: factoryEntry }) => {
    const remember = (where: string, args: object, challengeIndex: number, settings: { challenges?: readonly unknown[] } | undefined) => {
        const marker = factoryEntry.options?.marker ?? "";
        const seen = {
            where,
            keys: Object.keys(args).sort(),
            challengeIndex,
            entryByIndex: settings?.challenges?.[challengeIndex],
            factoryEntry
        };
        seenArgsByMarker.set(marker, [...(seenArgsByMarker.get(marker) ?? []), seen]);
    };
    return {
        type: "text/plain",
        getChallenge: async (args) => {
            remember("getChallenge", args, args.challengeIndex, args.community.settings);
            return { success: true };
        },
        validateChallengeSettings: (args) => remember("validateChallengeSettings", args, args.challengeIndex, args.community.settings)
    };
};

// Every snapshot a hook received, keyed by the community's address. Shared by the concurrent cases below, each of
// which uses its own community.
const seenByAddress = new Map<string, ChallengeValidationCommunity[]>();
const record = (community: ChallengeValidationCommunity) => {
    seenByAddress.set(community.address, [...(seenByAddress.get(community.address) ?? []), community]);
};
const lastSeen = (address: string) => seenByAddress.get(address)?.at(-1);

const noPseudonymityChallenge = (): ChallengeFileInput => ({
    type: "text/plain",
    description: "Refuses a community that aliases its authors.",
    getChallenge: async () => ({ success: true }),
    validateChallengeSettings: ({ community }: ValidateChallengeSettingsArgsInput) => {
        record(community);
        if (community.features?.pseudonymityMode)
            throw Error(`${NO_PSEUDONYMITY} cannot work with features.pseudonymityMode (${community.features.pseudonymityMode})`);
    }
});

// A hook that tries to write to what it was given. The snapshot is a frozen copy, so the write throws (ESM is strict)
// and nothing reaches the instance.
const mutatesSnapshotChallenge = (): ChallengeFileInput => ({
    type: "text/plain",
    description: "Writes to the community it is given.",
    getChallenge: async () => ({ success: true }),
    validateChallengeSettings: ({ community }: ValidateChallengeSettingsArgsInput) => {
        record(community);
        // a write the readonly type forbids, made the way untyped package code would make it
        (community as { title?: string }).title = "hijacked";
    }
});

const editError = async (fn: () => Promise<unknown>): Promise<PKCError> => {
    let thrown: unknown;
    try {
        await fn();
    } catch (e) {
        thrown = e;
    }
    expect(thrown, "should have thrown").to.exist;
    return thrown as PKCError;
};

const expectRefusedBy = (error: PKCError, challengeName: string, messagePart: string) => {
    expect(error.code).to.equal("ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED_FOR_CHALLENGES");
    const failures = error.details.failures as { challengeName: string; error: { code: string; details: { validationError: string } } }[];
    expect(failures).to.have.length(1);
    expect(failures[0].challengeName).to.equal(challengeName);
    expect(failures[0].error.code).to.equal("ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED");
    expect(failures[0].error.details.validationError).to.include(messagePart);
};

describeSkipIfRpc(`validateChallengeSettings receives the community and runs on every edit (issue #649)`, () => {
    let pkc: PKCType;

    beforeAll(async () => {
        pkc = await mockPKC();
        pkc.registerChallenges({
            challenges: {
                [NO_PSEUDONYMITY]: noPseudonymityChallenge,
                [MUTATES_SNAPSHOT]: mutatesSnapshotChallenge,
                [TO_UNINSTALL]: noPseudonymityChallenge,
                [RECORDS_ARGS]: recordsArgsChallenge
            }
        });
    });

    afterAll(async () => {
        await pkc.destroy();
    });

    const createWithChallenge = async () =>
        (await pkc.createCommunity({ settings: { challenges: [{ name: NO_PSEUDONYMITY }] } })) as LocalCommunity;

    // Writes a config that fails the challenge the way a package that tightened its validation in a new version would
    // find it, bypassing the edit-path check.
    const plantFailingConfig = async (community: LocalCommunity) => {
        community.features = { ...community.features, pseudonymityMode: "per-post" };
        community.settings = { ...community.settings, challenges: [{ name: NO_PSEUDONYMITY }] };
        community._usingDefaultChallenge = false; // otherwise start() regenerates the default challenge over the planted one
        await updateDbInternalState(community, {
            features: community.features,
            settings: community.settings,
            _usingDefaultChallenge: false
        });
    };

    describe.concurrent(`edit()`, () => {
        it(`the hook sees the state the edit produces, not the state before it`, async () => {
            const community = await createWithChallenge();
            await community.edit({ title: "after the edit" });
            expect(lastSeen(community.address)?.title).to.equal("after the edit");
            expect(community.title).to.equal("after the edit");
            await community.delete();
        });

        // pageSorts is derived from settings.pages, so the hook must see the sorts the edit installs, not the current ones
        it(`the hook sees the pageSorts an edit of settings.pages installs`, async () => {
            const community = await createWithChallenge();
            await community.edit({ settings: { ...community.settings, pages: { posts: [{ name: "new", preloaded: true }] } } });
            const seenPostSorts = lastSeen(community.address)?.pageSorts?.posts;
            expect(seenPostSorts && Object.keys(seenPostSorts)).to.deep.equal(["new"]);
            await community.delete();
        });

        it(`refuses a features-only edit that the challenge cannot work with, and persists nothing`, async () => {
            const community = await createWithChallenge();
            const error = await editError(() => community.edit({ features: { pseudonymityMode: "per-post" } }));
            expectRefusedBy(error, NO_PSEUDONYMITY, "pseudonymityMode");

            expect(community.features?.pseudonymityMode).to.be.undefined;
            const reloaded = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
            expect(reloaded.features?.pseudonymityMode).to.be.undefined;
            await community.delete();
        });

        it(`refuses adding the challenge to a community it cannot work with`, async () => {
            const community = (await pkc.createCommunity({ features: { pseudonymityMode: "per-author" } })) as LocalCommunity;
            const challengesBefore = community.settings?.challenges;
            const error = await editError(() =>
                community.edit({ settings: { ...community.settings, challenges: [{ name: NO_PSEUDONYMITY }] } })
            );
            expectRefusedBy(error, NO_PSEUDONYMITY, "per-author");
            expect(community.settings?.challenges).to.deep.equal(challengesBefore);
            await community.delete();
        });

        // The cost chosen on purpose in #649: a persisted config that no longer passes refuses every edit, even one of
        // something the challenge does not read, until the owner fixes that challenge.
        it(`refuses a title-only edit while the persisted config fails`, async () => {
            const community = (await pkc.createCommunity({})) as LocalCommunity;
            await plantFailingConfig(community);
            const titleBefore = community.title;
            const error = await editError(() => community.edit({ title: "unrelated" }));
            expectRefusedBy(error, NO_PSEUDONYMITY, "pseudonymityMode");
            expect(community.title).to.equal(titleBefore);
            await community.delete();
        });

        // A package uninstalled while settings.challenges still names it (issue #428) can no longer be loaded, so its
        // hook cannot run and every edit is refused. An edit of settings.challenges is validated against the new list,
        // so removing the entry still gets through. Only this case uses TO_UNINSTALL, so the concurrent cases are
        // unaffected by its removal from the registry.
        it(`refuses a title-only edit while a challenge's package is uninstalled, and accepts the edit that removes it`, async () => {
            const community = (await pkc.createCommunity({ settings: { challenges: [{ name: TO_UNINSTALL }] } })) as LocalCommunity;
            pkc.unregisterChallenges({ names: [TO_UNINSTALL] });

            const titleBefore = community.title;
            const error = await editError(() => community.edit({ title: "unrelated" }));
            expect(error.code).to.equal("ERR_CHALLENGE_NOT_REGISTERED");
            expect(error.details.challengeName).to.equal(TO_UNINSTALL);
            expect(community.title).to.equal(titleBefore);

            const challenges: CommunityChallengeSetting[] = [{ name: "question", options: { question: "q?", answer: "a" } }];
            await community.edit({ title: "fixed", settings: { ...community.settings, challenges } });
            expect(community.title).to.equal("fixed");
            expect(community.settings?.challenges).to.deep.equal(challenges);
            await community.delete();
        });

        // A refused edit is atomic: validation runs before anything reaches the instance or the DB, so nothing has to be
        // rolled back, and the parts of the edit the challenge does not object to (the title here) are refused with it.
        // Stopped and started communities take different persistence paths after validation, so both are checked.
        for (const startFirst of [false, true])
            it(`a refused edit leaves the instance and the DB as they were (${startFirst ? "started" : "stopped"} community)`, async () => {
                const community = await createWithChallenge();
                await community.edit({ title: "before" });
                if (startFirst) await community.start();

                const error = await editError(() => community.edit({ title: "after", features: { pseudonymityMode: "per-post" } }));
                expectRefusedBy(error, NO_PSEUDONYMITY, "pseudonymityMode");

                expect(community.title).to.equal("before");
                expect(community.features?.pseudonymityMode).to.be.undefined;
                expect(community.settings?.challenges).to.deep.equal([{ name: NO_PSEUDONYMITY }]);

                if (startFirst) await community.stop();
                const reloaded = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
                expect(reloaded.title).to.equal("before");
                expect(reloaded.features?.pseudonymityMode).to.be.undefined;
                expect(reloaded.settings?.challenges).to.deep.equal([{ name: NO_PSEUDONYMITY }]);
                await community.delete();
            });

        it(`passes a frozen copy without the private key, which a hook cannot write through`, async () => {
            const community = (await pkc.createCommunity({ settings: { challenges: [{ name: NO_PSEUDONYMITY }] } })) as LocalCommunity;
            await community.edit({ title: "snapshot check" });
            const seen = lastSeen(community.address);
            expect(seen, "the hook received no community").to.be.an("object");
            expect(seen!.signer?.publicKey).to.equal(community.signer.publicKey);
            expect(seen!.signer).to.not.have.property("privateKey");
            expect(Object.isFrozen(seen)).to.be.true;
            expect(Object.isFrozen(seen!.settings?.challenges)).to.be.true;

            const error = await editError(() =>
                community.edit({ settings: { ...community.settings, challenges: [{ name: MUTATES_SNAPSHOT }] } })
            );
            expect(error.code).to.equal("ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED_FOR_CHALLENGES");
            expect(community.title).to.equal("snapshot check");
            expect(community.settings?.challenges).to.deep.equal([{ name: NO_PSEUDONYMITY }]);
            await community.delete();
        });
    });

    // Issue #650: neither hook takes challengeSettings. Both get challengeIndex, and the entry at that index in the
    // community they are given is the one the factory received.
    it(`getChallenge and validateChallengeSettings receive challengeIndex and no challengeSettings`, async () => {
        const marker = "args-check";
        const ownEntry: CommunityChallengeSetting = { name: RECORDS_ARGS, options: { marker } };
        const challenges: CommunityChallengeSetting[] = [{ name: "question", options: { question: "q?", answer: "a" } }, ownEntry];
        const community = (await pkc.createCommunity({})) as LocalCommunity;
        await community.edit({ settings: { ...community.settings, challenges } });

        const challengeRequestMessage = {
            comment: { author: { address: community.signer.address }, signature: { publicKey: community.signer.publicKey } },
            challengeAnswers: { "0": "a" }
        } as unknown as DecryptedChallengeRequestMessageTypeWithCommunityAuthor;
        const verification = await getChallengeVerification({
            challengeRequestMessage,
            community,
            getChallengeAnswers: async () => ({})
        });
        expect(verification.challengeSuccess).to.equal(true);

        const seen = seenArgsByMarker.get(marker) ?? [];
        for (const where of ["validateChallengeSettings", "getChallenge"]) {
            const calls = seen.filter((entry) => entry.where === where);
            expect(calls.length, `${where} was never called`).to.be.greaterThan(0);
            for (const call of calls) {
                expect(call.keys, where).to.not.include("challengeSettings");
                expect(call.keys, where).to.include.members(["challengeIndex", "community", "log"]);
                expect(call.challengeIndex, where).to.equal(1);
                expect(call.entryByIndex, where).to.deep.equal(ownEntry);
                expect(call.factoryEntry, where).to.deep.equal(ownEntry);
            }
        }
        await community.delete();
    });

    it(`createCommunity() shows the hook the pageSorts its settings.pages produce`, async () => {
        const community = (await pkc.createCommunity({
            settings: { challenges: [{ name: NO_PSEUDONYMITY }], pages: { posts: [{ name: "new", preloaded: true }] } }
        })) as LocalCommunity;
        const seenPostSorts = seenByAddress.get(community.address)?.[0]?.pageSorts?.posts;
        expect(seenPostSorts && Object.keys(seenPostSorts)).to.deep.equal(["new"]);
        await community.delete();
    });

    it(`createCommunity() refuses a community the challenge cannot work with and leaves no DB`, async () => {
        const signer = await pkc.createSigner();
        const error = await editError(() =>
            pkc.createCommunity({
                signer,
                features: { pseudonymityMode: "per-reply" },
                settings: { challenges: [{ name: NO_PSEUDONYMITY }] }
            })
        );
        expectRefusedBy(error, NO_PSEUDONYMITY, "per-reply");
        const leftOnDisk = fs.readdirSync(path.join(pkc.dataPath!, "communities")).filter((f) => f.startsWith(signer.address));
        expect(leftOnDisk).to.deep.equal([]);
    });

    it(`start() reports a persisted config the challenge refuses as an error event, with the community passed`, async () => {
        const community = (await pkc.createCommunity({})) as LocalCommunity;
        await plantFailingConfig(community);

        const errors: PKCError[] = [];
        community.on("error", (e) => errors.push(e as PKCError));
        await community.start();
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => errors.some((e) => e.code === "ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED")
        });

        expect(community.state).to.equal("started");
        const validationError = errors.find((e) => e.code === "ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED")!;
        expect(validationError.details.challengeName).to.equal(NO_PSEUDONYMITY);
        expect(validationError.details.validationError).to.include("pseudonymityMode");
        expect(lastSeen(community.address)?.features?.pseudonymityMode).to.equal("per-post");
        await community.delete();
    });
});
