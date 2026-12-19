import { RemoteCommunity } from "./remote-community.js";
import type { RpcRemoteCommunityType, CommunityEvents, CommunityRpcErrorToTransmit } from "./types.js";
import { keys } from "remeda";
import { PKCError } from "../pkc-error.js";
import { parseRpcRemoteCommunityUpdateEventWithPKCErrorIfItFails } from "../schema/schema-util.js";
import { deepMergeRuntimeFields, hideClassPrivateProps } from "../util.js";
import type { PKC } from "../pkc/pkc.js";
import { RpcLocalCommunity } from "./rpc-local-community.js";
import {
    findStartedCommunity,
    refreshTrackedCommunityAliases,
    trackUpdatingCommunity,
    untrackUpdatingCommunity
} from "../pkc/tracked-instance-registry-util.js";

export class RpcRemoteCommunity extends RemoteCommunity {
    protected override _logNamespace(): string {
        return "pkc-js:rpc-remote-community";
    }

    private _updateRpcSubscriptionId?: number = undefined;
    private _rpcUpdateStartup?: Promise<void> = undefined;
    // Bumped by every stop(), so an update() still creating its updating entry, or a communityUpdate subscribe answered
    // after it, can tell its run was cancelled
    private _stopCount = 0;
    private _updatingRpcCommunityInstanceWithListeners?: { community: RpcRemoteCommunity | RpcLocalCommunity } & Pick<
        CommunityEvents,
        | "error"
        | "updatingstatechange"
        | "startedstatechange"
        | "update"
        | "statechange"
        | "challengerequest"
        | "challengeverification"
        | "challengeanswer"
        | "challenge"
    > = undefined; // The pkc._updatingCommunities we're subscribed to

    constructor(pkc: PKC) {
        super(pkc);
        // RemoteCommunity's constructor hid its private fields before the ones above existed, and an enumerable
        // _stopCount would show up in JSON.stringify(community)
        hideClassPrivateProps(this);
    }

    protected _setRpcClientStateWithoutEmission(newState: RemoteCommunity["clients"]["pkcRpcClients"][""]["state"]) {
        const currentRpcUrl = keys(this.clients.pkcRpcClients)[0];
        const currentState = this.clients.pkcRpcClients[currentRpcUrl].state;
        if (newState === currentState) return;
        this.clients.pkcRpcClients[currentRpcUrl].state = newState;
    }

    protected _setRpcClientStateWithEmission(newState: RemoteCommunity["clients"]["pkcRpcClients"][""]["state"]) {
        const currentRpcUrl = keys(this.clients.pkcRpcClients)[0];
        const currentState = this.clients.pkcRpcClients[currentRpcUrl].state;
        if (newState === currentState) return;
        this.clients.pkcRpcClients[currentRpcUrl].state = newState;
        this.clients.pkcRpcClients[currentRpcUrl].emit("statechange", newState);
    }

    override get updatingState(): RemoteCommunity["updatingState"] {
        if (this._updatingRpcCommunityInstanceWithListeners) {
            return this._updatingRpcCommunityInstanceWithListeners.community.updatingState;
        } else return this._updatingState;
    }

    protected _updateRpcClientStateFromUpdatingState(updatingState: RpcRemoteCommunity["updatingState"]) {
        // We're deriving the the rpc state from updating state

        const mapper: Record<RpcRemoteCommunity["updatingState"], RemoteCommunity["clients"]["pkcRpcClients"][0]["state"][]> = {
            failed: ["stopped"],
            "fetching-ipfs": ["fetching-ipfs"],
            "fetching-ipns": ["fetching-ipns"],
            "waiting-retry": ["stopped"],
            "publishing-ipns": ["publishing-ipns"],
            "resolving-name": ["resolving-community-name"],
            stopped: ["stopped"],
            succeeded: ["stopped"]
        };

        const newRpcClientState = mapper[updatingState] || [updatingState]; // There may be a case where the rpc server transmits a new state that is not part of mapper
        newRpcClientState.forEach(this._setRpcClientStateWithEmission.bind(this));
    }

