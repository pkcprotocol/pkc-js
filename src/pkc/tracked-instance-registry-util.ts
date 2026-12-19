import type { Comment } from "../publications/comment/comment.js";
import type { LocalCommunity } from "../runtime/node/community/local-community.js";
import type { RemoteCommunity } from "../community/remote-community.js";
import type { RpcLocalCommunity } from "../community/rpc-local-community.js";
import type { RpcRemoteCommunity } from "../community/rpc-remote-community.js";
import type { PKC } from "./pkc.js";
import type { TrackedInstanceRegistry } from "./tracked-instance-registry.js";
import { PKCError } from "../pkc-error.js";
import { isStringDomain } from "../domain-util.js";

type TrackedCommunity = RemoteCommunity | RpcRemoteCommunity | RpcLocalCommunity | LocalCommunity;
type StartedCommunity = LocalCommunity | RpcLocalCommunity;

// Register before attaching the first mirror: replay can synchronously start another
// caller. A stopped mirror releases only its own wait, even if the RPC never answers.
// A failed owner untracks before announcing "stopped", so that cleanup must leave the
// active waits in place to receive the rejection.
type RpcSubscriber = RpcRemoteCommunity | Comment;
type RpcStartupWaiters = Map<RpcSubscriber, { resolve: () => void; reject: (error: unknown) => void }>;
const rpcStartups = new WeakMap<RpcSubscriber, RpcStartupWaiters>();

export function joinRpcStartup(owner: RpcSubscriber, mirror: RpcSubscriber): Promise<void> | undefined {
    const waiters = rpcStartups.get(owner);
    if (waiters) return new Promise<void>((resolve, reject) => waiters.set(mirror, { resolve, reject }));
}

export function detachRpcStartup(owner: RpcSubscriber, mirror: RpcSubscriber) {
    // The last listener still owns cleanup of a late subscription ID. Only release
    // a caller early when a different listener keeps the shared request alive.
    if (owner._numOfListenersForUpdatingInstance <= 1 && owner.state === "updating") return;
    const waiters = rpcStartups.get(owner);
    waiters?.get(mirror)?.resolve();
    waiters?.delete(mirror);
}

export function startRpcUpdate({
    owner,
    mirror,
    subscribe
}: {
    owner: RpcSubscriber;
    mirror: RpcSubscriber;
    subscribe: () => Promise<void>;
}) {
    const waiters: RpcStartupWaiters = new Map();
    rpcStartups.set(owner, waiters);
    const result = joinRpcStartup(owner, mirror);
    const clear = () => {
        if (rpcStartups.get(owner) === waiters) rpcStartups.delete(owner);
    };
    void subscribe()
        .then(() => {
            clear();
            for (const waiter of waiters.values()) waiter.resolve();
        })
        .catch((error: unknown) => {
            clear();
            for (const waiter of waiters.values()) waiter.reject(error);
        });
    return result;
}

type CommunityLookup = {
    name?: string;
    publicKey?: string;
    // Which of the two identifies what the caller asked for when they lead to different instances. A caller
    // that asked for a name sets this; its publicKey may predate a key migration. Everyone else is after a key.
    preferName?: boolean;
};

type CommunityWithAliases = {
    name?: string;
    publicKey?: string;
    signer?: { address?: string } | undefined;
};

type CommentLookup = {
    cid?: string;
};

const trackedAliasHistorySymbol = Symbol("trackedAliasHistory");

// One history per (object, registry). A single Set shared by every registry let the per-PKC
// registries (unscoped) and processStartedCommunities (dataPath-scoped) feed each other's aliases:
// the process registry ended up holding bare aliases that matched across dataPaths, defeating the
// #238 scope. The history holds UNSCOPED aliases and the scope is applied on every sync, so a
// community re-tracked under a new dataPath (RPC setSettings swaps community._pkc) drops the old
// scope while a renamed community stays reachable by its old name within the same scope.
type TrackedAliasHistoryHolder = object & {
    [trackedAliasHistorySymbol]?: WeakMap<object, Set<string>>;
};

function dedupeAliases(aliases: (string | undefined)[]): string[] {
    return [...new Set(aliases.filter((alias): alias is string => typeof alias === "string" && alias.length > 0))];
}

