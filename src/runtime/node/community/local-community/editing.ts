import fs from "node:fs";
import type { Logger } from "@pkcprotocol/pkc-logger";
import path from "node:path";
import { clone, isEmpty, keys, omit, omitBy, pick } from "remeda";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import { sha256 } from "js-sha256";
import { isStringDomain } from "../../../../util.js";
import { findNameNormalizationProblem } from "../../../../name-normalization.js";
import { PKCError } from "../../../../pkc-error.js";
import { parseCommunityEditOptionsSchemaWithPKCErrorIfItFails } from "../../../../schema/schema-util.js";
import { findStartedCommunity, trackStartedCommunity } from "../../../../pkc/tracked-instance-registry-util.js";
import { getCommunityChallengeFromCommunityChallengeSettings } from "../challenges/index.js";
import { buildChallengeValidationCommunity, throwIfChallengeSettingsAreInvalid } from "../challenges/validate-challenge-settings.js";
import { settingsWithExplicitModQueueVisibility } from "./private-mod-queue.js";
import { derivePublicPageSorts, lookupPageSortFactories, resolvePageSortsOrThrow, type ResolvedPageSorts } from "../page-sorts/index.js";
import type {
    CommunityEditOptions,
    CommunityIpfsType,
    InternalCommunityRecordAfterFirstUpdateType,
    PageSortFileFactoryInput,
    ParsedCommunityEditOptions
} from "../../../../community/types.js";
import type { LocalCommunity } from "../local-community.js";
import { isDefaultChallengeStructure } from "./defaults.js";
import { findProcessStartedCommunity, processStartedCommunities, syncProcessStartedCommunity } from "./registry.js";
import { updateDbInternalState, updateInstancePropsWithStartedCommunityOrDb } from "./db-state.js";
import { endChallengeExchangesBeingDecided } from "./exchange-end.js";
import { setResolvedPageSorts } from "./registry-sync.js";
import { communityIdentityPublicKey } from "./identity.js";
import { removeFileRetryingWhileBusy } from "../../util.js";
import { getCommunitiesRegistry } from "../communities-registry.js";
import { findCommunitiesEntry } from "../../../../community/communities-entry-util.js";

export async function movePostUpdatesFolderToNewAddress(community: LocalCommunity, oldAddress: string, newAddress: string) {
    const log = community._log;
    const kuboRpc = community._clientsManager.getDefaultKuboRpcClient();
    try {
        await kuboRpc._client.files.mv(`/${oldAddress}`, `/${newAddress}`); // Could throw
    } catch (e) {
        if (e instanceof Error && e.message !== "file does not exist") {
            log.error("_movePostUpdatesFolderToNewAddress: Failed to move directory of post updates in MFS", community.address, e);
            throw e; // A critical error
        }
    }
}

export async function parseRolesToEdit(
    community: LocalCommunity,
    newRawRoles: NonNullable<CommunityEditOptions["roles"]>
): Promise<NonNullable<InternalCommunityRecordAfterFirstUpdateType["roles"]>> {
    for (const [roleAddress, roleValue] of Object.entries(newRawRoles)) {
        if (roleValue === undefined || roleValue === null) continue; // skip removals
        // A role is matched to an author by the exact name the author published, and a published name is only
        // accepted in normalized form (ERR_AUTHOR_NAME_NOT_NORMALIZED), so this entry could not match anybody.
        // Before the resolve, which costs a network round trip. Issues #636, #673.
        const roleNameProblem = findNameNormalizationProblem({ name: roleAddress, nameResolvers: community._pkc.nameResolvers });
        if (roleNameProblem) throw new PKCError("ERR_ROLE_ADDRESS_NAME_NOT_NORMALIZED", { roleAddress, ...roleNameProblem });
        // Use community._clientsManager (not community._pkc) so nameResolver state changes emit on the community's clients
        if (isStringDomain(roleAddress)) {
            let resolved: string | null;
            // Kept so the owner learns which of the four things went wrong. The code stays
            // ERR_ROLE_ADDRESS_NAME_COULD_NOT_BE_RESOLVED, which is already the right classification for an
            // owner-facing edit; what was missing is the cause, not the classification. Issue #353.
            let resolveError: unknown;
            try {
                ({ resolvedAuthorName: resolved } = await community._clientsManager.resolveAuthorNameIfNeeded({
                    authorName: roleAddress,
                    abortSignal: AbortSignal.timeout(community._pkc._timeouts["resolve-author-name"]),
                    // Role edits must apply to current state — bypass cache.
                    cache: { maxAge: 0 }
                }));
            } catch (e) {
                resolved = null;
                resolveError = e;
            }
            if (!resolved) throw new PKCError("ERR_ROLE_ADDRESS_NAME_COULD_NOT_BE_RESOLVED", { roleAddress, resolveError });
        }
    }
    return <NonNullable<CommunityIpfsType["roles"]>>omitBy(newRawRoles, (val, key) => val === undefined || val === null);
}