    protected _processUpdateEventFromRpcUpdate(args: any) {
        // This function is to handle "update" event emitted after calling rpcRemoteCommunity.update()
        // It's overidden in rpc-local-community
        const log = this._log;
        let updateRecord: RpcRemoteCommunityType;
        try {
            updateRecord = parseRpcRemoteCommunityUpdateEventWithPKCErrorIfItFails(args.params.result);
        } catch (e) {
            log.error("_processUpdateEventFromRpcUpdate: Failed to parse the schema of remote community sent by rpc", e);
            this.emit("error", <PKCError>e);
            throw e;
        }

        // Key migration: server cleared its state, client should do the same
        if (updateRecord.resetInstance && updateRecord.runtimeFields.newPublicKey) {
            this._clearDataForKeyMigration(updateRecord.runtimeFields.newPublicKey);
            if (typeof updateRecord.runtimeFields.nameResolved === "boolean") this.nameResolved = updateRecord.runtimeFields.nameResolved;
            refreshTrackedCommunityAliases(this._pkc, this);
            this.emit("update", this);
            return;
        }

        // Apply the resolved IPNS chain BEFORE initializing the community record. For a delegated
        // community the content is signed by the terminal (minter) key, so publicKey/address must be
        // derived from ipnsHops[0] (the anchor) inside initCommunityIpfsPropsNoMerge. Merging ipnsHops
        // afterwards (via deepMergeRuntimeFields) would be too late — publicKey would already have been
        // derived from the minter signature and address is immutable once set. See docs/protocol/delegated-ipns.md.
        if (Array.isArray(updateRecord.runtimeFields.ipnsHops)) this._ipnsHops = updateRecord.runtimeFields.ipnsHops;
        this.initCommunityIpfsPropsNoMerge(updateRecord.community!);
        this.updateCid = updateRecord.runtimeFields.updateCid!;
        // updatingState is kept out of the merge (which would write _updatingState silently) and out of
        // runtimeFieldsFromRpc (which mirrors merge too): the server's updatingstatechange notification
        // for this state follows and is dropped as a duplicate, so a silent set loses the event (#364)
        const { updatingState: newUpdatingState, ...runtimeFieldsWithoutUpdatingState } = updateRecord.runtimeFields;
        this.raw.runtimeFieldsFromRpc = runtimeFieldsWithoutUpdatingState;
        deepMergeRuntimeFields(this, runtimeFieldsWithoutUpdatingState);
        // The merge skips undefined, and JSON drops it, so a server whose verdict was cleared (the record
        // dropped or changed its name) sends no nameResolved at all
        if (runtimeFieldsWithoutUpdatingState.nameResolved === undefined) this.nameResolved = undefined;
        // The verdict arrives after the record, and a key-addressed updating instance is findable under its
        // record's name only while that name is proven, so the registry follows the verdict
        refreshTrackedCommunityAliases(this._pkc, this);

        // Emit "update" then updatingstatechange, in the order the non-RPC loop does
        this._changeStateEmitEventEmitStateChangeEvent({
            event: { name: "update", args: [this] },
            newUpdatingState: newUpdatingState || "succeeded"
        });
    }

    private _handleUpdatingStateChangeFromRpcUpdate(args: any) {
        const newUpdatingState: RpcRemoteCommunity["updatingState"] = args.params.result.state; // we're being optimistic that RPC server sent an appropiate updating state string

        this._setUpdatingStateWithEventEmissionIfNewState(newUpdatingState);
        this._updateRpcClientStateFromUpdatingState(newUpdatingState);
    }

