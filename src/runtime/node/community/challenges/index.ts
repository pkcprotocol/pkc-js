import {
    shouldExcludeChallengeCommentCids,
    shouldExcludePublication,
    shouldExcludeChallengeSuccess,
    addToRateLimiter
} from "./exclude/index.js";
import { challengeExchangeLog } from "../local-community/exchange-log.js";
import { NO_OP_AUTHOR_IDENTITY_MATCHER, authorIdentityMatcherForRequest } from "../local-community/author-identity.js";
import type { AuthorIdentityMatcher, NameIdentityFailure } from "../local-community/author-identity.js";

// all challenges included with pkc-js: the built-ins of every instance's pkc.settings.challenges
import textMath from "./pkc-js-challenges/text-math.js";
import fail from "./pkc-js-challenges/fail.js";
import blacklist from "./pkc-js-challenges/blacklist.js";
import whitelist from "./pkc-js-challenges/whitelist.js";
import question from "./pkc-js-challenges/question.js";
import publicationMatch from "./pkc-js-challenges/publication-match.js";
import type {
    ChallengeVerificationMessageType,
    DecryptedChallengeAnswer,
    DecryptedChallengeRequestMessageTypeWithCommunityAuthor
} from "../../../../pubsub-messages/types.js";
import type {
    Challenge,
    ChallengeFile,
    ChallengeFileFactory,
    ChallengeFileFactoryInput,
    ChallengeResult,
    CommunityChallenge,
    CommunityChallengeSetting
} from "../../../../community/types.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { LocalCommunity } from "../local-community.js";
import { isEmpty, omit } from "remeda";
import { ChallengeFileFactorySchema, ChallengeFileSchema, CommunityChallengeSettingSchema } from "../../../../community/schema.js";
import { PKCError } from "../../../../pkc-error.js";
import { pathToFileURL } from "node:url";
import { validateChallengeResultExtras } from "./validate-challenge-result.js";
import { hasOwnName, type Registry } from "../../../../pkc/registry.js";

type PendingChallenge = Challenge & { index: number };

type DeferredChallenge = { index: number; communityChallenge: CommunityChallenge };

// challenge index (as a decimal string) => the challenge that still needs an answer. The answers come back keyed the same way.
export type GetChallengeAnswers = (
    challenges: Record<string, Omit<Challenge, "verify">>
) => Promise<DecryptedChallengeAnswer["challengeAnswers"]>;

export type ChallengeResultAggregate = {
    aggregatedComment?: Record<string, unknown>;
    aggregatedCommentUpdate?: Record<string, unknown>;
    aggregatedReason?: string;
};

// Mutates `agg` in place — merges challenge-supplied `comment`/`commentUpdate` extras from one
// successful result, or the `reason` from a failure. Throws via the guard if the result tries to
// override a protocol-owned field. Called for both immediate (Phase 5) and post-verify results.
const accumulateChallengeResultExtras = ({
    challengeResult,
    challengeIndex,
    agg
}: {
    challengeResult: ChallengeResult;
    challengeIndex: number;
    agg: ChallengeResultAggregate;
}): void => {
    validateChallengeResultExtras({ challengeResult, challengeIndex });
    if (!("success" in challengeResult) || challengeResult.success !== true) {
        if (challengeResult.reason) agg.aggregatedReason = challengeResult.reason;
        return;
    }
    if (challengeResult.comment) {
        agg.aggregatedComment = { ...(agg.aggregatedComment ?? {}), ...challengeResult.comment };
    }
    if (challengeResult.commentUpdate) {
        agg.aggregatedCommentUpdate = { ...(agg.aggregatedCommentUpdate ?? {}), ...challengeResult.commentUpdate };
    }
};

type ChallengeVerificationSuccess = { challengeSuccess: true; pendingApprovalSuccess: boolean } & Omit<
    ChallengeResultAggregate,
    "aggregatedReason"
>;
type ChallengeVerificationPending = {
    pendingChallenges: PendingChallenge[];
    pendingApprovalSuccess: boolean;
    deferredChallenges?: DeferredChallenge[];
    partialResults?: (Challenge | ChallengeResult | undefined)[];
    communityChallenges?: CommunityChallenge[];
    // The settings.challenges list this exchange started with, which every index above points into. Carried to the
    // answer round-trip so a deferred challenge is loaded from this list and not from the community's current one.
    challengeSettings?: CommunityChallengeSetting[];
    // Per challenge index: an exclude on that challenge would have excused this author but for a domain
    // identity the node could not verify. Travels back out with the pending challenges so it survives the
    // challenge answer round-trip: the author may yet solve the challenge, and only if they end up rejected
    // by challenges that were all excusable does this become the reason they see. Issue #353.
    identityNameFailureByIndex?: (NameIdentityFailure | undefined)[];
};
type ChallengeVerificationFailure = {
    challengeSuccess: false;
    challengeErrors: NonNullable<ChallengeVerificationMessageType["challengeErrors"]>;
    identityNameFailureByIndex?: (NameIdentityFailure | undefined)[];
} & Pick<ChallengeResultAggregate, "aggregatedReason">;

// Use structural typing for the pkc param to avoid circular import issues
export type PKCWithSettingsChallenges = {
    settings?: { challenges?: Registry<ChallengeFileFactoryInput> };
};

const resolveChallengeFactoryByName = ({
    name,
    pkc
}: {
    name: string;
    pkc?: PKCWithSettingsChallenges;
}): { factory: ChallengeFileFactoryInput | undefined } => {
    // The registry of the instance holds the built-ins too, with what was registered in their place (issue #775).
    // Without an instance (a unit test, a caller with no PKC) the built-ins are all there is.
    const registry = pkc?.settings?.challenges;
    if (registry) return { factory: hasOwnName(registry, name) ? registry[name].factory : undefined };
    return { factory: hasOwnName(pkcJsChallenges, name) ? pkcJsChallenges[name] : undefined };
};

// Every name a settings.challenges entry can use on this node: the built-ins and the registered ones
const listAvailableChallengeNames = ({ pkc }: { pkc?: PKCWithSettingsChallenges }): string[] =>
    Object.keys(pkc?.settings?.challenges ?? pkcJsChallenges).sort();

// A name whose package was never installed, or was uninstalled while settings.challenges still names it (issue #428)
const resolveRegisteredChallengeFactory = ({
    name,
    challengeIndex,
    pkc
}: {
    name: string;
    challengeIndex?: number;
    pkc?: PKCWithSettingsChallenges;
}): ChallengeFileFactoryInput => {
    const { factory } = resolveChallengeFactoryByName({ name, pkc });
    if (!factory)
        throw new PKCError("ERR_CHALLENGE_NOT_REGISTERED", {
            challengeName: name,
            challengeIndex,
            availableChallengeNames: listAvailableChallengeNames({ pkc })
        });
    return factory;
};