function getTrackedAliasHistory(target: object, registry: object): Set<string> {
    const holder = target as TrackedAliasHistoryHolder;
    if (!holder[trackedAliasHistorySymbol]) {
        Object.defineProperty(holder, trackedAliasHistorySymbol, {
            value: new WeakMap<object, Set<string>>(),
            enumerable: false,
            configurable: false,
            writable: false
        });
    }
    const histories = holder[trackedAliasHistorySymbol]!;
    let history = histories.get(registry);
    if (!history) {
        history = new Set<string>();
        histories.set(registry, history);
    }
    return history;
}

function persistAliases<T extends object>(target: T, registry: object, aliases: string[]): string[] {
    const aliasHistory = getTrackedAliasHistory(target, registry);
    aliases.forEach((alias) => aliasHistory.add(alias));
    return [...aliasHistory];
}

// Aliases are scoped to the dataPath they belong to when one is given. processStartedCommunities is
// a module-level registry shared by every PKC instance in the process, and the registry matches on
// ANY alias, so without a scope two LocalCommunity instances backed by different dataPaths but
// sharing an address resolve to each other: one then adopts the other's posts/updateCid through a
// signer it does not hold, and every publish after that fails signature validation (issue #238).
// The scope is a prefix rather than an extra alias on purpose — a bare dataPath alias would instead
// make every community *within* one dataPath collide.
// A registry that is already scoped by construction (the per-PKC pkc._updatingCommunities and
// pkc._startedCommunities) passes no dataPath and is left unprefixed.
const REGISTRY_SCOPE_SEPARATOR = "\u0000";

function scopeAliasesToDataPath(aliases: string[], dataPath: string | undefined): string[] {
    if (dataPath === undefined) return aliases;
    return aliases.map((alias) => `${dataPath}${REGISTRY_SCOPE_SEPARATOR}${alias}`);
}

export function getCommunityRegistryAliases(community: CommunityWithAliases, dataPath?: string): string[] {
    // community.address is deliberately absent: setAddress keeps it equal to `name || publicKey`, so
    // it is never an identity name/publicKey does not already carry. signer.address is NOT
    // redundant — communityIdentityPublicKey() is `anchor?.publicKey ?? signer.address`, so on a
    // delegated community publicKey is the anchor while signer.address is the minter that signs its
    // records, and both have to resolve to the instance.
    const aliases = dedupeAliases([community.name, community.publicKey, community.signer?.address]);
    if (aliases.length === 0) throw new PKCError("ERR_COMMUNITY_REGISTRY_LOOKUP_HAS_NO_ALIASES", { community });

    return scopeAliasesToDataPath(aliases, dataPath);
}

export function getCommentRegistryAliases(comment: CommentLookup): string[] {
    return dedupeAliases([comment.cid]);
}

export function syncCommunityRegistryEntry<T extends CommunityWithAliases>(
    registry: TrackedInstanceRegistry<T>,
    community: T,
    dataPath?: string
): T {
    return registry.track({
        value: community,
        aliases: scopeAliasesToDataPath(persistAliases(community, registry, getCommunityRegistryAliases(community)), dataPath)
    });
}

export function syncCommentRegistryEntry<T extends CommentLookup>(registry: TrackedInstanceRegistry<T>, comment: T): T {
    return registry.track({ value: comment, aliases: persistAliases(comment, registry, getCommentRegistryAliases(comment)) });
}

// The name and the key are looked up one after the other, never as one set: they can lead to different
// instances, e.g. a key whose record claims a name and the community that name resolves to, both updating
// in one PKC. A lookup that mixed them matched both and threw.
export function findCommunityInRegistry<T extends CommunityWithAliases>(
    registry: TrackedInstanceRegistry<T>,
    lookup: CommunityLookup,
    dataPath?: string
): T | undefined {
    // Throws for a lookup that carries neither
    if (!lookup.name && !lookup.publicKey) getCommunityRegistryAliases(lookup, dataPath);
    const byKey = () =>
        lookup.publicKey ? registry.findByAliases(getCommunityRegistryAliases({ publicKey: lookup.publicKey }, dataPath)) : undefined;
    const byName = () => (lookup.name ? registry.findByAliases(getCommunityRegistryAliases({ name: lookup.name }, dataPath)) : undefined);
    return lookup.preferName ? byName() ?? byKey() : byKey() ?? byName();
}

export function findCommentInRegistry<T extends CommentLookup>(registry: TrackedInstanceRegistry<T>, lookup: CommentLookup): T | undefined {
    return registry.findByAliases(getCommentRegistryAliases(lookup));
}

export function listRegistryValues<T extends object>(registry: TrackedInstanceRegistry<T>): T[] {
    return registry.values();
}