// The author names an owner types into challenge settings: `exclude[].names`, and the `addresses` option of the
// built-in whitelist and blacklist. They are matched to an author by the exact name the author published, which is
// only accepted in normalized form, so an entry in any other spelling matches nobody: a blacklist entry `Spammer.bso`
// would let `spammer.bso` through without a word. Checked here, when the owner saves the settings, and not in the challenges'
// validateChallengeSettings hooks: those also run when a community starts, and settings stored before this rule must
// not stop a community from starting. Issues #636, #673.
const CHALLENGES_WITH_ADDRESS_LIST = ["whitelist", "blacklist"];
function throwIfChallengeSettingsListANameThatIsNotNormalized(
    community: LocalCommunity,
    challengeSettings: NonNullable<NonNullable<CommunityEditOptions["settings"]>["challenges"]>
): void {
    const nameResolvers = community._pkc.nameResolvers;
    for (const [challengeIndex, setting] of challengeSettings.entries()) {
        for (const [excludeIndex, exclude] of (setting.exclude ?? []).entries())
            for (const name of exclude.names ?? []) {
                const problem = findNameNormalizationProblem({ name, nameResolvers });
                if (problem)
                    throw new PKCError("ERR_CHALLENGE_EXCLUDE_NAME_NOT_NORMALIZED", { name, challengeIndex, excludeIndex, ...problem });
            }
        const addresses = setting.name && CHALLENGES_WITH_ADDRESS_LIST.includes(setting.name) ? setting.options?.addresses : undefined;
        if (typeof addresses !== "string") continue;
        for (const address of addresses.split(",").map((entry) => entry.trim())) {
            const problem = findNameNormalizationProblem({ name: address, nameResolvers });
            if (problem)
                throw new PKCError("ERR_CHALLENGE_ADDRESS_LIST_NAME_NOT_NORMALIZED", {
                    address,
                    challengeIndex,
                    challengeName: setting.name,
                    ...problem
                });
        }
    }
}

// Every edit, whatever it changes, runs every challenge's validateChallengeSettings against the community as the edit
// would leave it, and is rejected whole on a failure (issue #649). A challenge can depend on more than its own settings
// (a tipping challenge cannot work on a board that aliases its authors), so an edit of `features` can make a challenge
// unusable as surely as an edit of settings.challenges can. Pure: runs before anything is derived or persisted.
// Failures are aggregated across every challenge rather than thrown one at a time.
//
// The cost, chosen on purpose: a persisted config that no longer passes (a challenge package tightened its validation
// in a new version) refuses every edit until the owner fixes that challenge. The error names the challenge and why.
export async function throwIfEditLeavesChallengesInvalid({
    community,
    edit,
    parsedRoles,
    pagesEdit
}: {
    community: LocalCommunity;
    edit: Omit<CommunityEditOptions, "roles">;
    parsedRoles: InternalCommunityRecordAfterFirstUpdateType["roles"] | undefined;
    pagesEdit: PagesEdit | undefined;
}): Promise<void> {
    // settings is replaced wholesale by an edit that carries it
    const settingsAfterEdit = edit.settings ?? community.settings;
    const communityAfterEdit = buildChallengeValidationCommunity({
        ...community.toJSONInternalRpcBeforeFirstUpdate().localCommunity,
        ...edit,
        ...(parsedRoles ? { roles: parsedRoles } : undefined),
        ...(pagesEdit ? { pageSorts: pagesEdit.pageSorts } : undefined), // the sorts the edit installs, not the current ones
        settings: settingsAfterEdit ?? {}
    });
    await throwIfChallengeSettingsAreInvalid({
        challengeSettings: settingsAfterEdit?.challenges ?? [],
        community: communityAfterEdit,
        pkc: community._pkc,
        communityAddress: community.address,
        log: community._log
    });
}