// What pkc-js ships. Never changed: an instance registers its own challenges in its registry (pkc.registerChallenges)
const pkcJsChallenges: Readonly<Record<string, ChallengeFileFactoryInput>> = Object.freeze({
    "text-math": textMath,
    fail: fail,
    blacklist: blacklist,
    whitelist: whitelist,
    question: question,
    "publication-match": publicationMatch
});

const validateChallengeFileFactory = ({
    challengeFileFactory,
    challengeIndex,
    community
}: {
    challengeFileFactory: ChallengeFileFactory;
    challengeIndex: number;
    community: LocalCommunity;
}): { ok: true } => {
    const communityChallengeSettings = community?.settings?.challenges?.[challengeIndex];
    if (typeof challengeFileFactory !== "function") {
        throw Error(
            `invalid challenge file factory export from community challenge '${communityChallengeSettings?.name || communityChallengeSettings?.path}' (challenge #${challengeIndex + 1})`
        );
    }
    return { ok: true };
};

const validateChallengeFile = ({
    challengeFile,
    challengeIndex,
    community
}: {
    challengeFile: ChallengeFile;
    challengeIndex: number;
    community: LocalCommunity;
}): { ok: true } => {
    const communityChallengeSettings = community.settings?.challenges?.[challengeIndex];
    if (typeof challengeFile?.getChallenge !== "function") {
        throw Error(
            `invalid challenge file from community challenge '${communityChallengeSettings?.name || communityChallengeSettings?.path}' (challenge #${challengeIndex + 1})`
        );
    }
    return { ok: true };
};

const validateChallengeResult = ({
    challengeResult,
    challengeIndex,
    community
}: {
    challengeResult: ChallengeResult;
    challengeIndex: number;
    community: LocalCommunity;
}): { ok: true } => {
    const communityChallengeSettings = community.settings?.challenges?.[challengeIndex];
    const error = `invalid challenge result from community challenge '${communityChallengeSettings?.name || communityChallengeSettings?.path}' (challenge #${challengeIndex + 1})`;
    if (typeof challengeResult?.success !== "boolean") {
        throw Error(error);
    }
    return { ok: true };
};

const validateChallengeOrChallengeResult = ({
    challengeOrChallengeResult,
    challengeIndex,
    community
}: {
    challengeOrChallengeResult: Challenge | ChallengeResult;
    challengeIndex: number;
    community: LocalCommunity;
}): { ok: true } => {
    if ("success" in challengeOrChallengeResult) {
        validateChallengeResult({ challengeResult: challengeOrChallengeResult, challengeIndex, community });
    } else if (
        typeof challengeOrChallengeResult?.["challenge"] !== "string" ||
        typeof challengeOrChallengeResult?.["type"] !== "string" ||
        typeof challengeOrChallengeResult?.["verify"] !== "function"
    ) {
        throw Error("The challenge does not contain the correct {challenge, type, verify}");
    }
    return { ok: true };
};

// The logger handed to a challenge package's factory and validate hook (issues #493, #625): the caller's child under
// the challenge's own namespace, tagged with the entry's index in settings.challenges so two entries of one challenge
// can be told apart. A caller with no index (a registry listing) gets the namespace only.
export const challengeFileLog = ({
    log,
    communityChallengeSettings,
    challengeIndex
}: {
    log: Logger;
    communityChallengeSettings: Pick<CommunityChallengeSetting, "name">;
    challengeIndex?: number;
}): Logger =>
    log.child({
        namespace: `challenge:${communityChallengeSettings.name || "path"}`,
        ...(challengeIndex === undefined ? {} : { tags: { challengeIndex: String(challengeIndex) } })
    });

// load and validate a challenge factory + ChallengeFile for one challenge index
const loadChallengeFile = async ({
    communityChallengeSettings,
    challengeIndex,
    community
}: {
    communityChallengeSettings: CommunityChallengeSetting;
    challengeIndex: number;
    community: LocalCommunity;
}): Promise<{ challengeFile: ChallengeFile }> => {
    if (!communityChallengeSettings.path && !communityChallengeSettings.name)
        throw Error("You have to provide either path or a stored pkc-js challenge");
    const registeredFactory = communityChallengeSettings.path
        ? undefined
        : resolveRegisteredChallengeFactory({ name: communityChallengeSettings.name!, challengeIndex, pkc: community._pkc });
    let ChallengeFileFactory: ChallengeFileFactory;
    try {
        ChallengeFileFactory = ChallengeFileFactorySchema.parse(
            communityChallengeSettings.path
                ? (await import(pathToFileURL(communityChallengeSettings.path).href)).default
                : registeredFactory
        );
        validateChallengeFileFactory({ challengeFileFactory: ChallengeFileFactory, challengeIndex, community });
    } catch (e) {
        throw new PKCError("ERR_FAILED_TO_IMPORT_CHALLENGE_FILE_FACTORY", {
            path: communityChallengeSettings.path,
            communityChallengeSettings,
            error: e,
            challengeIndex
        });
    }
    const challengeFile = ChallengeFileFactory({
        challengeSettings: communityChallengeSettings,
        log: challengeFileLog({ log: community._log, communityChallengeSettings, challengeIndex })
    });
    validateChallengeFile({ challengeFile, challengeIndex, community });
    return { challengeFile };
};

// A community ends a challenge exchange that is still being decided when it is edited or stopped (issue #656): it
// aborts the exchange's signal, whose reason is the error the author is told. Every step of the exchange below goes
// through these two, so nothing of an ended exchange runs on: no later challenge is called, and what a challenge
// that was already running returns is dropped.
const throwIfExchangeWasEnded = (abortSignal: AbortSignal | undefined): void => {
    if (abortSignal?.aborted) throw abortSignal.reason;
};

// Settles as `promise` does, unless the signal aborts first: then it rejects with the signal's reason at once. The
// promise itself goes on, since a challenge that does not look at the signal cannot be stopped, and what it settles
// with is dropped. The listener is removed either way, so a call that settled leaves nothing on the signal.
const untilExchangeIsEnded = <T>(promise: Promise<T>, abortSignal: AbortSignal | undefined): Promise<T> => {
    if (!abortSignal) return promise;
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortSignal.reason);
        if (abortSignal.aborted) onAbort();
        else abortSignal.addEventListener("abort", onAbort, { once: true });
        promise.then(resolve, reject).finally(() => abortSignal.removeEventListener("abort", onAbort));
    });
};

