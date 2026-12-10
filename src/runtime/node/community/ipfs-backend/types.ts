import type { Logger } from "@pkcprotocol/pkc-logger";
import type { CID } from "multiformats/cid";
import type { IPNSRecord } from "ipns";
import type { CommunityIpfsType } from "../../../../community/types.js";
import type { LocalCommunity } from "../local-community.js";
import type { PostUpdatesBucketRow } from "../local-community/post-updates-bucket.js";
import type { PKCError } from "../../../../pkc-error.js";

// Everything a LocalCommunity needs from the IPFS node that hosts it (issue #708). Shared community code calls only
// this, so a Kubo host and an in-process Helia host run the same pkc-js code and differ only here.
//
// The operations are pkc-level, not Kubo's API: how a backend keeps a community's postUpdates tree, its keys or its
// blocks is its own business. Kubo's workarounds for a daemon it does not control (MFS swap recovery and loss
// detection, retries on RPC blips, the keystore, repo GC) live in the Kubo backend only.
//
// What stays in shared code: which cids a community still needs and when one is let go (the DB's pin bookkeeping,
// issue #671), and every decision about what to publish. A backend is told to pin or unpin, never asked whether to.
export interface CommunityIpfsBackend {
    readonly kind: "kubo" | "helia";

    // ---- Content ----

    // Adds `content` as a UnixFS file (CIDv0, as kubo's add defaults) and announces it to the routers. `provide`
    // "await" resolves after the announcement, "background" right after the add. Retries transient failures.
    addContent(args: {
        community: LocalCommunity;
        content: string;
        pin: boolean;
        provide: "await" | "background";
        log: Logger;
    }): Promise<{ path: string; cid: CID }>;

    // Stores and pins the block whose cid stands for each pubsub topic (`floodsub:<topic>`) and announces it, so peers
    // looking up the topic through the routers find this node. A topic that fails is logged and does not stop the
    // others; a node that cannot be used at all throws.
    storePubsubTopicRoutingBlocks(args: { community: LocalCommunity; pubsubTopics: string[]; log: Logger }): Promise<void>;

    // Whether `cid` is pinned. Used to tell whether a community's comments are still pinned after the node lost them.
    isPinned(args: { community: LocalCommunity; cid: string; log: Logger }): Promise<boolean>;

    // Unpins `cid` (recursively). "not-pinned" when it was not pinned to begin with; throws on any other failure.
    unpin(args: { community: LocalCommunity; cid: string }): Promise<"unpinned" | "not-pinned">;

    // Deletes the blocks of purged content outright. Returns the cids (as CIDv0 strings) that were removed.
    removeBlocks(args: { community: LocalCommunity; cids: string[]; log: Logger }): Promise<string[]>;

    // Reclaims the space of unpinned blocks when that is due. A no-op for a backend that deletes as it unpins.
    cleanUpRepoIfDue(args: { community: LocalCommunity; force?: boolean }): Promise<void>;

    // Re-announces the community's connection-critical cids when the node's browser-dialable addresses changed.
    reprovideOnAddressChangeIfDue(args: { community: LocalCommunity }): Promise<void>;

    // ---- IPNS ----

    // Makes the community's signer usable for publishing its IPNS record.
    ensureSignerKey(args: { community: LocalCommunity }): Promise<void>;

    // Forgets the community's signer key. Never throws: the key may not exist.
    removeSignerKey(args: { community: LocalCommunity; log: Logger }): Promise<void>;

    // Publishes the community's IPNS record pointing at `path`, at a sequence above the one stored in its DB (issue
    // #553) and above any the node holds itself.
    publishIpnsRecord(args: { community: LocalCommunity; path: string; ttl: string }): Promise<{ name: string; value: string }>;

    // The current IPNS record of `ipnsName` as the node sees it: its own record for its own name, or one fetched
    // from the network (an anchor). Throws when there is none.
    getIpnsRecord(args: { community: LocalCommunity; ipnsName: string }): Promise<IPNSRecord>;

    // Stores and serves a record signed by someone else (a delegated community's anchor record).
    putForeignIpnsRecord(args: { community: LocalCommunity; ipnsName: string; recordBytes: Uint8Array }): Promise<void>;

    // Stops serving the given names over IPNS-over-pubsub.
    cancelIpnsPubsubSubscriptions(args: { community: LocalCommunity; ipnsNames: (string | undefined)[] }): Promise<void>;

    // ---- State and errors ----

    // Sets the state of the node's client in community.clients, which users see ("publishing-ipns" while a cycle
    // publishes, "stopped" otherwise).
    setClientState(args: { community: LocalCommunity; state: "publishing-ipns" | "stopped" }): void;

    // When `error` is a failure to reach the node that the next cycle should simply retry (a dropped RPC connection),
    // the retriable error to report instead of it. Undefined for any other error, which fails the cycle.
    asRetriableConnectionError(args: { community: LocalCommunity; error: unknown }): PKCError | undefined;

    // ---- The community's postUpdates tree ----

    // Writes the given posts' CommentUpdate files into one bucket of the tree, and resolves once the tree holds them.
    writePostUpdatesBucket(args: { community: LocalCommunity; bucketPath: string; posts: PostUpdatesBucketRow[] }): Promise<void>;

    // The bucket cids for the community record's postUpdates, or undefined when there are none.
    calculatePostUpdates(args: { community: LocalCommunity }): Promise<CommunityIpfsType["postUpdates"]>;

    // Removes the paths queued in community._mfsPathsToRemove from the tree, and dequeues them. Returns the paths removed.
    removeQueuedTreePaths(args: { community: LocalCommunity; numOfRetries?: number }): Promise<string[]>;

    // Whether the community's tree exists at all (a node that lost it has to be given every CommentUpdate again).
    communityTreeExists(args: { community: LocalCommunity; log: Logger }): Promise<boolean>;

    // Moves the community's tree when the community is renamed. A tree that does not exist is not an error.
    moveCommunityTree(args: { community: LocalCommunity; oldAddress: string; newAddress: string }): Promise<void>;

    // Removes the community's whole tree (delete()).
    removeCommunityTree(args: { community: LocalCommunity; log: Logger }): Promise<void>;

    // The cid of the community's whole tree after its pending writes are in, for logging.
    flushCommunityTree(args: { community: LocalCommunity }): Promise<CID | undefined>;
}