// Runs only for an edit that carries settings.challenges, after throwIfEditLeavesChallengesInvalid has accepted them:
// refuses a listed name with an uppercase letter (issue #636), then derives the public challenges.
export async function parseChallengesToEdit(
    community: LocalCommunity,
    newChallengeSettings: NonNullable<NonNullable<CommunityEditOptions["settings"]>["challenges"]>
): Promise<NonNullable<Pick<InternalCommunityRecordAfterFirstUpdateType, "challenges" | "_usingDefaultChallenge">>> {
    throwIfChallengeSettingsListANameThatIsNotNormalized(community, newChallengeSettings);
    return {
        challenges: await Promise.all(
            newChallengeSettings.map(
                async (cs, challengeIndex) =>
                    (
                        await getCommunityChallengeFromCommunityChallengeSettings({
                            communityChallengeSettings: cs,
                            challengeIndex,
                            pkc: community._pkc,
                            log: community._log
                        })
                    ).communityChallenge
            )
        ),
        _usingDefaultChallenge: isDefaultChallengeStructure(newChallengeSettings)
    };
}

// settings.pages: validate the new entries against their files (rejecting the whole edit on failure, like
// challenges) and derive the public community.pageSorts for the record. Pure, like parseRolesToEdit: nothing on the
// instance or in the DB changes here, because the edit may still be rejected (address validation runs later) and
// must be atomic. The side effects live in applyPagesEdit, called once the edit is persisted.
export type PagesEdit = {
    pageSorts: InternalCommunityRecordAfterFirstUpdateType["pageSorts"];
    resolved: ResolvedPageSorts;
    factories: (PageSortFileFactoryInput | undefined)[]; // the registry snapshot taken before resolving (issue #411)
    pagesChanged: boolean;
};

export async function parsePagesToEdit(
    community: LocalCommunity,
    newSettings: NonNullable<CommunityEditOptions["settings"]>
): Promise<PagesEdit> {
    await community._dbHandler.initDbIfNeeded();
    const factories = lookupPageSortFactories({ pagesSettings: newSettings.pages, pkc: community._pkc });
    const resolved = await resolvePageSortsOrThrow({
        pagesSettings: newSettings.pages,
        pkc: community._pkc,
        communityAddress: community.address,
        log: community._log
    });
    const pagesChanged = deterministicStringify(community.settings?.pages ?? null) !== deterministicStringify(newSettings.pages ?? null);
    return { pageSorts: derivePublicPageSorts({ pagesSettings: newSettings.pages, resolved }), resolved, factories, pagesChanged };
}

// Apply a persisted settings.pages edit to the running instance. Any change to settings.pages, however small,
// regenerates every CommentUpdate: reply pages are only rebuilt for flagged comments, so without this an untouched
// comment would carry its old reply sorts indefinitely. Runs after any restart of the community, since start()
// resolves whatever settings were persisted at that moment. Needs an open DB. Also records the factories and the
// fingerprint, so the registry sync (issue #411) does not take an edit for a registry change.
async function applyPagesEdit(community: LocalCommunity, pagesEdit: PagesEdit | undefined): Promise<void> {
    if (!pagesEdit) return;
    if (pagesEdit.pagesChanged) community._dbHandler.forceUpdateOnAllComments();
    await setResolvedPageSorts(community, pagesEdit.resolved, pagesEdit.factories);
}

export async function validateNewAddressBeforeEditing(community: LocalCommunity, newAddress: string, log: Logger) {
    // A community's address is its name, or its own identity key when it has no name. Refused here, before the rename
    // moves the DB file, the MFS folder and the registry entry: setAddress only rejects a malformed address after all
    // of that, which left a community that could not be started again, and it accepts any well-formed key, so a
    // community could take the address of a key it cannot sign for (issue #620).
    if (!isStringDomain(newAddress) && newAddress !== communityIdentityPublicKey(community))
        throw new PKCError("ERR_COMMUNITY_EDIT_ADDRESS_IS_NOT_A_NAME_OR_OWN_KEY", {
            newCommunityAddress: newAddress,
            currentCommunityAddress: community.address,
            communityPublicKey: communityIdentityPublicKey(community)
        });
    const nameProblem = findNameNormalizationProblem({ name: newAddress, nameResolvers: community._pkc.nameResolvers });
    if (nameProblem) throw new PKCError("ERR_COMMUNITY_NAME_NOT_NORMALIZED", { communityAddress: newAddress, ...nameProblem });
    // Check if any other community already has the new address as its name or its key. This
    // community's own entry is skipped by its key, which unlike its address does not change with the edit. Not
    // community.publicKey: that is undefined on a domain-addressed community that has not published a record yet
    const existingEquivalent = findCommunitiesEntry(
        community._pkc.communities.filter((entry) => entry.publicKey !== communityIdentityPublicKey(community)),
        { address: newAddress }
    );
    if (existingEquivalent)
        throw new PKCError("ERR_COMMUNITY_OWNER_ATTEMPTED_EDIT_NEW_ADDRESS_THAT_ALREADY_EXISTS", {
            currentCommunityAddress: community.address,
            newCommunityAddress: newAddress,
            currentSubs: community._pkc.communities
        });
    community._assertDomainResolvesCorrectly(newAddress).catch((err: PKCError) => {
        log.error("_movePostUpdatesFolderToNewAddress:", err);
        community.emit("error", err);
    });
}