// invoke getChallenge() with shared error handling and result validation
const callGetChallenge = async ({
    challengeFile,
    communityChallengeSettings,
    challengeRequestMessage,
    challengeIndex,
    community,
    authorIdentityMatcher,
    abortSignal
}: {
    challengeFile: ChallengeFile;
    communityChallengeSettings: CommunityChallengeSetting;
    challengeRequestMessage: DecryptedChallengeRequestMessageTypeWithCommunityAuthor;
    challengeIndex: number;
    community: LocalCommunity;
    authorIdentityMatcher: AuthorIdentityMatcher;
    abortSignal: AbortSignal | undefined;
}): Promise<{ challengeOrChallengeResult: Challenge | ChallengeResult }> => {
    throwIfExchangeWasEnded(abortSignal); // before the challenge is called: an ended exchange calls no further one
    let challengeOrChallengeResult: Challenge | ChallengeResult;
    const challengeName = communityChallengeSettings.name || communityChallengeSettings.path;
    const startedAtMs = Date.now();
    // Warn while the call is still running, so a challenge that never returns is reported too.
    const slowWarningTimer = setTimeout(() => {
        community._log.error(
            `callGetChallenge: getChallenge() of challenge ${challengeIndex + 1} (${challengeName}) in community ${community.address} is still running after ${community._slowGetChallengeWarningMs / 1000}s.`,
            "A publisher that receives no challenge or verification gives up after about two minutes and the publication looks failed to its author.",
            "Slow work belongs behind pendingApproval. challengeRequestId:",
            challengeRequestMessage.challengeRequestId.toString()
        );
    }, community._slowGetChallengeWarningMs);
    slowWarningTimer.unref?.();
    try {
        // async, so a challenge that throws before its first await is handled as one that rejects
        const getChallengeCall = (async () =>
            challengeFile.getChallenge({
                challengeRequestMessage,
                challengeIndex,
                challengeAnswer: challengeRequestMessage.challengeAnswers?.[String(challengeIndex)],
                community,
                authorIdentityMatcher,
                // the exchange's child (publicKey + signature tags) under the challenge's own namespace (issue #493),
                // tagged with this challenge's index (issue #625)
                log: challengeExchangeLog(community, challengeRequestMessage.challengeRequestId).child({
                    namespace: communityChallengeSettings.name || "path",
                    tags: { challengeIndex: String(challengeIndex) }
                }),
                abortSignal
            }))();
        challengeOrChallengeResult = await untilExchangeIsEnded(getChallengeCall, abortSignal);
        throwIfExchangeWasEnded(abortSignal); // ended in the same turn the challenge returned in
        const elapsedMs = Date.now() - startedAtMs;
        if (elapsedMs >= community._slowGetChallengeWarningMs)
            community._log.error(
                `callGetChallenge: getChallenge() of challenge ${challengeIndex + 1} (${challengeName}) in community ${community.address} took ${Math.round(elapsedMs / 1000)}s`
            );
        validateChallengeOrChallengeResult({ challengeOrChallengeResult, challengeIndex, community });
    } catch (e) {
        // The exchange was ended while the challenge ran. Not a fault of the challenge, whatever it threw since.
        throwIfExchangeWasEnded(abortSignal);
        throw new PKCError("ERR_INVALID_RESULT_FROM_GET_CHALLENGE_FUNCTION", {
            communityChallengeSettings,
            challengeName: communityChallengeSettings.name || communityChallengeSettings.path,
            challengeRequestMessage,
            challengeIndex: challengeIndex + 1,
            error: e
        });
    } finally {
        clearTimeout(slowWarningTimer);
    }
    return { challengeOrChallengeResult };
};

// Phase 2 decision for a single not-yet-decided challenge. Unlike `shouldExcludeChallengeSuccess`,
// this works without `results[i]` being populated — it just looks at the deps:
//   "exclude" — at least one exclude rule's `.challenges` are all decided-success → skip getChallenge.
//   "defer"   — at least one rule has all deps decided-success-or-pending with ≥1 pending dep that
//               does NOT mutually reference i. Calling i wouldn't change the pending dep's outcome,
//               so we hold off and let verify-time decide.
//   "ready"   — every rule's deps are decided AND no rule meets the exclude/defer criteria.
//   "skip"    — at least one rule has an undecided dep that could still flip; try again next round.
//
// The mutual-reference rule for "defer": if dep j is pending and j's own exclude.challenges
// references i, then calling i could resolve j (i success would exclude j). In that case we want
// to call i, not defer it (e.g. the question-OR-whitelist pattern). If j doesn't reference i back,
// calling i has no influence on j's outcome — defer i and let verify decide (the issue #81 case:
// AI moderation defers behind a one-way pending spam-blocker iframe).
type PhaseExclusionDecision = "exclude" | "defer" | "ready" | "skip";
const evaluatePhase2Exclusion = ({
    i,
    communityChallenges,
    decided,
    results
}: {
    i: number;
    communityChallenges: CommunityChallenge[];
    decided: boolean[];
    results: (Challenge | ChallengeResult | undefined)[];
}): { decision: PhaseExclusionDecision } => {
    const communityChallenge = communityChallenges[i];
    if (!communityChallenge.exclude?.length) return { decision: "ready" };
    let allRulesEvaluable = true;
    let anyDeferRule = false;
    for (const item of communityChallenge.exclude) {
        if (!item.challenges?.length) continue;
        let allDecided = true;
        for (const j of item.challenges) {
            if (!decided[j]) {
                allDecided = false;
                break;
            }
        }
        if (!allDecided) {
            allRulesEvaluable = false;
            continue;
        }
        let allSuccessOrPending = true;
        let anyPending = false;
        const pendingDeps: number[] = [];
        for (const j of item.challenges) {
            const r = results[j];
            if (r === undefined) {
                allSuccessOrPending = false;
                break;
            }
            if ("success" in r) {
                if (r.success !== true) {
                    allSuccessOrPending = false;
                    break;
                }
            } else {
                anyPending = true;
                pendingDeps.push(j);
            }
        }
        if (!allSuccessOrPending) continue;
        if (!anyPending) return { decision: "exclude" }; // all deps succeeded → definitively exclude i
        // Tentative match (some pending). Defer only if no pending dep references i back —
        // otherwise calling i could affect the pending dep's exclusion, so we should call.
        let allOneWay = true;
        for (const j of pendingDeps) {
            const cj = communityChallenges[j];
            const referencesBack = cj.exclude?.some((it) => it.challenges?.includes(i));
            if (referencesBack) {
                allOneWay = false;
                break;
            }
        }
        if (allOneWay) anyDeferRule = true;
    }
    if (anyDeferRule) return { decision: "defer" };
    return { decision: allRulesEvaluable ? "ready" : "skip" };
};

