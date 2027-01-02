import { clone, keys } from "remeda";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { LRUCache } from "../../../../lru-cache.js";
import { PKCError } from "../../../../pkc-error.js";
import { messages } from "../../../../errors.js";
import env from "../../../../version.js";
import { pubsubTopicToDhtKey, removeMfsFilesSafely, sleepUntilTimeoutOrAbort } from "../../../../util.js";
import { iterateOverPageCidsToFindAllCids } from "../../../../pages/util.js";
import { moveCommunityDbToDeletedDirectory, unregisterLocalCommunity } from "../../util.js";
import { holdEventLoopWatch } from "../../event-loop-watch.js";
import { deriveCommunityChallengesOrThrow } from "../challenges/index.js";
import {
    buildChallengeValidationCommunity,
    collectChallengeSettingsValidationFailures
} from "../challenges/validate-challenge-settings.js";
import {
    findStartedCommunity,
    findUpdatingCommunity,
    trackStartedCommunity,
    trackUpdatingCommunity,
    untrackStartedCommunity,
    untrackUpdatingCommunity
} from "../../../../pkc/tracked-instance-registry-util.js";
import { LocalCommunity } from "../local-community.js";
import { classifyDbFault, MAX_CONSECUTIVE_IO_ERRORS } from "./db-fault.js";
import { findProcessStartedCommunity, processStartedCommunities, syncProcessStartedCommunity } from "./registry.js";
import { exportsStateOf, loadExportsFromKeyv } from "./export.js";
import { syncPageSortsWithRegistry } from "./registry-sync.js";
import { communityChallengePubsubTopic } from "./comment-updates.js";
import {
    endChallengeExchangesBeingDecided,
    waitForChallengeRequestsBeingHandled,
    type ChallengeExchangeEndReason
} from "./exchange-end.js";
import { anchorIpnsPubsubTopic, providePubsubTopicRoutingCidsIfNeeded } from "./pubsub.js";
import { reprovideOnAddressChangeIfDue } from "./reprovide-on-address-change.js";
import { repinCommentUpdateIfNeeded, unpinCidsWithoutTheQueue, unpinStaleCids } from "./cleanup.js";
import {
    importCommunitySignerIntoIpfsIfNeeded,
    setChallengesToDefaultIfNotDefined,
    updateDbInternalState,
    updateInstancePropsWithStartedCommunityOrDb,
    updateInstanceStateWithDbState
} from "./db-state.js";
import { calculateLatestUpdateTrigger, msUntilLastPublishIsTooOld, syncIpnsWithDb } from "./ipns-publishing.js";
import { nextTimeDrivenStepDueAtMs, runChecksOfSleepingCommunity } from "./between-cycles.js";
import { followRegistryChangesOf } from "./registry-events.js";
import { getPersistedAnchorRecordBytes, reprovideAnchorRecordIfDue, reprovideAnchorRecordIfNeeded } from "./anchor-publishing.js";
import { cancelKuboIpnsPubsubSubscriptions } from "../../../../clients/kubo-ipns-pubsub.js";
import type { CommunityState, CommunityUpdatingState } from "../../../../community/types.js";
import type { DecryptedChallengeAnswer } from "../../../../pubsub-messages/types.js";
import type { RemoteCommunity } from "../../../../community/remote-community.js";

const MIN_MS_BETWEEN_PUBLISH_CYCLES = 100;
const MS_BETWEEN_DB_READ_RETRIES = 100;