// A community's address is its name when it has one, else its identity key, so an edit of either is one move: the
// DB file, the start lock and the MFS postUpdates folder follow the new address, and the page rule filters by it
// (issue #430). Normalizes the edit so both are set: { name: M } and { address: M } become { name: M, address: M } for
// a domain M; { name: undefined } and { address: <identity key> } drop the name and return the address to the key.
// Both given and naming different addresses is rejected rather than guessing which one the owner meant.
export function deriveNameAndAddressEdit<T extends Pick<ParsedCommunityEditOptions, "name" | "address">>(
    community: LocalCommunity,
    editOptions: T
): T {
    const hasName = "name" in editOptions;
    const hasAddress = typeof editOptions.address === "string";
    if (!hasName && !hasAddress) return editOptions;
    const addressFromName = hasName ? editOptions.name ?? communityIdentityPublicKey(community) : undefined;
    if (hasAddress && hasName && editOptions.address !== addressFromName)
        throw new PKCError("ERR_COMMUNITY_EDIT_NAME_AND_ADDRESS_MISMATCH", {
            name: editOptions.name,
            address: editOptions.address,
            communityAddress: community.address
        });
    const address = hasAddress ? editOptions.address! : addressFromName!;
    return { ...editOptions, address, name: isStringDomain(address) ? address : undefined };
}

// Lists the new address now, not when the filesystem watcher fires (issue #430). The DB still holds the old name at
// this point, which is fine: pkc.communities takes a community's name from its DB's filename (issue #455)
// The files have moved by now and the rename goes on whatever happens here: the registry is an index of the files, and
// one that could not be written (storage.db locked for too long) is put right by the next lookup of either address
function listRenamedCommunityNow(community: LocalCommunity, { oldAddress, newAddress }: { oldAddress: string; newAddress: string }) {
    try {
        getCommunitiesRegistry(community._pkc).renameCommunity({ oldAddress, newAddress });
    } catch (error) {
        community._log.error(
            `edit: Failed to list the renamed community under its new address (${newAddress}) in the communities registry`,
            error
        );
    }
}

// Moves the postUpdates folder back under the old address after the DB rename that follows the move failed (issue
// #469). Resolves to the error when the folder can't be moved back; the caller reports it, since edit() rejects with the
// rename's own error.
async function movePostUpdatesFolderBack({
    community,
    oldAddress,
    newAddress,
    log
}: {
    community: LocalCommunity;
    oldAddress: string;
    newAddress: string;
    log: Logger;
}): Promise<Error | undefined> {
    try {
        await movePostUpdatesFolderToNewAddress(community, newAddress, oldAddress);
        return undefined;
    } catch (moveBackError) {
        log.error(
            `movePostUpdatesFolderBack: Failed to move the postUpdates folder of community (${oldAddress}) back from ${newAddress}`,
            moveBackError
        );
        return moveBackError as Error;
    }
}

// Restarts a started community under its old address after its rename failed (issue #469). edit() rejects with the
// rename's own error, so a failure here is emitted as an error event instead.
// Reports an error of a rename's undo with an error event. An error event nobody listens for throws where it is emitted
// (a community with no listener of its own passes it on to its PKC, which may have none either), and here that throw
// would replace the error edit() is about to reject with. So a throw of the emit is logged and goes no further
function emitRenameUndoError({ community, error, log }: { community: LocalCommunity; error: Error; log: Logger }) {
    try {
        community.emit("error", error);
    } catch (emitError) {
        log.error(
            `emitRenameUndoError: Nothing listens for the errors of community (${community.address}), the error it could not report was`,
            error
        );
    }
}