// A name is a lookup alias of an updating instance only while it is proven to point at the instance's key.
// An updating instance loaded by a domain accepts every record its key signs, since its loaders by key share it,
// including a record that claims another domain. Only the domain the instance resolved is proven to point at its
// key, so a claimed one is left out of its aliases: a loader of that domain must resolve it rather than be handed
// this key's records. An instance loaded by key has no domain of its own, and anyone can publish a record claiming
// a name they do not hold, so the name its record claims counts only while its verdict is `nameResolved: true`.
// Pending or contradicted, a loader of that name resolves it itself and reaches the key the name points at (#605).
function withOnlyProvenUpdatingName(community: TrackedCommunity): CommunityWithAliases {
    if (!community.name) return community;
    const loadedByDomain = isStringDomain(community.address) ? community.address : undefined;
    const nameIsProven = loadedByDomain ? community.name === loadedByDomain : community.nameResolved === true;
    if (nameIsProven) return community;
    return { name: undefined, publicKey: community.publicKey, signer: community.signer };
}

function forgetUpdatingCommunityAliasesOfName(pkc: PKC, community: TrackedCommunity, name: string): void {
    const staleAliases = [name];
    const currentAliases = new Set(getCommunityRegistryAliases(withOnlyProvenUpdatingName(community)));
    const aliasesToForget = staleAliases.filter((alias) => !currentAliases.has(alias));
    const aliasHistory = getTrackedAliasHistory(community, pkc._updatingCommunities);
    aliasesToForget.forEach((alias) => aliasHistory.delete(alias));
    pkc._updatingCommunities.removeAliases(community, aliasesToForget);
}

// RPC createCommunity() subscribes to a hosted community until the first snapshot.
// destroy() must see it, but no live loader should attach to it or lose its aliases to it.
const snapshotSubscriptions = new WeakSet<TrackedCommunity>();

// Once the first record arrives, publicKey alone cannot tell a key learned by resolving
// the requested name from a fallback key supplied by another caller.
const nameOnlySubscriptions = new WeakSet<TrackedCommunity>();

function syncUpdatingCommunityRegistryEntry(pkc: PKC, community: TrackedCommunity): TrackedCommunity {
    if (snapshotSubscriptions.has(community)) return pkc._updatingCommunities.track({ value: community });
    const provenIdentity = withOnlyProvenUpdatingName(community);
    // The alias history is sticky, so a name that was proven and no longer is (a verdict that turned false or
    // was cleared) has to be taken out of it, not merely left out of this sync
    if (community.name && !provenIdentity.name && pkc._updatingCommunities.has(community))
        forgetUpdatingCommunityAliasesOfName(pkc, community, community.name);
    // Two updating instances can hold one key: a loader of the name arrives while this by-key instance's
    // verdict is pending, opens its own instance and resolves to the same key. Whichever syncs last takes
    // every alias it has, and without a proven name this one has only the key. Taking it back would leave
    // the name on the other instance and the key here, and a lookup that passes both would match two
    // instances and throw. So it yields: lookups go to the other instance until this one's name is proven,
    // and its attached loaders keep being served by it meanwhile.
    if (community.name && !provenIdentity.name && provenIdentity.publicKey) {
        const keyOwner = pkc._updatingCommunities.findByAlias(provenIdentity.publicKey);
        if (keyOwner && keyOwner !== community) return pkc._updatingCommunities.track({ value: community });
    }
    return pkc._updatingCommunities.track({
        value: community,
        aliases: persistAliases(
            community,
            pkc._updatingCommunities,
            getCommunityRegistryAliases(withoutUnprovenKeyOfAnotherInstance(pkc, community, provenIdentity))
        )
    });
}

// The mirror image of the rule above, for an instance asked for by name with a key passed alongside. Until
// the name resolves, that key is a hint. When another updating instance was asked for by that very key, the
// key stays with it: this instance may be about to migrate away, and taking the key would hand it every
// later loader of the key and carry them along.
function withoutUnprovenKeyOfAnotherInstance(pkc: PKC, community: TrackedCommunity, identity: CommunityWithAliases): CommunityWithAliases {
    if (!isStringDomain(community.address) || community.nameResolved === true || !identity.publicKey || !identity.name) return identity;
    const keyOwner = pkc._updatingCommunities.findByAlias(identity.publicKey);
    if (!keyOwner || keyOwner === community || keyOwner.address !== identity.publicKey) return identity;
    return { name: identity.name, publicKey: undefined, signer: undefined };
}