// A `success: false` result for challenge i is "final" if no `exclude.challenges` rule on i can still
// fire — i.e. for every rule, at least one referenced dep is decided as non-success. If any dep is
// still undecided, the rule could still succeed at a later phase and exclude i's failure, so the
// failure isn't final yet. This lets the orchestrator stop calling further getChallenge()s once
// Phase 5 is guaranteed to produce challengeSuccess: false anyway.
const canFailedChallengeStillBeExcluded = (
    i: number,
    communityChallenges: CommunityChallenge[],
    decided: boolean[],
    results: (Challenge | ChallengeResult | undefined)[]
): boolean => {
    const cc = communityChallenges[i];
    if (!cc.exclude?.length) return false;
    for (const item of cc.exclude) {
        if (!item.challenges?.length) continue;
        let ruleCanStillFire = true;
        for (const j of item.challenges) {
            if (!decided[j]) continue; // still undecided → could succeed later
            const r = results[j];
            const succeeded = r !== undefined && "success" in r && r.success === true;
            if (!succeeded) {
                ruleCanStillFire = false;
                break;
            }
        }
        if (ruleCanStillFire) return true;
    }
    return false;
};

const getPendingChallengesOrChallengeVerification = async ({
    challengeRequestMessage,
    community,
    authorIdentityMatcher,
    abortSignal
}: {
    challengeRequestMessage: DecryptedChallengeRequestMessageTypeWithCommunityAuthor;
    community: LocalCommunity;
    // Supplied by handleChallengeRequest so one matcher serves the whole exchange. Optional for standalone
    // callers (tests, a challenge author driving this directly), which get a matcher scoped to this call.
    authorIdentityMatcher?: AuthorIdentityMatcher;
    // Aborted by the community when it ends the exchange (see throwIfExchangeWasEnded). Optional for standalone callers.
    abortSignal?: AbortSignal;
}): Promise<ChallengeVerificationSuccess | ChallengeVerificationPending | ChallengeVerificationFailure> => {
    const identityMatcher = authorIdentityMatcher ?? authorIdentityMatcherForRequest({ community, request: challengeRequestMessage });
    // if community has no challenges, no need to send a challenge
    if (!Array.isArray(community.settings?.challenges))
        return {
            challengeSuccess: true,
            pendingApprovalSuccess: false
        };
    // The list this exchange runs on, taken once. Every index below points into it, and an edit replaces
    // community.settings rather than changing it, so this stays the list the exchange started with. An edit also ends
    // the exchange (issue #656); read from the community again, an index would name another challenge's entry in the
    // meantime.
    const challengeSettings = community.settings.challenges;
    const challengeCount = challengeSettings.length;
    const results: (Challenge | ChallengeResult | undefined)[] = new Array(challengeCount);
    const decided: boolean[] = new Array(challengeCount).fill(false);

    // Phase 0: load CommunityChallenge records for every index in parallel.
    const communityChallenges = await Promise.all(
        challengeSettings.map(
            async (s, challengeIndex) =>
                (
                    await getCommunityChallengeFromCommunityChallengeSettings({
                        communityChallengeSettings: s,
                        challengeIndex,
                        pkc: community._pkc,
                        log: community._log
                    })
                ).communityChallenge
        )
    );

    // Phase 0b: load challenge files (factories) for every index in parallel — needed for getChallenge calls
    // in phases 2/3. Loading them upfront avoids re-importing during the dependency-ordered loop.
    const challengeFiles = await Promise.all(
        challengeSettings.map(
            async (s, i) => (await loadChallengeFile({ communityChallengeSettings: s, challengeIndex: i, community })).challengeFile
        )
    );
    throwIfExchangeWasEnded(abortSignal);

    // Phase 1: request-only excludes (parallel). Indexes excluded here never reach getChallenge.
    // An exclude that would have excused this author but for a domain identity the node could not verify
    // records why, so a later rejection can name the real cause instead of the challenge's own text (#353).
    //
    // Recorded per challenge index, not once for the request. An exclude only ever excuses the challenge it
    // is attached to, so a failure to verify the author's name explains a rejection only if every challenge
    // that actually failed is one the name would have excused. Collapsing them into a single value would
    // hand the resolver's error to an author who simply failed a different, unrelated challenge.
    const identityNameFailureByIndex: (NameIdentityFailure | undefined)[] = new Array(challengeCount);
    await Promise.all(
        communityChallenges.map(async (communityChallenge, i) => {
            const excludeResult = await shouldExcludePublication({
                communityChallenge,
                request: challengeRequestMessage,
                community,
                identityMatcher
            });
            if (excludeResult.shouldExclude) {
                decided[i] = true;
                return;
            }
            if (await shouldExcludeChallengeCommentCids(communityChallenge, challengeRequestMessage, community._pkc)) {
                decided[i] = true;
                // Excluded by its comment-cid rule regardless, so this challenge is not required and its
                // exclude's failure to verify a name explains nothing about a later rejection.
                return;
            }
            // Recorded only now that the challenge is known to still be required.
            identityNameFailureByIndex[i] = excludeResult.nameFailure;
        })
    );
    throwIfExchangeWasEnded(abortSignal);

    // Phase 2 + 3: dependency-ordered resolution with incremental cycle-break.
    // `deferred[i] = true` means index i was decided but its result is not yet known — it will be
    // resolved at verify time once pending challenges produce verify outcomes.
    const deferred: boolean[] = new Array(challengeCount).fill(false);
    // Set to true once a decided challenge has an unrecoverable failure — Phase 5 will short-circuit
    // to challengeSuccess: false anyway, so further getChallenge() calls would be wasted (and would
    // let a doomed publication spam expensive challenges like AI moderation).
    let shortCircuitToFailure = false;
    const anyDecidedFailureIsFinal = (): boolean => {
        for (let k = 0; k < challengeCount; k++) {
            const r = results[k];
            if (!decided[k] || r === undefined) continue;
            if ("success" in r && r.success === false && !canFailedChallengeStillBeExcluded(k, communityChallenges, decided, results)) {
                return true;
            }
        }
        return false;
    };
    while (true) {
        let progress = false;

        for (let i = 0; i < challengeCount; i++) {
            if (decided[i]) continue;
            const { decision } = evaluatePhase2Exclusion({ i, communityChallenges, decided, results });
            if (decision === "skip") continue;
            if (decision === "exclude") {
                decided[i] = true;
            } else if (decision === "defer") {
                decided[i] = true;
                deferred[i] = true;
            } else {
                results[i] = (
                    await callGetChallenge({
                        challengeFile: challengeFiles[i],
                        communityChallengeSettings: challengeSettings[i],
                        challengeRequestMessage,
                        challengeIndex: i,
                        community,
                        authorIdentityMatcher: identityMatcher,
                        abortSignal
                    })
                ).challengeOrChallengeResult;
                decided[i] = true;
            }
            progress = true;
        }

        if (progress) continue;
        // Stalled. Decide between phase 3 (cycle-break) and phase 4 (defer remaining).
        const hasPending = results.some((r) => r !== undefined && !("success" in r));
        const firstUndecided = decided.findIndex((d) => !d);
        if (firstUndecided === -1) break;
        if (hasPending) {
            // Defer all remaining undecided to verify time.
            for (let i = 0; i < challengeCount; i++) {
                if (!decided[i]) {
                    decided[i] = true;
                    deferred[i] = true;
                }
            }
            break;
        }
        // Before the cycle-break, check whether Phase 5 is already destined to short-circuit to
        // failure (some decided challenge has a `success: false` result whose exclude rules can no
        // longer fire). If so, defer the rest — otherwise we'd uselessly call a challenge such as
        // ai-moderation (an OpenAI request) only to discard its result. This is the issue #81 case
        // for *failed* dependencies; the pending-dependency case is handled by `hasPending` above.
        if (anyDecidedFailureIsFinal()) {
            shortCircuitToFailure = true;
            break;
        }
        // Phase 3: cycle-break by calling getChallenge for the lowest-index undecided challenge.
        results[firstUndecided] = (
            await callGetChallenge({
                challengeFile: challengeFiles[firstUndecided],
                communityChallengeSettings: challengeSettings[firstUndecided],
                challengeRequestMessage,
                challengeIndex: firstUndecided,
                community,
                authorIdentityMatcher: identityMatcher,
                abortSignal
            })
        ).challengeOrChallengeResult;
        decided[firstUndecided] = true;
    }

    if (shortCircuitToFailure) {
        for (let i = 0; i < challengeCount; i++) {
            if (!decided[i]) {
                decided[i] = true;
                deferred[i] = true;
            }
        }
    }

    // Phase 4: collect deferred-bucket entries.
    const deferredChallenges: DeferredChallenge[] = [];
    for (let i = 0; i < challengeCount; i++) {
        if (deferred[i]) deferredChallenges.push({ index: i, communityChallenge: communityChallenges[i] });
    }

    // Phase 5: classification — tally failures, pending, pendingApproval over the populated result
    // array. Mirrors the original two-pass orchestrator: shouldExcludeChallengeSuccess is applied
    // uniformly to every populated slot before classifying its result.
    let challengeFailureCount = 0;
    let pendingChallenges: PendingChallenge[] = [];
    const challengeErrors: NonNullable<ChallengeVerificationMessageType["challengeErrors"]> = {};
    let pendingApprovalSuccess = false;
    const agg: ChallengeResultAggregate = {};
    for (let i = 0; i < challengeCount; i++) {
        const r = results[i];
        if (r === undefined) continue; // excluded earlier (phase 1 or phase 2)
        if (shouldExcludeChallengeSuccess(communityChallenges[i], i, results as (Challenge | ChallengeResult)[])) continue;
        if ("success" in r && r.success === false) {
            challengeFailureCount++;
            challengeErrors[i] = r.error;
            accumulateChallengeResultExtras({ challengeResult: r, challengeIndex: i, agg });
        } else if ("success" in r && r.success === true) {
            if (communityChallenges[i].pendingApproval) pendingApprovalSuccess = true;
            accumulateChallengeResultExtras({ challengeResult: r, challengeIndex: i, agg });
        } else {
            pendingChallenges.push({ ...r, index: i });
        }
    }

    let challengeSuccess: boolean | undefined = undefined;

    // any failure short-circuits pending and deferred
    if (challengeFailureCount > 0) {
        challengeSuccess = false;
        pendingChallenges = [];
    }
    if (pendingChallenges.length === 0 && challengeFailureCount === 0) {
        challengeSuccess = true;
    }

    if (challengeSuccess === true) {
        const { aggregatedReason: _unusedOnSuccess, ...successAgg } = agg;
        return { challengeSuccess, pendingApprovalSuccess, ...successAgg };
    }
    if (challengeSuccess === false)
        return { challengeSuccess, challengeErrors, aggregatedReason: agg.aggregatedReason, identityNameFailureByIndex };
    return {
        pendingChallenges,
        pendingApprovalSuccess,
        deferredChallenges: deferredChallenges.length > 0 ? deferredChallenges : undefined,
        partialResults: results,
        communityChallenges,
        challengeSettings,
        identityNameFailureByIndex
    };
};