export async function publishLoop(community: LocalCommunity, syncIntervalMs: number) {
    const log = community._log;
    // After stop() the loop runs on while an edit is pending so the record carrying it goes out before the community
    // goes down. Pending edits drain only on a successful publish, so a cycle that fails after stop() ends the loop
    // instead of retrying forever (the edit is in the DB and ships on the next start): otherwise an all-throwing page
    // sort configuration, or an unreachable Kubo, would make stop() hang.
    let syncFailedSinceStop = false;

    const shouldStopPublishLoop = () => {
        return (
            community.state !== "started" ||
            (community._stopHasBeenCalled && (community._pendingEditProps.length === 0 || syncFailedSinceStop))
        );
    };

    // calculateLatestUpdateTrigger reads the DB. A fault of that read is handled by what it means (db-fault.ts): a busy
    // DB and a short run of I/O errors pass, so the read is tried again after a pause, without running a cycle against
    // a DB that cannot be read. Anything else is thrown: it ends the loop, and startCommunity emits it once and stops
    // the community. stop() is looked at before every retry, so a DB that stays busy cannot keep it waiting.
    const readUpdateTriggerRidingOutDbFaults = async () => {
        let consecutiveIoErrors = 0;
        while (true) {
            try {
                calculateLatestUpdateTrigger(community);
                return;
            } catch (error) {
                const kind = classifyDbFault(error);
                const passes = kind === "busy" || (kind === "maybe-transient" && ++consecutiveIoErrors <= MAX_CONSECUTIVE_IO_ERRORS);
                if (!passes) throw error;
                if (shouldStopPublishLoop()) return;
                log(
                    `readUpdateTriggerRidingOutDbFaults: The DB of community (${community.address}) could not be read (${kind}), reading again in ${MS_BETWEEN_DB_READ_RETRIES}ms`
                );
                await new Promise<void>((resolve) => setTimeout(resolve, MS_BETWEEN_DB_READ_RETRIES));
            }
        }
    };

    // The loop sleeps until something asks for a record or the sync interval passes, whichever is first. It does not
    // poll: every write that needs a new record sets _communityUpdateTrigger (the DB handler does on each publication
    // write), the trigger's setter calls _wakePublishLoop, and so does stop(). A community on which nothing happens
    // costs one timer per interval here (issue #576; it used to be a 100ms interval running two queries per tick).
    //
    // What it wakes for is a cycle only when one is due: a record was asked for, the last record is 15 minutes old,
    // a step of the cycle has work because time passed, or the last cycle failed or left something undone. Any other
    // wake runs the checks of between-cycles.ts and nothing else (issue #643; it used to be a whole cycle).
    //
    // A failed cycle leaves the update trigger set, so waking on it would retry at once and emit the same error over
    // and over (issue #430). After a failure the loop wakes only for a new request for a record (an edit, a new
    // publication: each one sets the trigger again, which is what calls _wakePublishLoop), and otherwise waits the
    // full sync interval.
    // When a step of the cycle next has work because time passed (see between-cycles.ts). Read after every cycle.
    let stepDueAtMs: number | undefined;
    const readWhenAStepIsNextDue = () => {
        try {
            stepDueAtMs = nextTimeDrivenStepDueAtMs(community);
        } catch (error) {
            // not known: as if it were due, which is one cycle per sync interval
            log.error(`_publishLoop: Failed to read when the next cycle of community (${community.address}) is due`, error);
            stepDueAtMs = Date.now();
        }
        const inOneInterval = Date.now() + syncIntervalMs;
        // A step that is still due right after the cycle is one the cycle could not do. It gets a cycle per sync
        // interval, which is what every community got before, and no sooner: the loop would spin.
        if (stepDueAtMs !== undefined && stepDueAtMs <= Date.now()) stepDueAtMs = inOneInterval;
        // paths the cycle could not remove from MFS are tried again by the next one
        if (community._mfsPathsToRemove.size > 0) stepDueAtMs = Math.min(stepDueAtMs ?? inOneInterval, inOneInterval);
    };
    const msUntilACycleIsDue = () =>
        Math.min(msUntilLastPublishIsTooOld(community), stepDueAtMs === undefined ? Infinity : stepDueAtMs - Date.now());

    // Sleeps, and returns whether the wake is for a cycle (true) or for the checks between cycles alone.
    const waitUntilNextSync = async ({ lastSyncFailed, ranCycle }: { lastSyncFailed: boolean; ranCycle: boolean }): Promise<boolean> => {
        if (ranCycle) {
            // What the cycle left behind and no write will announce: a block it could not remove, an edit that is
            // still pending, a record that is now too old. After a failure this is the state the failed cycle tried to
            // publish, not a new request, and the trigger is already set, so it changes nothing.
            await readUpdateTriggerRidingOutDbFaults();
            if (shouldStopPublishLoop()) return true;
            readWhenAStepIsNextDue();
        } else if (shouldStopPublishLoop()) return true;
        // A record was asked for, or a registry sync was (registry-events.ts), while the loop was not sleeping: nothing
        // will wake it for either, so it only waits out the pause
        const workAlreadyRequested = !lastSyncFailed && (community._communityUpdateTrigger || community._registrySyncRequested);
        // No cycle starts sooner than this after the last one ended. One publication writes several times in a row
        // and each write asks for a record: without the pause each write got a cycle and a published record of its
        // own, where the 100ms tick of the old loop took them together. It also keeps a cycle that always leaves the
        // trigger set (a block that never gets removed) from spinning.
        const minPauseMs = Math.min(MIN_MS_BETWEEN_PUBLISH_CYCLES, syncIntervalMs);
        // With nothing requested the loop sleeps the sync interval, but not past the moment a cycle is due: no write
        // announces that, and a publish interval above 15 minutes would sleep through the record that is due by then.
        // Not after a failure, which waits the interval out whatever is due (issue #430).
        const idleSleepMs = lastSyncFailed ? syncIntervalMs : Math.min(syncIntervalMs, Math.max(minPauseMs, msUntilACycleIsDue()));
        const sleepingSince = Date.now();
        await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout>;
            const endSleep = () => {
                clearTimeout(timer);
                if (community._wakePublishLoop === wake) community._wakePublishLoop = undefined;
                resolve();
            };
            const wake = () => {
                const pauseLeftMs = minPauseMs - (Date.now() - sleepingSince);
                if (pauseLeftMs <= 0 || shouldStopPublishLoop()) return endSleep();
                clearTimeout(timer);
                timer = setTimeout(endSleep, pauseLeftMs);
            };
            timer = setTimeout(endSleep, workAlreadyRequested ? minPauseMs : idleSleepMs);
            community._wakePublishLoop = wake;
        });
        // A failed cycle, or a failed check, is followed by a cycle. So is stop(): a record that carries a pending
        // edit goes out before the community goes down.
        return lastSyncFailed || community._stopHasBeenCalled || community._communityUpdateTrigger || msUntilACycleIsDue() <= 0;
    };

    // reports when the main thread is held up, for as long as any community of this process is running
    const releaseEventLoopWatch = holdEventLoopWatch({ log: community._pkc._log });
    try {
        await runCyclesUntilStopped();
    } finally {
        releaseEventLoopWatch();
    }
    log("_publishLoop: Stopping the publishing loop of community", community.address);

    async function runCyclesUntilStopped() {
        // the first pass after start() is a cycle
        let wakeIsForACycle = true;
        while (!shouldStopPublishLoop()) {
            // Two instances publishing one community would each sign records under the same key, with the same sequence
            // numbers. start() can't let that happen, so this is a second line: whatever took this instance's claim from
            // it while it was running, the community goes down here and says why (issue #585)
            if (isCommunityStartTakenByAnotherInstance(community, log)) {
                const error = new PKCError("ERR_COMMUNITY_START_TAKEN_BY_ANOTHER_PKC_INSTANCE", {
                    address: community.address,
                    dataPath: community._pkc.dataPath
                });
                log.error(error);
                // Read by the teardown, also by that of a stop() that is waiting for this loop already. Set before anything
                // that may throw: a teardown that does not see it writes to what is another instance's
                community._startTakenByAnotherInstance = true;
                try {
                    community.emit("error", error);
                } catch (e) {
                    // nobody listens for errors, or a listener threw. The community goes down all the same
                    log.error(`_publishLoop: A listener of the error of community (${community.address}) threw, or there is none`, e);
                }
                // not awaited: stop() waits for this loop to end
                community
                    .stop()
                    .catch((e) => log.error(`_publishLoop: Failed to stop community (${community.address}) after its start was taken`, e));
                break;
            }
            let lastSyncFailed = false;
            const runCycle = wakeIsForACycle;
            try {
                if (!runCycle) {
                    await runChecksOfSleepingCommunity(community);
                    continue; // to the finally below, which sleeps
                }
                await syncIpnsWithDb(community);
                // Re-announce browser-dialable (WSS/WebRTC) addresses to HTTP routers when they rotate, so browsers
                // don't hit NoValidAddressesError against stale addresses. Throttled internally; runs inside the
                // publish loop so it's torn down with the loop on stop(). Its own failures must not break publishing.
                await reprovideOnAddressChangeIfDue(community).catch((e) =>
                    log.error("_publishLoop: Failed to re-provide connection CIDs on address change", e)
                );
                // Keep the anchor -> minter binding alive: its routers expire it, and this node is the only
                // party online that can put it (the owner holds As and is offline by design). Its failures
                // must not break publishing either.
                await reprovideAnchorRecordIfDue(community).catch((e) =>
                    log.error("_publishLoop: Failed to re-provide the anchor record", e)
                );
            } catch (e) {
                lastSyncFailed = true;
                if (community._stopHasBeenCalled) syncFailedSinceStop = true;
                community.emit("error", e as Error);
            } finally {
                wakeIsForACycle = await waitUntilNextSync({ lastSyncFailed, ranCycle: runCycle });
            }
        }
    }
}