    private async _initMirroringUpdatingCommunity(updatingCommunity: RpcRemoteCommunity) {
        if (updatingCommunity === this) return; // avoid mirroring to itself
        this._updatingRpcCommunityInstanceWithListeners = {
            community: updatingCommunity,
            error: (err) => this.emit("error", err),
            updatingstatechange: (updatingState) => this._setUpdatingStateWithEventEmissionIfNewState.bind(this)(updatingState),
            update: (updatingCommunity) => {
                if (updatingCommunity.raw.communityIpfs && updatingCommunity.updateCid) {
                    const nameMismatch = this._findRecordNameMismatch(updatingCommunity.raw.communityIpfs);
                    if (nameMismatch) return this._refuseRecordWithMismatchedName(nameMismatch, updatingCommunity.raw.communityIpfs);
                }
                const keyChanged = updatingCommunity.publicKey && updatingCommunity.publicKey !== this.publicKey;
                const nameResolvedBeforeMirror = this.nameResolved;
                const nameBeforeMirror = this.name;
                if (!updatingCommunity.raw.communityIpfs || !updatingCommunity.updateCid) {
                    if (updatingCommunity.publicKey) this._clearDataForKeyMigration(updatingCommunity.publicKey);
                } else {
                    // Mirror the resolved IPNS chain before initializing the record so publicKey/address
                    // anchor to ipnsHops[0] rather than the minter signature. See docs/protocol/delegated-ipns.md.
                    if (Array.isArray(updatingCommunity.ipnsHops)) this._ipnsHops = updatingCommunity.ipnsHops;
                    this.initCommunityIpfsPropsNoMerge(updatingCommunity.raw.communityIpfs);
                    this.updateCid = updatingCommunity.updateCid;
                    if (updatingCommunity.raw.runtimeFieldsFromRpc)
                        deepMergeRuntimeFields(this, updatingCommunity.raw.runtimeFieldsFromRpc);
                }
                this._adoptMirroredNameResolved(updatingCommunity, nameResolvedBeforeMirror, nameBeforeMirror);
                // Only emit when there's actual data or a key migration — avoid spurious updates for empty subs
                if ((updatingCommunity.raw.communityIpfs && updatingCommunity.updateCid) || keyChanged) {
                    this.emit("update", this);
                }
            },
            statechange: async (newState) => {
                if (newState === "stopped" && this.state !== "stopped")
                    // pkc._updatingCommunities[address].stop() has been called, we need to clean up the subscription
                    // or pkc._startedCommunities[address].stop has been called
                    await this.stop();
            },
            challengerequest: (challengeRequest) => this.emit("challengerequest", challengeRequest),
            challengeverification: (challengeVerification) => this.emit("challengeverification", challengeVerification),
            challengeanswer: (challengeAnswer) => this.emit("challengeanswer", challengeAnswer),
            challenge: (challenge) => this.emit("challenge", challenge),
            startedstatechange: (startedState) => this._setStartedStateWithEmission.bind(this)(startedState)
        };

        this._updatingRpcCommunityInstanceWithListeners.community.on("update", this._updatingRpcCommunityInstanceWithListeners.update);
        this._updatingRpcCommunityInstanceWithListeners.community.on(
            "updatingstatechange",
            this._updatingRpcCommunityInstanceWithListeners.updatingstatechange
        );
        this._updatingRpcCommunityInstanceWithListeners.community.on("error", this._updatingRpcCommunityInstanceWithListeners.error);
        this._updatingRpcCommunityInstanceWithListeners.community.on(
            "statechange",
            this._updatingRpcCommunityInstanceWithListeners.statechange
        );
        this._updatingRpcCommunityInstanceWithListeners.community.on(
            "challengerequest",
            this._updatingRpcCommunityInstanceWithListeners.challengerequest
        );
        this._updatingRpcCommunityInstanceWithListeners.community.on(
            "challengeverification",
            this._updatingRpcCommunityInstanceWithListeners.challengeverification
        );
        this._updatingRpcCommunityInstanceWithListeners.community.on(
            "challengeanswer",
            this._updatingRpcCommunityInstanceWithListeners.challengeanswer
        );
        this._updatingRpcCommunityInstanceWithListeners.community.on(
            "challenge",
            this._updatingRpcCommunityInstanceWithListeners.challenge
        );
        this._updatingRpcCommunityInstanceWithListeners.community.on(
            "startedstatechange",
            this._updatingRpcCommunityInstanceWithListeners.startedstatechange
        );

        const stopCount = this._stopCount;
        if (!this._mirrorCommunityClients(updatingCommunity, () => this._stopCount !== stopCount)) return;
        if (updatingCommunity.raw.communityIpfs && updatingCommunity.updateCid) {
            const nameMismatch = this._findRecordNameMismatch(updatingCommunity.raw.communityIpfs);
            if (nameMismatch) {
                this._refuseRecordWithMismatchedName(nameMismatch, updatingCommunity.raw.communityIpfs);
                return;
            }
        }
        const nameResolvedBeforeMirror = this.nameResolved;
        const nameBeforeMirror = this.name;
        if (!updatingCommunity.raw.communityIpfs || !updatingCommunity.updateCid) {
            if (updatingCommunity.publicKey) this._clearDataForKeyMigration(updatingCommunity.publicKey);
        } else {
            // Mirror the resolved IPNS chain before initializing the record so publicKey/address
            // anchor to ipnsHops[0] rather than the minter signature. See docs/protocol/delegated-ipns.md.
            if (Array.isArray(updatingCommunity.ipnsHops)) this._ipnsHops = updatingCommunity.ipnsHops;
            this.initCommunityIpfsPropsNoMerge(updatingCommunity.raw.communityIpfs);
            this.updateCid = updatingCommunity.updateCid;
            if (updatingCommunity.raw.runtimeFieldsFromRpc) deepMergeRuntimeFields(this, updatingCommunity.raw.runtimeFieldsFromRpc);
        }
        this._adoptMirroredNameResolved(updatingCommunity, nameResolvedBeforeMirror, nameBeforeMirror);
        if (updatingCommunity.raw.communityIpfs || updatingCommunity.updateCid) {
            this.emit("update", this);
        }
    }