const getChallengeVerificationFromChallengeAnswers = async ({
    pendingChallenges,
    challengeAnswers,
    community,
    challengeRequestMessage,
    deferredChallenges,
    partialResults,
    communityChallenges,
    challengeSettings: challengeSettingsOfExchange,
    authorIdentityMatcher,
    abortSignal
}: {
    pendingChallenges: PendingChallenge[];
    challengeAnswers: DecryptedChallengeAnswer["challengeAnswers"];
    community: LocalCommunity;
    challengeRequestMessage?: DecryptedChallengeRequestMessageTypeWithCommunityAuthor;
    deferredChallenges?: DeferredChallenge[];
    partialResults?: (Challenge | ChallengeResult | undefined)[];
    communityChallenges?: CommunityChallenge[];
    // The list getPendingChallengesOrChallengeVerification ran this exchange on, as it returned it. A standalone caller
    // that leaves it out gets the community's current list.
    challengeSettings?: CommunityChallengeSetting[];
    // See getPendingChallengesOrChallengeVerification: production passes the request-scoped matcher.
    authorIdentityMatcher?: AuthorIdentityMatcher;
    // See getPendingChallengesOrChallengeVerification
    abortSignal?: AbortSignal;
}): Promise<ChallengeVerificationSuccess | ChallengeVerificationFailure> => {
    const challengeSettings = challengeSettingsOfExchange ?? community.settings?.challenges;
    if (!Array.isArray(challengeSettings)) throw Error("community.settings?.challenges is not defined");
    const identityMatcher =
        authorIdentityMatcher ??
        (challengeRequestMessage
            ? authorIdentityMatcherForRequest({ community, request: challengeRequestMessage })
            : // No request to derive an author from, so nothing can refer to them.
              NO_OP_AUTHOR_IDENTITY_MATCHER);
    const challengeCount = challengeSettings.length;

    // Run verify() for every pending challenge in parallel.
    throwIfExchangeWasEnded(abortSignal);
    const verifyChallengePromises: Promise<ChallengeResult>[] = [];
    for (const pendingChallenge of pendingChallenges) {
        const challengeAnswer: string | undefined = challengeAnswers[String(pendingChallenge.index)];
        // The author left this challenge out of the answer. verify() takes a string, so an unanswered challenge fails here
        // rather than reaching the challenge with undefined. Issue #567.
        verifyChallengePromises.push(
            challengeAnswer === undefined
                ? Promise.resolve({ success: false, error: "No answer." })
                : Promise.resolve(pendingChallenge.verify(challengeAnswer))
        );
    }
    const challengeResultsWithPendingIndexes = await untilExchangeIsEnded(Promise.all(verifyChallengePromises), abortSignal);
    throwIfExchangeWasEnded(abortSignal);
    for (const i in challengeResultsWithPendingIndexes) {
        validateChallengeResult({
            challengeResult: challengeResultsWithPendingIndexes[Number(i)],
            challengeIndex: pendingChallenges[Number(i)].index,
            community
        });
    }

    // Hydrate the result array from the persisted partial state. The pre-verify orchestrator marks
    // excluded slots as undefined, resolved-immediate slots with their {success} object, and the
    // pending slots with their {challenge, verify, type} object — replace those pending slots with
    // the verify result here.
    const results: (Challenge | ChallengeResult | undefined)[] = partialResults ? partialResults.slice() : new Array(challengeCount);
    for (const i in challengeResultsWithPendingIndexes) {
        results[pendingChallenges[i].index] = challengeResultsWithPendingIndexes[i];
    }

    // Lazily reload CommunityChallenge records if the caller didn't pass them through (back-compat).
    const loadedCommunityChallenges =
        communityChallenges ??
        (await Promise.all(
            challengeSettings.map(
                async (s, challengeIndex) =>
                    (
                        await getCommunityChallengeFromCommunityChallengeSettings({
                            communityChallengeSettings: s,
                            challengeIndex,
                            pkc: community._pkc,
                            log: community._log
                        })
                    ).communityChallenge
            )
        ));

    // Resolve the deferred bucket. By this point all originally-pending challenges have a verify
    // result, so the dependency-ordered fixpoint can make progress for any deferred challenge whose
    // exclude.challenges deps are all decided.
    const deferred = deferredChallenges ?? [];
    if (deferred.length > 0) {
        if (!challengeRequestMessage)
            throw Error(
                "getChallengeVerificationFromChallengeAnswers requires challengeRequestMessage when deferredChallenges is non-empty"
            );
        const decided: boolean[] = new Array(challengeCount).fill(true);
        for (const d of deferred) decided[d.index] = false;

        // Reload challenge files lazily — only for deferred indexes whose getChallenge actually fires.
        const challengeFilesByIndex: Record<number, ChallengeFile> = {};
        const ensureChallengeFile = async (i: number): Promise<ChallengeFile> => {
            if (!challengeFilesByIndex[i]) {
                challengeFilesByIndex[i] = (
                    await loadChallengeFile({
                        communityChallengeSettings: challengeSettings[i],
                        challengeIndex: i,
                        community
                    })
                ).challengeFile;
            }
            return challengeFilesByIndex[i];
        };

        while (true) {
            let progress = false;
            for (const d of deferred) {
                const i = d.index;
                if (decided[i]) continue;
                const { decision } = evaluatePhase2Exclusion({
                    i,
                    communityChallenges: loadedCommunityChallenges,
                    decided,
                    results
                });
                if (decision === "skip") continue;
                if (decision === "exclude" || decision === "defer") {
                    // No more pending challenges at verify time, so "defer" collapses to "exclude":
                    // a tentatively-matching rule has all-decided deps and ≥1 was pending — but
                    // those have verify results now, so the rule no longer matches via pending. Treat
                    // as exclude to be safe: the slot stays undefined, which is the same as today's
                    // "filtered out" semantics.
                    decided[i] = true;
                } else {
                    const file = await ensureChallengeFile(i);
                    results[i] = (
                        await callGetChallenge({
                            challengeFile: file,
                            communityChallengeSettings: challengeSettings[i],
                            challengeRequestMessage,
                            challengeIndex: i,
                            community,
                            authorIdentityMatcher: identityMatcher,
                            abortSignal
                        })
                    ).challengeOrChallengeResult;
                    decided[i] = true;
                }
                progress = true;
            }
            if (progress) continue;
            const firstUndecided = decided.findIndex((d) => !d);
            if (firstUndecided === -1) break;
            // Same final-failure short-circuit as the request-time loop: if a verify result (e.g.
            // spam-blocker iframe) came back failed and its exclude rules can no longer fire, Phase 5
            // will already report challengeSuccess: false — don't cycle-break into the deferred AI
            // moderation challenges and burn an OpenAI/Grok call just to discard the result.
            let anyFinalFailureAtVerify = false;
            for (let k = 0; k < challengeCount; k++) {
                const r = results[k];
                if (!decided[k] || r === undefined) continue;
                if (
                    "success" in r &&
                    r.success === false &&
                    !canFailedChallengeStillBeExcluded(k, loadedCommunityChallenges, decided, results)
                ) {
                    anyFinalFailureAtVerify = true;
                    break;
                }
            }
            if (anyFinalFailureAtVerify) {
                for (const d of deferred) if (!decided[d.index]) decided[d.index] = true;
                break;
            }
            // Cycle-break: lowest-index undecided deferred index.
            const file = await ensureChallengeFile(firstUndecided);
            results[firstUndecided] = (
                await callGetChallenge({
                    challengeFile: file,
                    communityChallengeSettings: challengeSettings[firstUndecided],
                    challengeRequestMessage,
                    challengeIndex: firstUndecided,
                    community,
                    authorIdentityMatcher: identityMatcher,
                    abortSignal
                })
            ).challengeOrChallengeResult;
            decided[firstUndecided] = true;
        }
    }

    // Classification over the final result array.
    let challengeFailureCount = 0;
    const challengeErrors: NonNullable<ChallengeVerificationMessageType["challengeErrors"]> = {};
    let pendingApprovalSuccess = false;
    const agg: ChallengeResultAggregate = {};
    for (let i = 0; i < challengeCount; i++) {
        const r = results[i];
        if (r === undefined) continue;
        if ("success" in r && r.success === false) {
            if (shouldExcludeChallengeSuccess(loadedCommunityChallenges[i], i, results as (Challenge | ChallengeResult)[])) continue;
            challengeFailureCount++;
            challengeErrors[i] = r.error;
            accumulateChallengeResultExtras({ challengeResult: r, challengeIndex: i, agg });
        } else if ("success" in r && r.success === true) {
            if (shouldExcludeChallengeSuccess(loadedCommunityChallenges[i], i, results as (Challenge | ChallengeResult)[])) continue;
            if (loadedCommunityChallenges[i].pendingApproval) pendingApprovalSuccess = true;
            accumulateChallengeResultExtras({ challengeResult: r, challengeIndex: i, agg });
        }
        // Any pending shape left at this point would be unexpected; ignore.
    }

    if (challengeFailureCount > 0) {
        return {
            challengeSuccess: false,
            challengeErrors,
            aggregatedReason: agg.aggregatedReason
        };
    }
    const { aggregatedReason: _unusedOnSuccess, ...successAgg } = agg;
    return {
        challengeSuccess: true,
        pendingApprovalSuccess,
        ...successAgg
    };
};