// A failure to read the registry is not a verdict: the cycle runs and the next one asks again
function isCommunityStartTakenByAnotherInstance(community: LocalCommunity, log: Logger): boolean {
    try {
        return community._dbHandler.confirmCommunityStartIsStillOurs() === "taken";
    } catch (e) {
        log.error(
            `isCommunityStartTakenByAnotherInstance: Failed to confirm that community (${community.address}) is still started by this PKC instance`,
            e
        );
        return false;
    }
}

export async function initBeforeStarting(community: LocalCommunity) {
    community.protocolVersion = env.PROTOCOL_VERSION;
    if (!community.signer?.address) throw new PKCError("ERR_COMMUNITY_SIGNER_NOT_DEFINED");
    if (!community._challengeAnswerPromises)
        community._challengeAnswerPromises = new LRUCache<string, Promise<DecryptedChallengeAnswer["challengeAnswers"]>>({
            max: 1000,
            ttl: community._challengeExchangeTtlMs
        });
    if (!community._challengeAnswerResolveReject)
        community._challengeAnswerResolveReject = new LRUCache<
            string,
            { resolve: (answers: DecryptedChallengeAnswer["challengeAnswers"]) => void; reject: (error: Error) => void }
        >({
            max: 1000,
            ttl: community._challengeExchangeTtlMs
        });
    if (!community._ongoingChallengeExchanges)
        community._ongoingChallengeExchanges = new LRUCache<string, boolean>({
            max: 1000,
            ttl: community._challengeExchangeTtlMs
        });
    if (!community._challengeExchangeLogs)
        community._challengeExchangeLogs = new LRUCache<string, Logger>({
            max: 1000,
            ttl: community._challengeExchangeTtlMs
        });
    if (!community._duplicatePublicationAttempts)
        community._duplicatePublicationAttempts = new LRUCache<string, number>({
            max: 1000,
            ttl: community._challengeExchangeTtlMs
        });
    await community._dbHandler.initDbIfNeeded();
}

// Report every invalid persisted challenge as its own `error` event, one per challenge, and keep going.
// Loading a challenge file can itself throw (a `path` that no longer exists, a `name` this node does not
// have registered); that is a startup problem in its own right and is reported the same way rather than
// swallowed, since the caller only asked us to look at the config.
async function emitChallengeSettingsValidationErrors(community: LocalCommunity, log: Logger) {
    let failures: Awaited<ReturnType<typeof collectChallengeSettingsValidationFailures>>;
    try {
        failures = await collectChallengeSettingsValidationFailures({
            challengeSettings: community.settings?.challenges ?? [],
            community: buildChallengeValidationCommunity(community.toJSONInternalRpcBeforeFirstUpdate().localCommunity),
            pkc: community._pkc,
            log: community._log
        });
    } catch (e) {
        log.error("_publishLoop: Failed to validate settings.challenges on start", community.address, e);
        community.emit("error", e as PKCError);
        return;
    }
    for (const { error, challengeIndex, challengeName } of failures) {
        error.details = { ...error.details, challengeIndex, challengeName, communityAddress: community.address };
        log.error("_publishLoop: Invalid challenge settings on start", community.address, error);
        community.emit("error", error);
    }
}

// start(), update(), stop() and delete() take their turn in the instance's operation queue (operation-queue.ts, issue
// #654), with edit(): each runs once the ones called before it are done, so it finds the instance as they left it. A
// stop() called during a start() tears down what that start set up, one called during update()'s first load finds the
// instance in the updating registry it has to leave, and a start() called during an edit of the stopped community runs
// on what the edit left, under the new address after a rename.
//
// The *WithinOperation forms do not queue. They are for an operation that runs another one of the same instance from
// inside its own turn (a rename stops and starts the community, a failed start() stops it, delete() stops it): queued,
// that call would wait for the operation that is making it.

export async function start(community: LocalCommunity) {
    // Refused before anything on the instance changes, and without waiting: the community is updating, or an update()
    // of it is waiting for its turn
    if (community.state === "updating" || community._operations.has("update"))
        throw new PKCError("ERR_NEED_TO_STOP_UPDATING_COMMUNITY_BEFORE_STARTING", { address: community.address });
    // This instance is running, still stopping (stop() keeps the state "started" until its teardown is done) or already
    // starting. Clearing _stopHasBeenCalled under a stop() that is tearing down kept the publish loop it waits for
    // running forever, and a second start() tore the first one down once it lost the lock.
    if (community.state === "started" || community._operations.has("start"))
        throw new PKCError("ERR_COMMUNITY_ALREADY_STARTED", { address: community.address });
    // A start() let through here would run on a DB that the delete() has moved away (see deleteCommunity)
    if (community._operations.has("delete")) throw new PKCError("ERR_COMMUNITY_IS_BEING_DELETED", { address: community.address });
    await community._operations.run("start", ({ giveUpKind }) => startWithinOperation(community, giveUpKind));
}

// `giveUpKind` is that of the queued start() (see OperationHandle). A start run by another operation has none to give up.
export async function startWithinOperation(community: LocalCommunity, giveUpKind: () => void = () => {}) {
    // What the operations that ran before this one left: a rename that started the community again, say
    if (community.state === "updating")
        throw new PKCError("ERR_NEED_TO_STOP_UPDATING_COMMUNITY_BEFORE_STARTING", { address: community.address });
    if (community.state === "started") throw new PKCError("ERR_COMMUNITY_ALREADY_STARTED", { address: community.address });
    await startCommunity({ community, giveUpKind });
}