export function trackUpdatingCommunity(pkc: PKC, community: TrackedCommunity, opts?: { snapshotOnly: boolean }): TrackedCommunity {
    if (opts?.snapshotOnly) snapshotSubscriptions.add(community);
    if (!community.publicKey && isStringDomain(community.address)) nameOnlySubscriptions.add(community);
    return syncUpdatingCommunityRegistryEntry(pkc, community);
}

export function trackStartedCommunity(pkc: PKC, community: StartedCommunity): StartedCommunity {
    return syncCommunityRegistryEntry(pkc._startedCommunities, community);
}

export function trackUpdatingComment(pkc: PKC, comment: Comment): Comment {
    return syncCommentRegistryEntry(pkc._updatingComments, comment);
}

export function untrackUpdatingCommunity(pkc: PKC, community: TrackedCommunity): void {
    pkc._updatingCommunities.untrack(community);
    snapshotSubscriptions.delete(community);
    nameOnlySubscriptions.delete(community);
}

export function untrackStartedCommunity(pkc: PKC, community: StartedCommunity): void {
    pkc._startedCommunities.untrack(community);
}

export function untrackUpdatingComment(pkc: PKC, comment: Comment): void {
    pkc._updatingComments.untrack(comment);
}

export function refreshTrackedCommunityAliases(pkc: PKC, community: TrackedCommunity): void {
    if (pkc._updatingCommunities.has(community)) syncUpdatingCommunityRegistryEntry(pkc, community);
    if (pkc._startedCommunities.has(community as StartedCommunity))
        syncCommunityRegistryEntry(pkc._startedCommunities, community as StartedCommunity);
}

// Drops a name an updating community no longer claims: its newer record dropped or changed the name. The
// alias history otherwise keeps every name an instance was ever tracked under, so a new loader asking for
// the old name would attach to this instance and be handed records that do not claim it, instead of
// resolving the name itself. Only pkc._updatingCommunities: a started (local) community stays reachable
// by its old name, and its renames go through setAddress.
export function forgetTrackedUpdatingCommunityName(pkc: PKC, community: TrackedCommunity, name: string): void {
    if (!pkc._updatingCommunities.has(community)) return;
    forgetUpdatingCommunityAliasesOfName(pkc, community, name);
}

export function refreshTrackedCommentAliases(pkc: PKC, comment: Comment): void {
    if (pkc._updatingComments.has(comment)) syncCommentRegistryEntry(pkc._updatingComments, comment);
}

export function findUpdatingCommunity(pkc: PKC, lookup: CommunityLookup): TrackedCommunity | undefined {
    const found = findCommunityInRegistry(pkc._updatingCommunities, lookup);
    // A caller that asked for a name follows the name. A by-key instance whose record claims a name that
    // resolves to another key never migrates, and resolves no name but the one its record claims. Joining it
    // through the key the caller passed alongside would pin the caller to that key, whether the contradicted
    // claim is the caller's name or another one. The caller opens an instance of its own instead, which
    // resolves the name it asked for and migrates.
    if (!found || !lookup.preferName || !lookup.name) return found;
    if (!isStringDomain(found.address) && found.nameResolved === false && found.name) return undefined;
    // Different key hints never prove a migration (#197, #332). A second name-only
    // loader can share the first one's lookup while its background verdict is pending,
    // but must not inherit an unverified hint even if that key has delivered a record.
    if (lookup.name === found.address && lookup.publicKey !== found.publicKey && found.nameResolved !== true) {
        if (lookup.publicKey !== undefined || found.nameResolved === false || !nameOnlySubscriptions.has(found)) return undefined;
    }
    return found;
}

export function findStartedCommunity(pkc: PKC, lookup: CommunityLookup): StartedCommunity | undefined {
    return findCommunityInRegistry(pkc._startedCommunities, lookup);
}

export function findUpdatingComment(pkc: PKC, lookup: CommentLookup): Comment | undefined {
    return findCommentInRegistry(pkc._updatingComments, lookup);
}

export function listUpdatingCommunities(pkc: PKC): TrackedCommunity[] {
    return listRegistryValues(pkc._updatingCommunities);
}

export function listStartedCommunities(pkc: PKC): StartedCommunity[] {
    return listRegistryValues(pkc._startedCommunities);
}

export function listUpdatingComments(pkc: PKC): Comment[] {
    return listRegistryValues(pkc._updatingComments);
}