export type GetChallengeVerificationResult = Pick<ChallengeVerificationMessageType, "challengeErrors" | "challengeSuccess"> & {
    pendingApproval?: boolean;
    // Present only when the exchange actually went through the challenge answer round-trip. The author's
    // domain was resolved before the challenge was issued, and the author may have taken up to the exchange
    // ttl to answer, so the identity verdict has to be re-earned before anything downstream of the answer
    // acts on it. Node-side only: never published. See issues #353 and #354.
    postAnswerAuthorIdentityMatcher?: AuthorIdentityMatcher;
} & ChallengeResultAggregate;

const getChallengeVerification = async ({
    challengeRequestMessage,
    community,
    getChallengeAnswers,
    authorIdentityMatcher,
    abortSignal
}: {
    challengeRequestMessage: DecryptedChallengeRequestMessageTypeWithCommunityAuthor;
    community: LocalCommunity;
    getChallengeAnswers: GetChallengeAnswers;
    // See getPendingChallengesOrChallengeVerification: production passes the request-scoped matcher.
    authorIdentityMatcher?: AuthorIdentityMatcher;
    // Aborted by the community to end this exchange before it is decided (an edit or a stop, issue #656). The call then
    // rejects with the signal's reason at once, whatever it was waiting for: a challenge, the author's answer. Each
    // challenge receives the signal too. Optional for standalone callers.
    abortSignal?: AbortSignal;
}): Promise<GetChallengeVerificationResult> => {
    if (!challengeRequestMessage) {
        throw Error(`getChallengeVerification invalid challengeRequestMessage argument '${challengeRequestMessage}'`);
    }
    if (typeof community?._pkc?.getComment !== "function") {
        throw Error(`getChallengeVerification invalid community argument '${community}' invalid community.pkc instance`);
    }
    if (typeof getChallengeAnswers !== "function") {
        throw Error(`getChallengeVerification invalid getChallengeAnswers argument '${getChallengeAnswers}' not a function`);
    }
    if (!Array.isArray(community.settings?.challenges)) throw Error("community.settings?.challenges is not defined");

    // the list this exchange runs on, see getPendingChallengesOrChallengeVerification
    const challengeSettings = community.settings.challenges;
    const identityMatcher = authorIdentityMatcher ?? authorIdentityMatcherForRequest({ community, request: challengeRequestMessage });
    const res = await untilExchangeIsEnded(
        getPendingChallengesOrChallengeVerification({
            challengeRequestMessage,
            community,
            authorIdentityMatcher: identityMatcher,
            abortSignal
        }),
        abortSignal
    );
    let pendingApprovalSuccess = "pendingApprovalSuccess" in res ? res.pendingApprovalSuccess : false;
    // Captured before the challenge answer round-trip below, which builds a fresh aggregate and would
    // otherwise drop it. Applied at the end, and only to a failure. Issue #353.
    const identityNameFailureByIndex = "identityNameFailureByIndex" in res ? res.identityNameFailureByIndex : undefined;

    let challengeVerification: Pick<ChallengeVerificationMessageType, "challengeSuccess" | "challengeErrors"> & ChallengeResultAggregate;
    // was able to verify without asking author for challenges
    let postAnswerAuthorIdentityMatcher: AuthorIdentityMatcher | undefined;
    if ("pendingChallenges" in res) {
        const challengeAnswers = await untilExchangeIsEnded(
            getChallengeAnswers(
                Object.fromEntries(
                    res.pendingChallenges.map((challenge) => [String(challenge.index), omit(challenge, ["index", "verify"])])
                )
            ),
            abortSignal
        );
        // The round-trip is what makes the identity verdict stale, so the round-trip is what invalidates it.
        // `identityMatcher` memoised its maxAge-0 resolve before the challenge went out, and the author had
        // until the exchange ttl to answer: a TXT record repointed in that window must not still read as
        // theirs. Everything downstream of this line uses the fresh one; everything before it keeps the
        // single resolve that issue #354 exists to preserve, since no wall-clock time passed there.
        postAnswerAuthorIdentityMatcher = authorIdentityMatcherForRequest({ community, request: challengeRequestMessage });
        const verificationFromPending = await untilExchangeIsEnded(
            getChallengeVerificationFromChallengeAnswers({
                pendingChallenges: res.pendingChallenges,
                challengeAnswers,
                community,
                challengeRequestMessage,
                deferredChallenges: res.deferredChallenges,
                partialResults: res.partialResults,
                communityChallenges: res.communityChallenges,
                challengeSettings: res.challengeSettings,
                authorIdentityMatcher: postAnswerAuthorIdentityMatcher,
                abortSignal
            }),
            abortSignal
        );
        if ("pendingApprovalSuccess" in verificationFromPending) {
            pendingApprovalSuccess = pendingApprovalSuccess || verificationFromPending.pendingApprovalSuccess;
            challengeVerification = omit(verificationFromPending, ["pendingApprovalSuccess"]);
        } else {
            pendingApprovalSuccess = false;
            challengeVerification = verificationFromPending;
        }
    } else {
        challengeVerification = { challengeSuccess: res.challengeSuccess };
        if ("challengeErrors" in res) challengeVerification.challengeErrors = res.challengeErrors;
        if ("aggregatedComment" in res && res.aggregatedComment) challengeVerification.aggregatedComment = res.aggregatedComment;
        if ("aggregatedCommentUpdate" in res && res.aggregatedCommentUpdate)
            challengeVerification.aggregatedCommentUpdate = res.aggregatedCommentUpdate;
        if ("aggregatedReason" in res && res.aggregatedReason) challengeVerification.aggregatedReason = res.aggregatedReason;
    }

    // An unverifiable domain identity that was decisive outranks whatever the challenges the author then
    // failed had to say: their text describes the symptom ("only the owner can post here"), this describes
    // the cause. Decisive means every challenge that actually failed is one whose own exclude would have
    // excused this author had the name verified. If even one failed challenge would have rejected them
    // anyway, the name was not what stood in their way and they are owed the challenge's own reason instead.
    // Issue #353.
    const failedChallengeIndexes = Object.keys(challengeVerification.challengeErrors ?? {});
    const decisiveNameFailure =
        failedChallengeIndexes.length > 0 && identityNameFailureByIndex
            ? failedChallengeIndexes.every((index) => identityNameFailureByIndex[Number(index)])
                ? identityNameFailureByIndex[Number(failedChallengeIndexes[0])]
                : undefined
            : undefined;
    if (challengeVerification.challengeSuccess === false && decisiveNameFailure)
        challengeVerification.aggregatedReason = decisiveNameFailure.reason;

    // An exchange that was ended has no verdict to count
    throwIfExchangeWasEnded(abortSignal);
    // store the publication result and author address in mem cache for rateLimit exclude challenge settings
    addToRateLimiter(challengeSettings, challengeRequestMessage, challengeVerification.challengeSuccess, community.address);

    // scenarios:
    // - all required challenges pass without pendingApproval flag -> publish normally
    // - any challenge fails -> fail request
    // - requester passes every challenge and at least one non-excluded challenge has pendingApproval -> send to pending approval

    const shouldSendToPendingApproval =
        Boolean(challengeRequestMessage.comment) && challengeVerification.challengeSuccess === true && pendingApprovalSuccess;

    // Spread rather than always set: an exchange that issued no challenge has nothing to rebuild, and an
    // explicit `postAnswerAuthorIdentityMatcher: undefined` would show up in an exact-shape assertion on the
    // verification and read as a field this result carries when it does not.
    const postAnswerMatcherField = postAnswerAuthorIdentityMatcher ? { postAnswerAuthorIdentityMatcher } : {};
    if (shouldSendToPendingApproval) {
        return { ...challengeVerification, pendingApproval: true, ...postAnswerMatcherField };
    }
    return { ...challengeVerification, ...postAnswerMatcherField };
};