async function startCommunity({ community, giveUpKind }: { community: LocalCommunity; giveUpKind: () => void }) {
    const log = community._log;
    community._stopHasBeenCalled = false;
    community._newChallengeExchangesRefusedWith = undefined; // the stop before this start set it
    community._startTakenByAnotherInstance = false;
    // Re-baseline address-change re-provide for this run (start() provides everything fresh below).
    community._lastProvidedBrowserDialableSelfAddrs = undefined;
    community._lastAddressReprovideCheckAt = undefined;
    if (!community._clientsManager.getDefaultKuboRpcClientOrHelia())
        throw Error("You need to define an IPFS client in your pkc instance to be able to start a local community");
    await community.initDbHandlerIfNeeded();
    await community._updateStartedValue();
    if (
        community.started ||
        findStartedCommunity(community._pkc, { publicKey: community.publicKey, name: community.name }) ||
        findProcessStartedCommunity(community)
    )
        throw new PKCError("ERR_COMMUNITY_ALREADY_STARTED", { address: community.address });
    try {
        await initBeforeStarting(community);
        // A delegated community whose anchor record was never published is half-created: nothing points
        // the anchor at this minter, so readers cannot resolve it and publishers cannot reach it. Starting
        // it would publish minter records nobody can find. Publishing the record later completes it with
        // no re-create (#234). See docs/protocol/delegated-ipns.md.
        if (community.anchor && !getPersistedAnchorRecordBytes(community))
            throw new PKCError("ERR_DELEGATED_COMMUNITY_HAS_NO_ANCHOR_RECORD", {
                address: community.address,
                anchorPublicKey: community.anchor.publicKey,
                minterAddress: community.signer.address
            });
        // Refuse an unloadable challenge before entering the started state: from there on a failed start goes
        // through the running-community teardown in stop(), which unsubscribes from pubsub and unpins (issue #428).
        // Checked again below against the settings as refreshed from the db.
        await deriveCommunityChallengesOrThrow({
            challengeSettings: community.settings?.challenges ?? [],
            pkc: community._pkc,
            communityAddress: community.address,
            log: community._log
        });
        // Locked before entering the started state, so a start() that loses the race for the lock throws while still
        // "stopped" and the stop() below does nothing. From "started" it ran the running-community teardown, which unlocks
        // by path and released the lock of the start() that won (held locks are keyed by path, per process).
        // Will throw if community is locked already
        await community._dbHandler.lockCommunityStart();
        community._setState("started");
        await community._updateStartedValue();
        trackStartedCommunity(community._pkc, community);
        followRegistryChangesOf(community._pkc);
        syncProcessStartedCommunity(community);
        await community._updateStartedValue();
        await community._dbHandler.initDbIfNeeded();
        await community._dbHandler.createOrMigrateTablesIfNeeded();
        await updateInstanceStateWithDbState(community); // sync in-memory state after potential migration
        loadExportsFromKeyv(community);

        await setChallengesToDefaultIfNotDefined(community, log);
        // A challenge that cannot be loaded (its package uninstalled, its path gone) can never run, so the community
        // stays offline until the owner removes it from settings.challenges or installs it again. Checked here, before
        // anything touches the network, and on every start (issue #428). Also makes sure community.challenges is
        // using the latest props from settings.challenges.
        community.challenges = await deriveCommunityChallengesOrThrow({
            challengeSettings: community.settings.challenges!,
            pkc: community._pkc,
            communityAddress: community.address,
            log: community._log
        });
        // Import community keys onto ipfs node
        await importCommunitySignerIntoIpfsIfNeeded(community);
        // Force-provides the never-changing pubsub-topic routing CIDs (the connection-critical CIDs the
        // address-change re-provide watches) with the node's current browser-dialable addresses on start.
        await providePubsubTopicRoutingCidsIfNeeded(community, true);
        // A restarted kubo still has the anchor record in its datastore but is no longer subscribed to
        // the anchor's ipns-over-pubsub topic, so it silently stops answering for the anchor. Putting
        // once at start is what re-subscribes it. See anchor-publishing.ts.
        await reprovideAnchorRecordIfNeeded(community).catch((e) =>
            log.error("start: start: Failed to re-provide the anchor record on start", e)
        );

        community._communityUpdateTrigger = true;
        community._setStartedStateWithEmission("publishing-ipns");
        await community._repinCommentsIPFSIfNeeded();
        await repinCommentUpdateIfNeeded(community);
        await community._listenToIncomingRequests();

        // Option validation only reports; it never throws. A config that was persisted before these checks existed, or
        // one that a stricter challenge version now rejects, must not take startup down. It is re-emitted
        // on every start until the owner fixes it, because a suppressed error is how a misconfiguration
        // gets forgotten.
        await emitChallengeSettingsValidationErrors(community, log);
        // Resolve settings.pages against the sort files now, so page generation reuses the instances; each invalid entry
        // is its own error event and is skipped, the rest of the config still publishes (issue #73). A package replaced
        // while the node was down changes the persisted fingerprint and regenerates every CommentUpdate (issue #411).
        community._pageSorts = undefined;
        community._pageSortFactories = undefined;
        await syncPageSortsWithRegistry(community);
    } catch (e) {
        // The start is over, so a start() called during the teardown below (from a "stopped" statechange listener) is not
        // refused. It waits in the queue for this teardown, as does a stop() that was already waiting for this start(),
        // so the community is never torn down twice at the same time.
        giveUpKind();
        await stopWithinOperation(community); // Make sure to reset the community state
        // A start() that failed before entering the started state (it lost the race for the start lock, say) leaves the
        // teardown nothing to do, but initBeforeStarting() opened the DB. A start() or update() called since is still
        // waiting in the queue, and opens its own connection.
        if (community.state === "stopped") community._dbHandler.destoryConnection();
        //@ts-expect-error
        e.details = { ...e.details, communityAddress: community.address };
        throw e;
    }

    community._publishLoopPromise = publishLoop(community, community._pkc.publishInterval).catch((err) => {
        log.error("start: start:", err);
        // A loop that ended with an error (a DB fault that reading again does not fix, see db-fault.ts) leaves nothing that
        // publishes: the community goes down too, instead of staying "started". Not awaited: stop() waits for this very
        // promise, which settles when this handler returns. The error is emitted first, and even when that throws (nobody
        // listens, as documented) the community is stopped.
        try {
            community.emit("error", err);
        } finally {
            community
                .stop()
                .catch((e) => log.error(`start: Failed to stop community (${community.address}) after its publish loop ended`, e));
        }
    });
}