    protected _handleRpcErrorEvent(args: any) {
        const error: CommunityRpcErrorToTransmit = args.params.result;
        // startedstatechange stays silent here: _handleRpcStartedStateChangeEvent re-emits the server's
        // notification even when the state already matches
        if (error.details?.newStartedState) this._setStartedStateNoEmission(error.details.newStartedState);
        if ("code" in error && error.code === "ERR_COMMUNITY_NAME_RESOLVES_TO_DIFFERENT_PUBLIC_KEY" && error.details?.newPublicKey) {
            this._clearDataForKeyMigration(error.details.newPublicKey);
            this.nameResolved = true;
            refreshTrackedCommunityAliases(this._pkc, this);
            this.emit("update", this);
        }
        // Emit "error" then updatingstatechange, like the non-RPC loop; the server's notification for
        // this state follows and is dropped as a duplicate (#364)
        this._changeStateEmitEventEmitStateChangeEvent({
            event: { name: "error", args: [error] },
            newUpdatingState: error.details?.newUpdatingState
        });
    }

    async _initRpcUpdateSubscription() {
        const log = this._log;
        // stop() has no subscription id to unsubscribe until the response arrives, so a stop() in the meantime
        // only bumps this count, and the response below is the run's to end. Read before the state change: a
        // statechange listener can call stop() while "updating" is being announced
        const stopCountAtSubscribe = this._stopCount;
        const stoppedWhileSubscribing = () => this._stopCount !== stopCountAtSubscribe;
        this._setState("updating");
        if (stoppedWhileSubscribing()) return;
        let subscriptionId: number;
        try {
            // The identity this instance was asked for, not the name its last record claimed: a loader by
            // public key must not turn into a loader by name when it re-subscribes
            ({ subscriptionId } = await this._pkc._pkcRpcClient!.communityUpdateSubscribe({
                name: this._requestedName(),
                publicKey: this.publicKey
            }));
        } catch (e) {
            log.error("_initRpcUpdateSubscription: Failed to receive communityUpdate from RPC due to error", e);
            // stop() already set the states of the cancelled run, and the instance may be on a new run by now
            if (stoppedWhileSubscribing()) return;
            // The stopped event detaches every mirror. Remove the failed entry first so a
            // retry from a listener cannot join it and end up without a subscription.
            untrackUpdatingCommunity(this._pkc, this);
            this._setState("stopped");
            this._setUpdatingStateWithEventEmissionIfNewState("failed");
            throw e;
        }
        if (stoppedWhileSubscribing()) {
            // Otherwise the server keeps the subscription, the client re-issues it on every reconnect, and a stopped
            // instance that no later stop() reaches receives its updates
            log("stop() was called while subscribing, unsubscribing the new subscription", subscriptionId);
            await this._pkc._pkcRpcClient!.unsubscribe(subscriptionId).catch((e) => {
                log.error("Failed to unsubscribe a communityUpdate subscription answered after stop()", e);
            });
            return;
        }
        this._updateRpcSubscriptionId = subscriptionId;
        // Deferred so a listener attached synchronously after `await update()` resolves still
        // receives events the server emitted at subscribe time (#299); see
        // attachSubscriptionHandlersDeferred for the mechanism
        this._pkc._pkcRpcClient!.attachSubscriptionHandlersDeferred({
            subscriptionId,
            isStale: () => this._updateRpcSubscriptionId !== subscriptionId,
            attach: (subscription) =>
                subscription
                    .on("update", this._processUpdateEventFromRpcUpdate.bind(this))
                    .on("updatingstatechange", this._handleUpdatingStateChangeFromRpcUpdate.bind(this))
                    .on("error", this._handleRpcErrorEvent.bind(this)),
            // Pre-deferral a replay throw rejected update(); the helper contains it (log, surface
            // as an "error" event, stop) so the community does not stay "updating" with a
            // half-initialized subscription
            replayErrorContainment: {
                entityName: "community",
                log,
                emitError: (error) => this.emit("error", error),
                stop: () => this.stop()
            }
        });
    }