async function restartCommunityAfterFailedRename({
    community,
    oldAddress,
    newAddress,
    log
}: {
    community: LocalCommunity;
    oldAddress: string;
    newAddress: string;
    log: Logger;
}) {
    try {
        await community._startWithinOperation(); // inside the rename's own edit, see lifecycle.ts
    } catch (restartError) {
        log.error(
            `_movePostUpdatesFolderToNewAddress: Failed to restart community (${oldAddress}) after its rename to ${newAddress} failed`,
            restartError
        );
        emitRenameUndoError({ community, error: restartError as Error, log });
    }
}

// A DB backup that failed partway leaves a partial DB file at the new address, which lookups by filename would still
// match. Only removed while the old DB is still there, so a failure after the old one was deleted never loses the DB.
// On Windows the file can be busy for a moment, held by a reader of the communities directory that opened it, so the
// removal is retried (issue #514). A file that stays busy is left where it is and named in the error edit() rejects
// with. It is not recorded for a later delete: after a rename that succeeds on another attempt, that path holds the
// community's real DB.
async function removePartialDbCopy({
    community,
    oldAddress,
    newAddress,
    log
}: {
    community: LocalCommunity;
    oldAddress: string;
    newAddress: string;
    log: Logger;
}): Promise<{ removed: true } | { removed: false; path: string; error?: Error }> {
    const communitiesPath = path.join(community._pkc.dataPath!, "communities");
    const partialDbCopyPath = path.join(communitiesPath, newAddress);
    if (!fs.existsSync(path.join(communitiesPath, oldAddress))) return { removed: false, path: partialDbCopyPath };
    try {
        await removeFileRetryingWhileBusy(partialDbCopyPath, { log });
        return { removed: true };
    } catch (e) {
        log.error(
            `_movePostUpdatesFolderToNewAddress: Failed to remove the partial DB copy of community (${oldAddress}) at ${partialDbCopyPath}`,
            e
        );
        return { removed: false, path: partialDbCopyPath, error: e as Error };
    }
}

// The cleanup after the DB rename failed, shared by a started and a not started community: removes the partial DB file,
// moves the postUpdates folder back, and builds the error edit() rejects with. It carries the rename's own error and
// what could and could not be undone, so whoever runs the community can tell why the rename failed and what is left.
async function undoRenameAfterDbRenameFailed({
    community,
    oldAddress,
    newAddress,
    dbRenameError,
    log
}: {
    community: LocalCommunity;
    oldAddress: string;
    newAddress: string;
    dbRenameError: unknown;
    log: Logger;
}): Promise<{ error: PKCError; moveBackError: Error | undefined }> {
    const communitiesPath = path.join(community._pkc.dataPath!, "communities");
    const partialDbCopy = await removePartialDbCopy({ community, oldAddress, newAddress, log });
    const moveBackError = await movePostUpdatesFolderBack({ community, oldAddress, newAddress, log });
    const renameError = dbRenameError as Partial<NodeJS.ErrnoException> | undefined;
    const error = new PKCError("ERR_FAILED_TO_RENAME_COMMUNITY_DB", {
        oldAddress,
        newAddress,
        oldDbPath: path.join(communitiesPath, oldAddress),
        newDbPath: path.join(communitiesPath, newAddress),
        error: dbRenameError,
        errorMessage: renameError?.message,
        errorName: renameError?.name,
        errorCode: renameError?.code,
        partialDbCopyRemoved: partialDbCopy.removed,
        ...(partialDbCopy.removed ? {} : { partialDbCopyPath: partialDbCopy.path, partialDbCopyRemovalError: partialDbCopy.error }),
        postUpdatesFolderMovedBack: moveBackError === undefined,
        ...(moveBackError ? { postUpdatesFolderMoveBackError: moveBackError } : {})
    });
    return { error, moveBackError };
}