export async function initMirroringStartedOrUpdatingCommunity(community: LocalCommunity, startedCommunity: LocalCommunity) {
    const updatingStateChangeListener = (newState: CommunityUpdatingState) => {
        community._setUpdatingStateWithEventEmissionIfNewState(newState);
    };

    const startedStateChangeListener = (newState: LocalCommunity["startedState"]) => {
        community._setStartedStateWithEmission(newState);
        updatingStateChangeListener(newState);
    };

    const updateListener = async (updatedCommunity: RemoteCommunity) => {
        const startedCommunity = updatedCommunity as LocalCommunity;
        if (startedCommunity.updateCid)
            await community.initInternalCommunityAfterFirstUpdateNoMerge(startedCommunity.toJSONInternalAfterFirstUpdate());
        else await community.initInternalCommunityBeforeFirstUpdateNoMerge(startedCommunity.toJSONInternalBeforeFirstUpdate());
        community.started = startedCommunity.started;
        // The internal record omits anchorRecordSequence, so the NoMerge call above clears it on this
        // mirror. The started instance is the writer that owns the value, same as in
        // updateInstancePropsWithStartedCommunityOrDb.
        community.anchorRecordSequence = startedCommunity.anchorRecordSequence;
        community.emit("update", community);
    };
    const stateChangeListener = async (newState: CommunityState) => {
        // pkc._startedCommunities[address].stop() has been called, we need to stop mirroring
        // or pkc._updatingCommunities[address].stop(), we need to stop mirroring
        if (newState === "stopped") await cleanUpMirroredStartedOrUpdatingCommunity(community);
    };
    community._mirroredStartedOrUpdatingCommunity = {
        community: startedCommunity,
        updatingstatechange: updatingStateChangeListener,
        update: updateListener,
        statechange: stateChangeListener,
        startedstatechange: startedStateChangeListener,
        error: (err: PKCError | Error) => community.emit("error", err),
        challengerequest: (challengeRequest) => community.emit("challengerequest", challengeRequest),
        challengeverification: (challengeVerification) => community.emit("challengeverification", challengeVerification),
        challengeanswer: (challengeAnswer) => community.emit("challengeanswer", challengeAnswer),
        challenge: (challenge) => community.emit("challenge", challenge)
    };

    community._mirroredStartedOrUpdatingCommunity.community.on("update", community._mirroredStartedOrUpdatingCommunity.update);
    community._mirroredStartedOrUpdatingCommunity.community.on(
        "startedstatechange",
        community._mirroredStartedOrUpdatingCommunity.startedstatechange
    );
    community._mirroredStartedOrUpdatingCommunity.community.on(
        "updatingstatechange",
        community._mirroredStartedOrUpdatingCommunity.updatingstatechange
    );
    community._mirroredStartedOrUpdatingCommunity.community.on("statechange", community._mirroredStartedOrUpdatingCommunity.statechange);
    community._mirroredStartedOrUpdatingCommunity.community.on("error", community._mirroredStartedOrUpdatingCommunity.error);
    community._mirroredStartedOrUpdatingCommunity.community.on(
        "challengerequest",
        community._mirroredStartedOrUpdatingCommunity.challengerequest
    );
    community._mirroredStartedOrUpdatingCommunity.community.on(
        "challengeverification",
        community._mirroredStartedOrUpdatingCommunity.challengeverification
    );
    community._mirroredStartedOrUpdatingCommunity.community.on(
        "challengeanswer",
        community._mirroredStartedOrUpdatingCommunity.challengeanswer
    );
    community._mirroredStartedOrUpdatingCommunity.community.on("challenge", community._mirroredStartedOrUpdatingCommunity.challenge);

    const clientKeys = keys(community.clients);
    for (const clientType of clientKeys)
        if (community.clients[clientType])
            for (const clientUrl of Object.keys(community.clients[clientType]))
                if (clientUrl in community._mirroredStartedOrUpdatingCommunity.community.clients[clientType])
                    community.clients[clientType][clientUrl].mirror(
                        community._mirroredStartedOrUpdatingCommunity.community.clients[clientType][clientUrl]
                    );
    if (startedCommunity.updateCid)
        await community.initInternalCommunityAfterFirstUpdateNoMerge(startedCommunity.toJSONInternalAfterFirstUpdate());
    else await community.initInternalCommunityBeforeFirstUpdateNoMerge(startedCommunity.toJSONInternalBeforeFirstUpdate());
    community.anchorRecordSequence = startedCommunity.anchorRecordSequence; // cleared by the NoMerge call above, see updateListener
    community.emit("update", community);
}

export async function cleanUpMirroredStartedOrUpdatingCommunity(community: LocalCommunity) {
    if (!community._mirroredStartedOrUpdatingCommunity) return;
    community._mirroredStartedOrUpdatingCommunity.community.removeListener("update", community._mirroredStartedOrUpdatingCommunity.update);
    community._mirroredStartedOrUpdatingCommunity.community.removeListener(
        "updatingstatechange",
        community._mirroredStartedOrUpdatingCommunity.updatingstatechange
    );

    community._mirroredStartedOrUpdatingCommunity.community.removeListener(
        "startedstatechange",
        community._mirroredStartedOrUpdatingCommunity.startedstatechange
    );
    community._mirroredStartedOrUpdatingCommunity.community.removeListener(
        "statechange",
        community._mirroredStartedOrUpdatingCommunity.statechange
    );
    community._mirroredStartedOrUpdatingCommunity.community.removeListener("error", community._mirroredStartedOrUpdatingCommunity.error);
    community._mirroredStartedOrUpdatingCommunity.community.removeListener(
        "challengerequest",
        community._mirroredStartedOrUpdatingCommunity.challengerequest
    );
    community._mirroredStartedOrUpdatingCommunity.community.removeListener(
        "challengeverification",
        community._mirroredStartedOrUpdatingCommunity.challengeverification
    );
    community._mirroredStartedOrUpdatingCommunity.community.removeListener(
        "challengeanswer",
        community._mirroredStartedOrUpdatingCommunity.challengeanswer
    );
    community._mirroredStartedOrUpdatingCommunity.community.removeListener(
        "challenge",
        community._mirroredStartedOrUpdatingCommunity.challenge
    );

    const clientKeys = keys(community.clients);

    for (const clientType of clientKeys)
        if (community.clients[clientType])
            for (const clientUrl of Object.keys(community.clients[clientType])) community.clients[clientType][clientUrl].unmirror();

    community._mirroredStartedOrUpdatingCommunity = undefined;
}

export async function updateOnce(community: LocalCommunity) {
    const log = community._log;
    await community.initDbHandlerIfNeeded();
    await community._updateStartedValue();
    const startedCommunity = <LocalCommunity | undefined>(
        (findStartedCommunity(community._pkc, { publicKey: community.publicKey, name: community.name }) ||
            findProcessStartedCommunity(community))
    );
    if (community._mirroredStartedOrUpdatingCommunity)
        return; // we're already mirroring a started or updating community
    else if (startedCommunity) {
        // let's mirror the started community in this process
        await initMirroringStartedOrUpdatingCommunity(community, startedCommunity);
        untrackUpdatingCommunity(community._pkc, community);
        return;
    } else {
        const updatingCommunity = findUpdatingCommunity(community._pkc, { publicKey: community.publicKey, name: community.name });
        if (updatingCommunity instanceof LocalCommunity && updatingCommunity !== community) {
            // different instance is updating, let's mirror it
            await initMirroringStartedOrUpdatingCommunity(community, updatingCommunity as LocalCommunity);
            return;
        }
        // this community is not started or updated anywhere, but maybe another process will call edit() on it
        trackUpdatingCommunity(community._pkc, community);
        const oldUpdateId = clone(community._internalStateUpdateId);
        await updateInstancePropsWithStartedCommunityOrDb(community); // will update this instance props with DB
        if (community._internalStateUpdateId !== oldUpdateId) {
            log(
                `_updateOnce: Local Community (${community.address}) received a new update from db with updatedAt (${community.updatedAt}). Will emit an update event`
            );

            community._changeStateEmitEventEmitStateChangeEvent({
                event: { name: "update", args: [community] },
                newUpdatingState: "succeeded"
            });
        }
    }
}