    async _createAndSubscribeToNewUpdatingCommunity(updatingCommunity?: RpcRemoteCommunity) {
        const log = this._log;
        const stopCountBeforeCreate = this._stopCount;
        const updatingSub =
            updatingCommunity ||
            ((await this._pkc.createCommunity({
                name: this._requestedName(),
                publicKey: this.publicKey
            })) as RpcRemoteCommunity);
        // A stop() while the entry was being created had nothing to undo yet. Tracking, mirroring and subscribing now
        // would leave a server subscription and a mirroring instance that no later stop() reaches
        if (this._stopCount !== stopCountBeforeCreate) {
            log("stop() was called while creating the updating entry, not subscribing", this.address);
            return;
        }
        if (this._pkc.destroyed) throw new PKCError("ERR_PKC_IS_DESTROYED");
        if (updatingSub !== this) {
            const concurrent = this._findUpdatingCommunity() as RpcRemoteCommunity | undefined;
            if (concurrent && concurrent.publicKey === this.publicKey && this._sharesRequestedIdentityWith(concurrent))
                return this._subscribeOrMirror(concurrent);
        }
        trackUpdatingCommunity(this._pkc, updatingSub, { snapshotOnly: updatingSub === this });
        log("_createNewUpdatingCommunity: Creating a new entry for this._pkc._updatingCommunities", this.address);

        // The owner and every mirror that joins during the subscribe round trip must all see
        // the result of that same subscribe, including a rejection. Never await before attaching.
        const startup = this._mirrorAndSubscribe(updatingSub);
        updatingSub._rpcUpdateStartup = startup;
        try {
            await startup;
        } finally {
            if (updatingSub._rpcUpdateStartup === startup) updatingSub._rpcUpdateStartup = undefined;
        }
    }

    private async _mirrorAndSubscribe(updatingSub: RpcRemoteCommunity) {
        if (updatingSub !== this) {
            await this._initMirroringUpdatingCommunity(updatingSub);
            // The creating mirror may have stopped before the subscribe. A concurrent mirror
            // still needs the subscription, and its own stop() will end it.
            if (updatingSub._numOfListenersForUpdatingInstance === 0) {
                untrackUpdatingCommunity(this._pkc, updatingSub);
                return;
            }
        }
        await updatingSub._initRpcUpdateSubscription();
    }

    private async _subscribeOrMirror(existingSub: RpcRemoteCommunity) {
        // The server checks records against the requested name. An incompatible loader must
        // keep its own subscription and leave the existing entry's aliases alone.
        if (existingSub === this || !this._sharesRequestedIdentityWith(existingSub)) return this._initRpcUpdateSubscription();
        const startup = existingSub._rpcUpdateStartup;
        await this._initMirroringUpdatingCommunity(existingSub);
        if (startup) await startup;
    }

    private _sharesRequestedIdentityWith(other: RpcRemoteCommunity): boolean {
        const ownName = this._requestedName();
        const otherName = other._requestedName();
        if (ownName === undefined || otherName === undefined) return ownName === otherName;
        return ownName === otherName;
    }

    override async update() {
        if (this.state === "started") throw new PKCError("ERR_COMMUNITY_ALREADY_STARTED", { address: this.address });
        if (this.state !== "stopped") return; // No need to do anything if community is already updating
        // A statechange listener can call stop() while "updating" is being announced. That stop() has nothing to undo
        // yet, so this run must end here instead of creating, tracking and subscribing an entry for a stopped instance
        const stopCountBeforeAnnouncing = this._stopCount;
        this._setState("updating");
        if (this._stopCount !== stopCountBeforeAnnouncing) return;
        try {
            const existingSub = this._findUpdatingCommunity() as RpcRemoteCommunity | undefined;
            if (existingSub) await this._subscribeOrMirror(existingSub);
            else {
                const startedSub = findStartedCommunity(this._pkc, this._registryLookup());
                if (startedSub) await this._initMirroringUpdatingCommunity(startedSub as RpcLocalCommunity);
                else {
                    // creating a new entry in pkc._updatingCommunities
                    // poll updates from RPC
                    await this._createAndSubscribeToNewUpdatingCommunity();
                }
            }
        } catch (e) {
            if (this._stopCount === stopCountBeforeAnnouncing) await this.stop();
            throw e;
        }
    }