export async function editPropsOnStartedCommunity(
    community: LocalCommunity,
    parsedEditOptions: ParsedCommunityEditOptions,
    pagesEdit?: PagesEdit
): Promise<LocalCommunity> {
    // 'community' is the started community with state="started"
    // community._pkc._startedCommunities[community.address] === community
    const log = community._log;
    const oldAddress = clone(community.address);
    const uniqueEditId = sha256(deterministicStringify(parsedEditOptions));
    let storedEdit: ParsedCommunityEditOptions | undefined; // in the DB, not on the instance yet
    if (typeof parsedEditOptions.address === "string" && community.address !== parsedEditOptions.address) {
        const newAddress = parsedEditOptions.address;
        await validateNewAddressBeforeEditing(community, newAddress, log);

        // The whole rename happens while the community is stopped, so its publish loop never runs a cycle on a
        // half-renamed community (issue #469). start() reloads the internal state from the DB, so the new address has to
        // be stored there first: before, the restarted loop ran under the old address while the postUpdates folder moved
        // under it, failing the cycle or silently leaving the posts' new CommentUpdates in a stale /<old address> folder.
        log(
            `editPropsOnStartedCommunity: Attempting to edit community.address from ${oldAddress} to ${newAddress}. We will stop community first`
        );
        // Not stop(): it would wait in the queue for this very edit. A rename is an edit, so the authors of the challenge
        // exchanges this stop ends are told that, and not that the community was stopped.
        await community._stopWithinOperation("ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE");
        // Moved before anything else changes, so a failed move leaves the community as it was
        try {
            await movePostUpdatesFolderToNewAddress(community, oldAddress, newAddress);
        } catch (e) {
            await restartCommunityAfterFailedRename({ community, oldAddress, newAddress, log });
            throw e;
        }
        try {
            await community._dbHandler.changeDbFilename(oldAddress, newAddress);
        } catch (e) {
            const { error, moveBackError } = await undoRenameAfterDbRenameFailed({
                community,
                oldAddress,
                newAddress,
                dbRenameError: e,
                log
            });
            // A folder that can't be moved back leaves the community stopped, since starting it would publish without
            // its postUpdates
            if (moveBackError) emitRenameUndoError({ community, error: moveBackError, log });
            else await restartCommunityAfterFailedRename({ community, oldAddress, newAddress, log });
            throw error;
        }
        listRenamedCommunityNow(community, { oldAddress, newAddress });
        community.setAddress(newAddress);
        await community._dbHandler.initDbIfNeeded();
        await updateDbInternalState(community, { ...parsedEditOptions }); // a copy: it sets _internalStateUpdateId on what it gets
        // queued before start() so the restarted loop's first record already carries the edit
        community._pendingEditProps.push({ ...parsedEditOptions, editId: uniqueEditId });
        await community._startWithinOperation();
    } else {
        // Stored before edit() resolves, as a rename and an edit of a stopped community are. Otherwise only a successful
        // publish or stop() stored it, and a crash before either (a cycle keeps failing while kubo is down) lost the edit.
        // An empty edit (edit({}), or edit({ roles: undefined }) once parsed) has nothing to store, and updateDbInternalState()
        // throws on empty props. The props are copied because it sets _internalStateUpdateId on what it gets.
        // The publish cycle builds the whole record from the instance inside its write transaction, and it is not in the
        // operation queue. The edit is on the instance only once this function resumes after its write, and a
        // whole-record write that was queued before then built the record without the edit and wrote it over the edit.
        // From its write until it is on the instance, the edit is in _editsStoredNotApplied, which every whole-record
        // write lays over what it built.
        // A stop() called meanwhile waits in the queue for this edit. Its teardown closes the DB connection, and a write
        // that came after it ran on the closed connection and rejected with a TypeError.
        if (!isEmpty(parsedEditOptions)) {
            const editToStore = { ...parsedEditOptions };
            storedEdit = editToStore;
            try {
                // added inside the write transaction, in the same synchronous run as the write
                await updateDbInternalState(community, () => {
                    community._editsStoredNotApplied.add(editToStore);
                    return { ...parsedEditOptions };
                });
            } catch (e) {
                community._editsStoredNotApplied.delete(editToStore);
                throw e;
            }
        }
        community._pendingEditProps.push({ ...parsedEditOptions, editId: uniqueEditId });
        // The edit is accepted and stored, and its values are about to be put on the instance. Every challenge exchange
        // that is still being decided ends here, with a failed verification that says why (issue #656): it started on
        // the community as it was, and a challenge of it that resumes below would read a community that is changing
        // under it. Whatever the edit changes: a challenge is handed the whole community. An edit that was refused
        // never gets here, and the exchanges are not waited for, since the community stays up to tell their authors:
        // each failed verification goes out on the topic its request came in on, whatever this edit makes of the
        // community's topic (see pubsubTopicOfChallengeExchange).
        endChallengeExchangesBeingDecided(community, "ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE");
    }

    try {
        if (community.updateCid)
            await community.initInternalCommunityAfterFirstUpdateNoMerge({
                ...community.toJSONInternalAfterFirstUpdate(),
                ...parsedEditOptions,
                _internalStateUpdateId: uniqueEditId
            });
        else
            await community.initInternalCommunityBeforeFirstUpdateNoMerge({
                ...community.toJSONInternalBeforeFirstUpdate(),
                ...parsedEditOptions,
                _internalStateUpdateId: uniqueEditId
            });
    } finally {
        if (storedEdit) community._editsStoredNotApplied.delete(storedEdit);
    }
    await applyPagesEdit(community, pagesEdit);
    community._communityUpdateTrigger = true;
    log(
        `editPropsOnStartedCommunity: Community (${community.address}) props (${keys(parsedEditOptions)}) has been edited. Will be including edited props in next update: `,
        pick(community, keys(parsedEditOptions))
    );
    community.emit("update", community);
    if (community.address !== oldAddress) {
        trackStartedCommunity(community._pkc, community);
        syncProcessStartedCommunity(community);
    }
    return community;
}