export async function updateLoop(community: LocalCommunity) {
    const log = community._log;
    while (community.state === "updating" && !community._stopHasBeenCalled) {
        try {
            await updateOnce(community);
        } catch (e) {
            log.error("_updateLoop: Error in update loop", e);
            community.emit("error", e as PKCError | Error);
        } finally {
            // Re-read the update-loop signal each iteration; sleepUntilTimeoutOrAbort detaches its abort
            // listener on both outcomes so it never leaks on the long-lived signal (see issue #146).
            await sleepUntilTimeoutOrAbort(community._pkc.updateInterval, community._updateLoopAbortController?.signal);
        }
    }
}

export async function update(community: LocalCommunity) {
    // a start() that is running or waiting for its turn has not entered the started state yet
    if (community.state === "started" || community._operations.has("start"))
        throw new PKCError("ERR_COMMUNITY_ALREADY_STARTED", { address: community.address });
    // It would load, and then follow, a DB that the delete() has moved away. Asked before the next line: a community
    // that is updating already is about to be deleted too, and its caller is told so
    if (community._operations.has("delete")) throw new PKCError("ERR_COMMUNITY_IS_BEING_DELETED", { address: community.address });
    if (community.state === "updating" || community._operations.has("update")) return;
    await community._operations.run("update", () => updateWithinOperation(community));
}

async function updateWithinOperation(community: LocalCommunity) {
    // What the operations that ran before this one left
    if (community.state === "started") throw new PKCError("ERR_COMMUNITY_ALREADY_STARTED", { address: community.address });
    if (community.state === "updating") return;
    // In the queue before the "updating" statechange, so a stop() that a listener of it calls waits for the first load
    // below, and finds the instance in the updating registry it has to leave
    community._stopHasBeenCalled = false;
    community._setState("updating");
    try {
        await updateOnce(community);
    } catch (e) {
        community.emit("error", e as PKCError | Error);
    }
    community._updateLoopAbortController = new AbortController();
    community._updateLoopPromise = updateLoop(community);
}

export async function stop(community: LocalCommunity) {
    // Set before this stop() takes its place in the queue, so the publish or update loop that a start() or update() ahead
    // of it launches ends at its first check. The publish loop of a running community is not woken here: it goes on
    // while an edit is pending, and an edit() ahead of this stop() is pending only once it has stored itself. Woken
    // before that, the loop ended without publishing the edit.
    const isStartingOrUpdating = () => community._operations.has("start") || community._operations.has("update");
    // A stop() of a community that is neither running nor about to run has nothing to stop: it takes its turn and that
    // is all, so stop() followed by start() leaves the community started
    const hadSomethingToStop = community.state !== "stopped" || isStartingOrUpdating();
    community._stopHasBeenCalled = true;
    // A start() or update() called while this stop() waited for its turn runs after it, so one turn does not stop it: a
    // "stopped" listener calls start() during the teardown of the failed start() this stop() was waiting for. The
    // caller asked for the community to be stopped, so this stop() takes another turn, behind that start(), until no
    // start() came in while it waited. A start() called once a turn is running is not stopped: it was called after
    // the stop, as a restart is.
    let startedWhileWaiting: boolean;
    do {
        startedWhileWaiting = false;
        await community._operations.run("stop", async () => {
            startedWhileWaiting = hadSomethingToStop && isStartingOrUpdating();
            await stopWithinOperation(community);
        });
    } while (startedWhileWaiting);
}

// The operations called before this stop have run by now. A start() or update() is done setting up, so this tears down
// what it set up. An edit() is stored and on the instance, so the teardown, which closes the DB connection, does not
// close it under the edit. An earlier stop() is done, so two teardowns never release the start lock and close the DB
// at the same time.
export async function stopWithinOperation(
    community: LocalCommunity,
    exchangeEndReason: ChallengeExchangeEndReason = "ERR_COMMUNITY_STOPPED_DURING_CHALLENGE_EXCHANGE"
) {
    community._stopHasBeenCalled = true; // a start() or update() that ran before this stop cleared it
    // The publish loop sleeps between cycles and has to see _stopHasBeenCalled now
    community._wakePublishLoop?.();
    await stopCommunity(community, exchangeEndReason);
}

// The names this community publishes through kubo: its own, and its anchor's when it is delegated.
async function cancelIpnsPubsubSubscriptionsOfCommunity(community: LocalCommunity) {
    await cancelKuboIpnsPubsubSubscriptions({
        kuboRpcClient: community._clientsManager.getDefaultKuboRpcClient(),
        ipnsNames: [community.signer?.address, community.anchor?.publicKey],
        log: community._log
    });
}