    private async _cleanupMirroringUpdatingCommunity() {
        if (!this._updatingRpcCommunityInstanceWithListeners)
            throw Error("rpcRemoteCommunity.state is updating but no mirroring updating community");
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "update",
            this._updatingRpcCommunityInstanceWithListeners.update
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "updatingstatechange",
            this._updatingRpcCommunityInstanceWithListeners.updatingstatechange
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "error",
            this._updatingRpcCommunityInstanceWithListeners.error
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "statechange",
            this._updatingRpcCommunityInstanceWithListeners.statechange
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "challengerequest",
            this._updatingRpcCommunityInstanceWithListeners.challengerequest
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "challengeverification",
            this._updatingRpcCommunityInstanceWithListeners.challengeverification
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "challengeanswer",
            this._updatingRpcCommunityInstanceWithListeners.challengeanswer
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "challenge",
            this._updatingRpcCommunityInstanceWithListeners.challenge
        );
        this._updatingRpcCommunityInstanceWithListeners.community.removeListener(
            "startedstatechange",
            this._updatingRpcCommunityInstanceWithListeners.startedstatechange
        );
        const clientKeys = keys(this.clients);

        for (const clientType of clientKeys)
            if (this.clients[clientType])
                for (const clientUrl of Object.keys(this.clients[clientType])) this.clients[clientType][clientUrl].unmirror();
        this._updatingRpcCommunityInstanceWithListeners.community._numOfListenersForUpdatingInstance--;

        if (
            this._updatingRpcCommunityInstanceWithListeners.community._numOfListenersForUpdatingInstance === 0 &&
            this._updatingRpcCommunityInstanceWithListeners.community.state === "updating"
        ) {
            const log = this._log;
            log(
                "_cleanupMirroringUpdatingCommunity: Cleaning up pkc._updatingCommunities",
                this.address,
                "There are no communities using it for updates"
            );
            // Untrack before stop() to prevent findUpdatingCommunity from returning a dying entry
            // during the async stop window (stop() awaits RPC unsubscribe)
            untrackUpdatingCommunity(this._pkc, this._updatingRpcCommunityInstanceWithListeners.community);
            await this._updatingRpcCommunityInstanceWithListeners.community.stop();
        }
        this._updatingRpcCommunityInstanceWithListeners = undefined;
    }

    override async stop() {
        const log = this._log;
        if (this.state === "stopped") return;
        this._stopCount++;
        // The next update() is a new run whose listeners have not been told about any refused record
        this._lastRefusedRecordUpdatedAt = undefined;

        if (this._updatingRpcCommunityInstanceWithListeners) {
            await this._cleanupMirroringUpdatingCommunity();
        } else {
            if (this._updateRpcSubscriptionId) {
                // Clear the id synchronously, before the awaited unsubscribe round trip, so the
                // deferred attach-and-replay timer from _initRpcUpdateSubscription (#299) sees the
                // stop immediately. Clearing it after the await left a window where the timer fired
                // mid-stop and replayed buffered events into a stopping community
                const subscriptionId = this._updateRpcSubscriptionId;
                this._updateRpcSubscriptionId = undefined;
                try {
                    await this._pkc._pkcRpcClient!.unsubscribe(subscriptionId);
                } catch (e) {
                    log.error("stop: Failed to unsubscribe from communityUpdate", e);
                }
                log.trace(`stop: Stopped the update of remote community (${this.address}) via RPC`);
            }
            // Untracked even without a subscription id. _createAndSubscribeToNewUpdatingCommunity
            // tracks the instance BEFORE _initRpcUpdateSubscription assigns that id, so a subscribe
            // that fails or is cancelled used to leave a stopped instance sitting in
            // _updatingCommunities for findUpdatingCommunity to hand out (issue #277). untrack() is
            // identity-keyed and a no-op for an instance that was never tracked.
            untrackUpdatingCommunity(this._pkc, this);
        }
        this._setRpcClientStateWithEmission("stopped");
        this._setUpdatingStateWithEventEmissionIfNewState("stopped");
        this._setState("stopped");
        this._setStartedStateWithEmission("stopped");
        this.posts._stop();
    }
}