// Options are private by default. The owner opts an option into the published community record by naming
// it in settings.challenges[i].publicOptions. Only options the owner actually set are emitted, and the
// field is omitted entirely when nothing is published, so a record from an owner who opted into nothing is
// byte-identical to one produced before publicOptions existed. See docs/protocol/challenge-settings.md.
const derivePublicOptions = (communityChallengeSettings: CommunityChallengeSetting): CommunityChallenge["publicOptions"] => {
    const { publicOptions, options } = communityChallengeSettings;
    if (!publicOptions?.length || !options) return undefined;
    const published: NonNullable<CommunityChallenge["publicOptions"]> = {};
    for (const optionName of publicOptions) if (typeof options[optionName] === "string") published[optionName] = options[optionName];
    return isEmpty(published) ? undefined : published;
};

// Load the ChallengeFile a settings entry points at, by path or by registered name. The factory is
// expected to stay cheap and non-throwing: it runs on every community start and DB migration, not only on
// edit, so a factory that threw on bad options would take startup down rather than fail the offending
// edit. Rejecting bad options is validateChallengeSettings' job. See docs/protocol/challenge-authoring.md.
const loadChallengeFileFromCommunityChallengeSettings = async ({
    communityChallengeSettings,
    challengeIndex,
    pkc,
    log
}: {
    communityChallengeSettings: CommunityChallengeSetting;
    challengeIndex?: number;
    pkc?: PKCWithSettingsChallenges;
    log: Logger; // the caller's logger; the factory gets a child of it (challengeFileLog)
}): Promise<ChallengeFile> => {
    const factoryArgs = {
        challengeSettings: communityChallengeSettings,
        log: challengeFileLog({ log, communityChallengeSettings, challengeIndex })
    };
    // if the challenge is an external file, fetch it and override the communityChallengeSettings values
    let challengeFile: ChallengeFile | undefined = undefined;
    if (communityChallengeSettings.path) {
        try {
            const importedFile = await import(pathToFileURL(communityChallengeSettings.path).href);
            const ChallengeFileFactory = ChallengeFileFactorySchema.parse(importedFile.default);
            challengeFile = ChallengeFileSchema.parse(ChallengeFileFactory(factoryArgs));
        } catch (e) {
            throw new PKCError("ERR_FAILED_TO_IMPORT_CHALLENGE_FILE_FACTORY", {
                path: communityChallengeSettings.path,
                communityChallengeSettings,
                challengeIndex,
                error: e
            });
        }
    }
    // else, the challenge is included with pkc-js or user-defined
    else if (communityChallengeSettings.name) {
        const ChallengeFileFactory = ChallengeFileFactorySchema.parse(
            resolveRegisteredChallengeFactory({ name: communityChallengeSettings.name, challengeIndex, pkc })
        );
        challengeFile = ChallengeFileSchema.parse(ChallengeFileFactory(factoryArgs));
    }
    if (!challengeFile) throw Error("Failed to load challenge file");
    return challengeFile;
};