// A start() of this instance called meanwhile waits in the operation queue for this edit. The edit works on the
// community's DB connection as that of a stopped community, and a rename closes it and moves the DB to its new
// filename. A start() that ran meanwhile started the community on that connection: the close was refused (see
// DbHandler.destoryConnection), the DB moved all the same, and the community ran on the old file, claimed under an
// address no other process would ask for.
export async function editPropsOnNotStartedCommunity(
    community: LocalCommunity,
    parsedEditOptions: ParsedCommunityEditOptions,
    pagesEdit?: PagesEdit
): Promise<LocalCommunity> {
    // sceneario 3, the community is not running anywhere, we need to edit the db and update this instance
    const log = community._log;
    const oldAddress = clone(community.address);
    await community.initDbHandlerIfNeeded();
    await community._dbHandler.initDbIfNeeded();
    if (typeof parsedEditOptions.address === "string" && community.address !== parsedEditOptions.address) {
        await validateNewAddressBeforeEditing(community, parsedEditOptions.address, log);

        log(`editPropsOnNotStartedCommunity: Attempting to edit community.address from ${oldAddress} to ${parsedEditOptions.address}`);

        // in this sceneario we're editing a community that's not started anywhere
        log(
            "editPropsOnNotStartedCommunity: will rename the community",
            community.address,
            "db in edit() because the community is not being ran anywhere else"
        );
        const newAddress = parsedEditOptions.address;
        await movePostUpdatesFolderToNewAddress(community, oldAddress, newAddress);
        await community._dbHandler.destoryConnection();
        try {
            await community._dbHandler.changeDbFilename(oldAddress, newAddress);
        } catch (e) {
            // The same undo a started community gets, so a failed rename leaves this one as it was: its DB and its
            // postUpdates folder under the old address, and no partial DB file at the new one
            throw (await undoRenameAfterDbRenameFailed({ community, oldAddress, newAddress, dbRenameError: e, log })).error;
        }
        listRenamedCommunityNow(community, { oldAddress, newAddress });
        await community._dbHandler.initDbIfNeeded();
        community.setAddress(parsedEditOptions.address);
    }
    const mergedInternalState = await updateDbInternalState(community, parsedEditOptions);

    if ("updatedAt" in mergedInternalState && mergedInternalState.updatedAt)
        await community.initInternalCommunityAfterFirstUpdateNoMerge(mergedInternalState);
    else await community.initInternalCommunityBeforeFirstUpdateNoMerge(mergedInternalState);
    await applyPagesEdit(community, pagesEdit);
    // Closed even when a start() was called while the awaits above ran: it is waiting in the queue for this edit and has
    // not touched the connection, and it opens its own. Left open for it, a start() that then failed before it got to
    // the DB left the connection open on a stopped community.
    community._dbHandler.destoryConnection();
    community.emit("update", community);
    return community;
}

// One edit at a time per instance, in the order they were called, and in turn with start(), update(), stop() and delete()
// (operation-queue.ts, issue #654). Each edit reads the instance, validates against it, stores and applies itself before
// the next one reads the instance. Two edits that ran side by side each validated against the state before the other,
// so a challenge that refuses features.pseudonymityMode and the edit that enables it were both accepted.
//
// The other operations are why an edit never finds the instance changing under it. A stop() keeps the state "started"
// until its teardown is done, and closes the DB connection on the way: an edit that ran meanwhile wrote to that
// connection. A start() keeps the state "stopped" until it holds the start lock, which it takes on this instance's DB
// connection: an edit that ran meanwhile, as that of a stopped community, closed that connection and the lock with it
// (issue #561). In its turn the edit finds what they left: the community stopped (sceneario 3) or started (sceneario 4).
export async function edit(community: LocalCommunity, newCommunityOptions: CommunityEditOptions): Promise<LocalCommunity> {
    // An edit that ran after the delete would open a new DB for a community that is gone
    if (community._operations.has("delete")) throw new PKCError("ERR_COMMUNITY_IS_BEING_DELETED", { address: community.address });
    return community._operations.run("edit", () => editWithinOperation(community, newCommunityOptions));
}