async function stopCommunity(community: LocalCommunity, exchangeEndReason: ChallengeExchangeEndReason) {
    const log = community._log;
    if (community._updateLoopAbortController) {
        community._updateLoopAbortController.abort();
    }
    community.posts._stop();

    if (community.state === "started") {
        log("stop: Stopping running community", community.address);
        // Nothing is left to decide the challenge exchanges that are still running, so each is failed with a
        // verification that says the community was stopped (issue #656): its author would otherwise hear nothing and
        // wait out their timeout. From here on no exchange begins either: a request that was still being validated, or
        // that arrives before the unsubscribe below, is failed the same way when it gets to its exchange (see
        // runChallengeExchangeIfNeeded). The flag is set in the turn the exchanges are ended in, so none begins between.
        community._newChallengeExchangesRefusedWith = exchangeEndReason;
        endChallengeExchangesBeingDecided(community, exchangeEndReason);
        // Waited for, so the failed verifications go out while the community is on its challenge topic and its clients
        // are up. Not for longer than a limit, and a verification that fails to publish is logged by its own handler:
        // neither keeps the community up.
        await waitForChallengeRequestsBeingHandled(community);
        // The publish loop ends before the community leaves its challenge topic. After stop() the loop runs one more
        // cycle when an edit is pending, and every cycle makes sure the community is subscribed: a cycle that ran after
        // the unsubscribe joined the topic again, with the handler of this instance, which was stopped a moment later.
        // The next instance of the community to start (over RPC each start() makes one) found the topic subscribed, did
        // not add its own handler, and the community answered no publication from then on.
        if (community._publishLoopPromise) {
            try {
                await community._publishLoopPromise;
            } catch (e) {
                log.error(`stop: Failed to stop community publish loop`, e);
            }
            community._publishLoopPromise = undefined;
        }
        try {
            // Unsubscribe regardless of settings.disablePubsubChallengeExchange — the setting may have
            // been toggled on after we subscribed, and unsubscribing a topic we never joined is a no-op.
            // _subscribedChallengePubsubTopic covers a pubsubTopic that changed since we joined, which
            // the current derivation no longer names.
            const challengeTopics = new Set(
                [communityChallengePubsubTopic(community), community._subscribedChallengePubsubTopic].filter(
                    (topic): topic is string => typeof topic === "string"
                )
            );
            for (const challengeTopic of challengeTopics)
                await community._clientsManager.pubsubUnsubscribe(challengeTopic, community.handleChallengeExchange);
            community._subscribedChallengePubsubTopic = undefined;
        } catch (e) {
            log.error("stop: Failed to unsubscribe from challenge exchange pubsub when stopping community", e);
        }
        // The requests that arrived while the publish loop was ending. Each was failed as it got to its exchange.
        await waitForChallengeRequestsBeingHandled(community);

        // Not when another instance has taken the community over (the publish loop, which has ended by now, found it
        // so): the community's DB and its files in Kubo are that instance's. The record this one holds is older than
        // what that one has stored, and the cids this one thinks stale may be in what that one publishes
        // Asked here too: the loop ends on a stop request without having looked
        const startTakenByAnotherInstance =
            community._startTakenByAnotherInstance || isCommunityStartTakenByAnotherInstance(community, log);
        community._startTakenByAnotherInstance = false;
        if (!startTakenByAnotherInstance) {
            try {
                // Bypass the unpin grace period: this is the process's last chance to unpin, and a
                // community that never starts again would otherwise leak its queued pins forever.
                // The loop has ended, so a pin it made and never named in a stored row or record is left for good
                community._dbHandler.queuePinsLeftUnreferenced();
                await unpinStaleCids(community, { bypassGracePeriod: true });
            } catch (e) {
                log.error("stop: Failed to unpin stale cids and remove mfs paths before stopping", e);
            }

            // Kubo subscribed to the record topic of every name this community published. Released now that nothing
            // publishes them: a stopped community is not served by this node, and the next start() subscribes again
            // with its first publish (issue #602).
            await cancelIpnsPubsubSubscriptionsOfCommunity(community);

            try {
                // built inside the write transaction, so it keeps an edit stored meanwhile (see updateDbInternalState)
                await updateDbInternalState(community, () =>
                    community.updateCid ? community.toJSONInternalAfterFirstUpdate() : community.toJSONInternalBeforeFirstUpdate()
                );
            } catch (e) {
                log.error("stop: Failed to update db internal state before stopping", e);
            }
        }

        try {
            await community._dbHandler.unlockCommunityStart();
        } catch (e) {
            log.error(`stop: Failed to unlock start lock on community (${community.address})`, e);
        }
        const kuboRpcClient = community._clientsManager.getDefaultKuboRpcClient();

        community._setStartedStateWithEmission("stopped");
        untrackStartedCommunity(community._pkc, community);
        processStartedCommunities.untrack(community);
        community._duplicatePublicationAttempts?.clear();
        community._inFlightPublicationExchanges.clear();
        await community._dbHandler.rollbackAllTransactions();
        await community._updateStartedValue();
        community._clientsManager.updateKuboRpcState("stopped", kuboRpcClient.url);
        community._clientsManager.updateKuboRpcPubsubStateIfProviderExists("stopped");
        if (community._dbHandler) community._dbHandler.destoryConnection();
        log(`stop: Stopped the running of local community (${community.address})`);
        community._setState("stopped");
    } else if (community.state === "updating") {
        if (community._updateLoopPromise) {
            await community._updateLoopPromise;
            community._updateLoopPromise = undefined;
        }
        community._updateLoopAbortController = undefined;
        if (community._dbHandler) community._dbHandler.destoryConnection();
        if (community._mirroredStartedOrUpdatingCommunity) await cleanUpMirroredStartedOrUpdatingCommunity(community);
        if (findUpdatingCommunity(community._pkc, { publicKey: community.publicKey, name: community.name }) === community)
            untrackUpdatingCommunity(community._pkc, community);
        community._setUpdatingStateWithEventEmissionIfNewState("stopped");
        log(`stop: Stopped the updating of local community (${community.address})`);
        community._setState("stopped");
    }
}

// How many comments delete() reads, queues and unpins at a time (issue #389). 5,000 cids is a few hundred KB.
export const DELETE_UNPIN_SLICE_SIZE = 5000;

// In the queue from the moment it is called: start(), update() and edit() ask the queue, and refuse while a delete() is
// running or waiting. The delete closes the community's DB connection and moves the DB away. A start() that ran
// meanwhile had the community started on that connection: the close was refused (see DbHandler.destoryConnection), the
// DB went all the same, and the community stayed started on a file that was no longer there. An edit() that ran after
// the delete opened a new DB for a community that was gone.
export async function deleteCommunity(community: LocalCommunity) {
    await community._operations.run("delete", () => deleteCommunityWithinOperation(community));
}

async function deleteCommunityWithinOperation(community: LocalCommunity) {
    const log = community._log;
    // A start() or update() called before this delete has set the instance up by now, so it is stopped below
    log.trace(`delete: Attempting to stop the community (${community.address}) before deleting, if needed`);

    const startedCommunity = <LocalCommunity | undefined>(
        (findStartedCommunity(community._pkc, { publicKey: community.publicKey, name: community.name }) ||
            findProcessStartedCommunity(community))
    );
    if (startedCommunity && startedCommunity !== community) {
        await startedCommunity.delete(); // another instance: the delete takes its turn in that instance's queue
        await stopWithinOperation(community);
        return;
    }

    if (community.state === "updating" || community.state === "started") await stopWithinOperation(community);

    // Nobody may start an export of a community that goes away, and the DB can't be moved while one copies it. The
    // backups made before stay on disk
    const exportsState = exportsStateOf(community);
    const exportsDeletion = exportsState?.beginDeletion();
    let deleted = false;
    try {
        await exportsState?.cancelRunning({ code: "ERR_EXPORT_COMMUNITY_DELETED", message: messages.ERR_EXPORT_COMMUNITY_DELETED });
        await deleteStoppedCommunity(community);
        deleted = true;
    } finally {
        exportsDeletion?.end({ deleted });
    }
}

