// A challenge or a page sort was registered on, or removed from, a PKC instance (pkc.registerChallenges and the like,
// issue #775): its started communities that name it run their registry sync (registry-sync.ts).
//
// One listener per instance for all of its communities, attached when the first of them starts and left there: a
// listener per community would be as many listeners as there are communities on one emitter. A community is not
// synced here. It is flagged and its publish loop is woken, and the loop syncs it, where the sync has always run, so
// it cannot overlap a cycle.
import type { PKC } from "../../../../pkc/pkc.js";
import type { LocalCommunity } from "../local-community.js";
import { pageSortNamesOf } from "../page-sorts/index.js";

const followedInstances = new WeakSet<PKC>();

// Only a community this process runs has a publish loop to wake. The registry of started communities holds no other
// kind on an instance that is not an RPC client, and an RPC client's registries are its server's.
const runsItsOwnPublishLoop = (community: object): community is LocalCommunity =>
    typeof (community as Partial<LocalCommunity>)._requestRegistrySync === "function";

export function followRegistryChangesOf(pkc: PKC): void {
    if (followedInstances.has(pkc)) return;
    followedInstances.add(pkc);
    const requestSyncOfCommunitiesThat = (usesOneOf: (community: LocalCommunity, names: Set<string>) => boolean, names: string[]) => {
        const changed = new Set(names);
        for (const community of pkc._startedCommunities.values())
            if (runsItsOwnPublishLoop(community) && usesOneOf(community, changed)) community._requestRegistrySync();
    };
    pkc.on("challengeschange", ({ names }) =>
        requestSyncOfCommunitiesThat(
            (community, changed) =>
                (community.settings?.challenges ?? []).some(
                    (challenge) => typeof challenge.name === "string" && changed.has(challenge.name)
                ),
            names
        )
    );
    pkc.on("pagesortschange", ({ names }) =>
        requestSyncOfCommunitiesThat(
            (community, changed) => pageSortNamesOf(community.settings?.pages).some((name) => changed.has(name)),
            names
        )
    );
}