// For an operation that edits its own instance from inside its turn (start() installing the default challenges). See
// lifecycle.ts for why such a call must not go through the queue.
export async function editWithinOperation(community: LocalCommunity, newCommunityOptions: CommunityEditOptions): Promise<LocalCommunity> {
    // scenearios
    // 1 - calling edit() on a community instance that's not running, but the it's started in pkc._startedCommunities (should edit the started community)
    // 2 - calling edit() on a community that's started in another process (should throw)
    // 3 - calling edit() on a community that's not started (should load db and edit it)
    // 4 - calling edit() on the community that's started (should edit the started community)

    const startedCommunity = <LocalCommunity | undefined>(
        (findStartedCommunity(community._pkc, { publicKey: community.publicKey, name: community.name }) ||
            findProcessStartedCommunity(community))
    );
    if (startedCommunity && community.state !== "started") {
        // sceneario 1. Another instance: the edit takes its turn in that instance's queue
        const editRes = await startedCommunity.edit(newCommunityOptions);

        community.setAddress(editRes.address); // need to force an update of the address for this instance
        await updateInstancePropsWithStartedCommunityOrDb(community);
        return community;
    }

    await community.initDbHandlerIfNeeded();
    await community._updateStartedValue();
    if (community.started && community.state !== "started") {
        // sceneario 2
        community._dbHandler.destoryConnection();
        throw new PKCError("ERR_CAN_NOT_EDIT_A_LOCAL_COMMUNITY_THAT_IS_ALREADY_STARTED_IN_ANOTHER_PROCESS", {
            address: community.address,
            dataPath: community._pkc.dataPath
        });
    }

    const parsedEditOptions = parseCommunityEditOptionsSchemaWithPKCErrorIfItFails(newCommunityOptions);

    const editWithDerivedNameAsPassed = deriveNameAndAddressEdit(community, parsedEditOptions);
    // settings is replaced wholesale, and the settings an edit stores always say whether the mod queue is private: one
    // that leaves settings.modQueue out keeps it private, so only a written "public" publishes the queue (issue #717)
    const editWithDerivedName = editWithDerivedNameAsPassed.settings
        ? {
              ...editWithDerivedNameAsPassed,
              settings: settingsWithExplicitModQueueVisibility({
                  settings: editWithDerivedNameAsPassed.settings,
                  communityIsBeingCreated: false
              })
          }
        : editWithDerivedNameAsPassed;

    // settings is replaced wholesale, so an edit carrying settings without `pages` unsets it too
    const pagesEdit = editWithDerivedName?.settings ? await parsePagesToEdit(community, editWithDerivedName.settings) : undefined;
    const parsedRoles = editWithDerivedName.roles ? await parseRolesToEdit(community, editWithDerivedName.roles) : undefined;
    await throwIfEditLeavesChallengesInvalid({ community, edit: omit(editWithDerivedName, ["roles"]), parsedRoles, pagesEdit });
    const newInternalProps = <
        Pick<InternalCommunityRecordAfterFirstUpdateType, "roles" | "challenges" | "_usingDefaultChallenge" | "pageSorts">
    >{
        ...(parsedRoles ? { roles: parsedRoles } : undefined),
        ...(editWithDerivedName?.settings?.challenges
            ? await parseChallengesToEdit(community, editWithDerivedName.settings.challenges)
            : undefined),
        ...(pagesEdit ? { pageSorts: pagesEdit.pageSorts } : undefined)
    };

    const newProps = <ParsedCommunityEditOptions>{
        ...omit(editWithDerivedName, ["roles"]), // we omit here to make tsc shut up
        ...newInternalProps
    };

    if (!community.started && !startedCommunity) {
        // sceneario 3
        return editPropsOnNotStartedCommunity(community, newProps, pagesEdit);
    }

    if (findStartedCommunity(community._pkc, { publicKey: community.publicKey, name: community.name }) === community) {
        // sceneario 4
        return editPropsOnStartedCommunity(community, newProps, pagesEdit);
    }
    throw new Error("Can't edit a community that's started in another process");
}