async function deleteStoppedCommunity(community: LocalCommunity) {
    const log = community._log;
    const kuboClient = community._clientsManager.getDefaultKuboRpcClient();
    if (!kuboClient) throw Error("Ipfs client is not defined");

    if (typeof community.signer?.ipnsKeyName === "string")
        // Key may not exist on ipfs node
        try {
            await kuboClient._client.key.rm(community.signer.ipnsKeyName);
        } catch (e) {
            log.error("delete: Failed to delete ipns key", community.signer.ipnsKeyName, e);
        }
    // Also for a community that was not started here: the stop() above cancels only what this instance published, and
    // a resolve of the name since (a follower on this node) subscribes kubo to it again. key.rm does not unsubscribe.
    await cancelIpnsPubsubSubscriptionsOfCommunity(community);

    try {
        await removeMfsFilesSafely({ kuboRpcClient: kuboClient, paths: ["/" + community.address], log });
    } catch (e) {
        log.error("delete: Failed to delete community mfs folder", "/" + community.address, e);
    }
    // sceneario 1: we call delete() on a community that is not started or updating
    // scenario 2: we call delete() on a community that is updating
    // scenario 3: we call delete() on a community that is started
    // scenario 4: we call delete() on a community that is not started, but the same community is started in pkc._startedCommunities[address]

    // The posts pages of the last record, from what the community recorded when it published them
    // (_postsAllPageCids, the same list the publish cycle unpins superseded pages from) plus the first
    // page of each sort the record names. Not by walking the pages: following the nextCid chains means
    // fetching and parsing every page of the board, 9.4 GB of JSON for a million comments, which ran the
    // heap out before a single comment was unpinned (issue #389). The walk stays only for a board whose
    // internal state predates the recorded list.
    const lastPosts = community.raw?.communityIpfs?.posts;
    const cidsOfTheRecord: string[] = [];
    if (community._postsAllPageCids)
        cidsOfTheRecord.push(...Object.values(community._postsAllPageCids).flat(), ...Object.values(lastPosts?.pageCids ?? {}));
    else if (lastPosts) {
        // Walked before the database is touched, into this list: the fallback below unpins it when the database
        // refuses writes, and the walk does not need the database
        cidsOfTheRecord.push(...Object.values(lastPosts.pageCids ?? {}));
        try {
            cidsOfTheRecord.push(
                ...(await iterateOverPageCidsToFindAllCids({ pages: lastPosts, clientManager: community._clientsManager }))
            );
        } catch (e) {
            log.error("delete: Failed to walk the pages of community.posts to find the cids to unpin", e);
        }
    }
    if (community.ipnsPubsubTopicRoutingCid) cidsOfTheRecord.push(community.ipnsPubsubTopicRoutingCid);
    // A delegated community also pins its anchor's topic block (providePubsubTopicRoutingCidsIfNeeded)
    const anchorTopic = anchorIpnsPubsubTopic(community);
    if (anchorTopic) cidsOfTheRecord.push(pubsubTopicToDhtKey(anchorTopic));
    // pubsubTopicRoutingCid only reflects the topic of the last published record, so derive the
    // configured topic's block too: a community whose exchange is disabled (issue #229), or whose topic
    // changed after the last publish, still has that block pinned from when it was being provided.
    const configuredChallengeTopic = communityChallengePubsubTopic(community);
    if (configuredChallengeTopic) cidsOfTheRecord.push(pubsubTopicToDhtKey(configuredChallengeTopic));
    if (community.pubsubTopicRoutingCid) cidsOfTheRecord.push(community.pubsubTopicRoutingCid);
    if (community.updateCid) cidsOfTheRecord.push(community.updateCid);
    if (community.statsCid) cidsOfTheRecord.push(community.statsCid);

    // Every comment and every reply page of the board, unpinned one slice at a time. The grace period is
    // bypassed throughout: the community is being deleted, nothing will ever run a later unpin pass for
    // it. A slice is queued, unpinned and gone before the next one is read, so a board of a million
    // comments costs a slice of memory, not the board (issue #389); a cid whose pin.rm failed stays
    // queued for the next pass and is logged by unpinStaleCids.
    try {
        await community.initDbHandlerIfNeeded();
        await community._dbHandler.initDbIfNeeded();
        community._dbHandler.queuePinsLeftUnreferenced(); // what a cycle pinned and never named goes with the rest
        community._dbHandler.queueCidsForUnpin(cidsOfTheRecord);
        await unpinStaleCids(community, { bypassGracePeriod: true, includeCidsAwaitingPublish: true }); // so the queue never holds more than a slice
        for (const slice of community._dbHandler.iterateCommentCidsAndTheirPageCids(DELETE_UNPIN_SLICE_SIZE)) {
            community._dbHandler.queueCidsForUnpin(slice.flatMap((comment) => [comment.cid, ...comment.allPageCids]));
            await unpinStaleCids(community, { bypassGracePeriod: true, includeCidsAwaitingPublish: true });
        }
    } catch (e) {
        log.error("delete: Failed to unpin the comments of this community before deleting it", e);
        // The queue is in the database that just failed, and nothing unpins through it once the database is moved away.
        // The cids of the last record are known without it, and a database that refuses writes (another connection
        // holding its write lock) can still be read: what it names is unpinned straight through Kubo, a slice at a time.
        const stillPinned: string[] = [];
        try {
            stillPinned.push(...(await unpinCidsWithoutTheQueue(community, cidsOfTheRecord)));
            if (community._dbHandler) {
                stillPinned.push(...(await unpinCidsWithoutTheQueue(community, community._dbHandler.queryEveryUnreferencedPin())));
                for (const slice of community._dbHandler.iterateCommentCidsAndTheirPageCids(DELETE_UNPIN_SLICE_SIZE))
                    stillPinned.push(
                        ...(await unpinCidsWithoutTheQueue(
                            community,
                            slice.flatMap((comment) => [comment.cid, ...comment.allPageCids])
                        ))
                    );
            }
        } catch (unpinError) {
            log.error("delete: Failed to unpin what the community's database names without its queue", unpinError);
        }
        if (stillPinned.length > 0)
            log.error(`delete: Failed to unpin ${stillPinned.length} cids of the community`, stillPinned.slice(0, 100));
    }
    try {
        await unpinStaleCids(community, { bypassGracePeriod: true, includeCidsAwaitingPublish: true });
    } catch (e) {
        log.error("delete: Failed to unpin stale cids before deleting", e);
    }

    try {
        await updateDbInternalState(
            community,
            typeof community.updatedAt === "number"
                ? community.toJSONInternalAfterFirstUpdate()
                : community.toJSONInternalBeforeFirstUpdate()
        );
    } catch (e) {
        log.error("delete: Failed to update db internal state before deleting", e);
    } finally {
        community._dbHandler.destoryConnection();
    }

    await moveCommunityDbToDeletedDirectory(community.address, community._pkc);
    try {
        unregisterLocalCommunity(community._pkc, community.address); // unlist the address now, not when the filesystem watcher fires
    } catch (e) {
        // The community is deleted: its DB has moved. A row that could not be removed (storage.db locked for too long)
        // goes with the filesystem event of the move, or with the next lookup of the address
        log.error(`delete: Failed to remove deleted community (${community.address}) from the communities registry`, e);
    }

    log(`delete: Deleted community (${community.address}) successfully`);
}