// get the data to be published publicly to community.challenges
const getCommunityChallengeFromCommunityChallengeSettings = async ({
    communityChallengeSettings,
    challengeIndex,
    pkc,
    log
}: {
    communityChallengeSettings: CommunityChallengeSetting;
    challengeIndex?: number;
    pkc?: PKCWithSettingsChallenges;
    log: Logger;
}): Promise<{ communityChallenge: CommunityChallenge }> => {
    communityChallengeSettings = CommunityChallengeSettingSchema.parse(communityChallengeSettings);
    const challengeFile = await loadChallengeFileFromCommunityChallengeSettings({ communityChallengeSettings, challengeIndex, pkc, log });
    const { challenge, type } = challengeFile;
    return {
        communityChallenge: {
            exclude: communityChallengeSettings.exclude,
            description: communityChallengeSettings.description || challengeFile.description,
            challenge,
            type,
            caseInsensitive: challengeFile.caseInsensitive,
            pendingApproval: communityChallengeSettings.pendingApproval,
            publicOptions: derivePublicOptions(communityChallengeSettings)
        }
    };
};

// One entry of settings.challenges that could not be loaded, as listed in ERR_COMMUNITY_CHALLENGES_FAILED_TO_LOAD
export interface ChallengeLoadFailure {
    challengeIndex: number;
    challengeName?: string;
    path?: string;
    error: PKCError;
}

// Derive the record's community.challenges from settings.challenges, loading every entry before failing so the owner
// learns about every unloadable entry at once (issue #428). An entry that cannot be loaded can never run, so this
// throws, unlike option validation, which only reports.
const deriveCommunityChallengesOrThrow = async ({
    challengeSettings,
    pkc,
    communityAddress,
    log
}: {
    challengeSettings: CommunityChallengeSetting[];
    pkc?: PKCWithSettingsChallenges;
    communityAddress?: string;
    log: Logger;
}): Promise<CommunityChallenge[]> => {
    const results = await Promise.allSettled(
        challengeSettings.map((communityChallengeSettings, challengeIndex) =>
            getCommunityChallengeFromCommunityChallengeSettings({ communityChallengeSettings, challengeIndex, pkc, log })
        )
    );
    const failures: ChallengeLoadFailure[] = [];
    results.forEach((result, challengeIndex) => {
        if (result.status === "fulfilled") return;
        const { name: challengeName, path } = challengeSettings[challengeIndex];
        const error =
            result.reason instanceof PKCError
                ? result.reason
                : new PKCError("ERR_FAILED_TO_IMPORT_CHALLENGE_FILE_FACTORY", {
                      challengeName,
                      path,
                      challengeIndex,
                      error: result.reason
                  });
        failures.push({ challengeIndex, challengeName, path, error });
    });
    if (failures.length)
        throw new PKCError("ERR_COMMUNITY_CHALLENGES_FAILED_TO_LOAD", {
            communityAddress,
            failures,
            availableChallengeNames: listAvailableChallengeNames({ pkc })
        });
    return results.map((result) => (result as PromiseFulfilledResult<{ communityChallenge: CommunityChallenge }>).value.communityChallenge);
};

export {
    pkcJsChallenges,
    deriveCommunityChallengesOrThrow,
    getPendingChallengesOrChallengeVerification,
    getChallengeVerificationFromChallengeAnswers,
    getChallengeVerification,
    getCommunityChallengeFromCommunityChallengeSettings,
    loadChallengeFileFromCommunityChallengeSettings
};
