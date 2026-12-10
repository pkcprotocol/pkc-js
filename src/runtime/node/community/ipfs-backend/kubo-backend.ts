import retry from "retry";
import type { CID } from "multiformats/cid";
import {
    genToArray,
    getIpnsRecordInLocalKuboNode,
    removeBlocksFromKuboNode,
    removeMfsFilesSafely,
    retryKuboBlockPutPinAndProvidePubsubTopic,
    retryKuboIpfsAddAndProvide,
    statMfsPathSafely
} from "../../../../util.js";
import { cancelKuboIpnsPubsubSubscriptions } from "../../../../clients/kubo-ipns-pubsub.js";
import { importCommunitySignerIntoIpfsIfNeeded } from "../local-community/db-state.js";
import { calculateNewPostUpdates, publishIpnsRecordContinuingStoredSequence } from "../local-community/ipns-publishing.js";
import { cleanUpIpfsRepoIfDue, rmUnneededMfsPaths } from "../local-community/cleanup.js";
import { writePostUpdatesToBucket } from "../local-community/post-updates-bucket.js";
import { reprovideOnAddressChangeIfDue } from "../local-community/reprovide-on-address-change.js";
import { PKCError } from "../../../../pkc-error.js";
import { kuboRpcOriginOfConnectionFailure } from "../../kubo-rpc-connection-failure.js";
import type { LocalCommunity } from "../local-community.js";
import type { CommunityIpfsBackend } from "./types.js";

// The client is looked up on every call, never kept: tests swap and spy on the community's kubo client and on these
// util helpers, and a captured client would make those spies see nothing.
const kubo = (community: LocalCommunity) => community._clientsManager.getDefaultKuboRpcClient();

// pin.ls probe, retried like statMfsPathSafely (3 retries, 1s/2s/4s backoff). It does not tell transient errors
// (`fetch failed`, ECONNRESET, ETIMEDOUT...) from deterministic ones (ECONNREFUSED, 401...): those cost ~7s on the
// community start path before rethrowing, which matches every other Kubo RPC helper in util.ts. "is not pinned" is the
// answer, not a failure, and is never retried.
async function isPinnedInKubo({ community, cid, log }: Parameters<CommunityIpfsBackend["isPinned"]>[0]): Promise<boolean> {
    const numOfRetries = 3;
    return new Promise<boolean>((resolve, reject) => {
        const operation = retry.operation({ retries: numOfRetries, factor: 2, minTimeout: 1000 });
        operation.attempt(async (currentAttempt) => {
            try {
                await genToArray(kubo(community)._client.pin.ls({ paths: cid }));
                resolve(true);
            } catch (error) {
                if ((error as Error).message?.includes("is not pinned")) {
                    resolve(false);
                    return;
                }
                log.error(`Failed attempt ${currentAttempt}/${numOfRetries + 1} to check whether ${cid} is pinned:`, error);
                if (operation.retry(error as Error)) return;
                reject(operation.mainError() || error);
            }
        });
    });
}

export const kuboCommunityIpfsBackend: CommunityIpfsBackend = {
    kind: "kubo",

    async addContent({ community, content, pin, provide, log }) {
        const addRes = await retryKuboIpfsAddAndProvide({
            ipfsClient: kubo(community)._client,
            log,
            content,
            addOptions: { pin },
            provideOptions: { recursive: true },
            provideInBackground: provide === "background"
        });
        return { path: addRes.path, cid: addRes.cid };
    },

    async storePubsubTopicRoutingBlocks({ community, pubsubTopics, log }) {
        const kuboRpcClient = kubo(community)._client; // outside the loop: no kubo client is an error, not a topic's failure
        for (const pubsubTopic of pubsubTopics) {
            try {
                await retryKuboBlockPutPinAndProvidePubsubTopic({ ipfsClient: kuboRpcClient, log, pubsubTopic });
            } catch (error) {
                log.error("_providePubsubTopicRoutingCidsIfNeeded: Failed to reprovide pubsub topic routing block", {
                    topic: pubsubTopic,
                    error
                });
            }
        }
    },

    isPinned: isPinnedInKubo,

    async unpin({ community, cid }) {
        try {
            await kubo(community)._client.pin.rm(cid, { recursive: true });
            return "unpinned";
        } catch (e) {
            if ((<Error>e).message.startsWith("not pinned")) return "not-pinned";
            throw e;
        }
    },

    removeBlocks({ community, cids, log }) {
        return removeBlocksFromKuboNode({ ipfsClient: kubo(community)._client, log, cids, options: { force: true } });
    },

    cleanUpRepoIfDue({ community, force }) {
        return cleanUpIpfsRepoIfDue(community, force);
    },

    reprovideOnAddressChangeIfDue({ community }) {
        return reprovideOnAddressChangeIfDue(community);
    },

    ensureSignerKey({ community }) {
        return importCommunitySignerIntoIpfsIfNeeded(community);
    },

    async removeSignerKey({ community, log }) {
        const kuboRpcClient = kubo(community); // throws when the PKC has no kubo client, as delete() always did
        if (typeof community.signer?.ipnsKeyName !== "string") return;
        // The key may not exist on the kubo node
        try {
            await kuboRpcClient._client.key.rm(community.signer.ipnsKeyName);
        } catch (e) {
            log.error("delete: Failed to delete ipns key", community.signer.ipnsKeyName, e);
        }
    },

    async publishIpnsRecord({ community, path, ttl }) {
        const res = await publishIpnsRecordContinuingStoredSequence({ community, kuboRpcClient: kubo(community), path, ttl });
        return { name: res.name, value: res.value };
    },

    getIpnsRecord({ community, ipnsName }) {
        return getIpnsRecordInLocalKuboNode(kubo(community), ipnsName);
    },

    // name.publish cannot do this: it signs with a key from the node's keystore, and the record is signed by someone
    // else. routing.put takes the bytes as they are, forwards them to the delegated HTTP routers, and subscribes this
    // node to the name's ipns-over-pubsub topic so it serves the record to peers. allowOffline so a node with no
    // reachable router still stores and serves the record locally rather than failing the publish outright.
    async putForeignIpnsRecord({ community, ipnsName, recordBytes }) {
        for await (const _event of kubo(community)._client.routing.put(`/ipns/${ipnsName}`, recordBytes, { allowOffline: true }));
    },

    cancelIpnsPubsubSubscriptions({ community, ipnsNames }) {
        return cancelKuboIpnsPubsubSubscriptions({ kuboRpcClient: kubo(community), ipnsNames, log: community._log });
    },

    setClientState({ community, state }) {
        community._clientsManager.updateKuboRpcState(state, kubo(community).url);
    },

    // A request to Kubo that failed at the connection is a blip the next cycle tries again, not a failure of the
    // community: the error says so, and whoever follows the community keeps following it (issue #584)
    asRetriableConnectionError({ community, error }) {
        const kuboRpcOrigin = kuboRpcOriginOfConnectionFailure(error);
        if (kuboRpcOrigin === undefined) return undefined;
        return new PKCError("ERR_KUBO_RPC_CONNECTION_FAILED", {
            retriableError: true,
            kuboRpcUrl: kubo(community).url,
            kuboRpcOrigin,
            error
        });
    },

    writePostUpdatesBucket({ community, bucketPath, posts }) {
        return writePostUpdatesToBucket({ community, bucketPath, posts });
    },

    calculatePostUpdates({ community }) {
        return calculateNewPostUpdates(community);
    },

    removeQueuedTreePaths({ community, numOfRetries }) {
        return rmUnneededMfsPaths(community, { numOfRetries });
    },

    async communityTreeExists({ community, log }) {
        try {
            // Retries on transient Kubo connection errors so a daemon blip doesn't fail community.start()
            await statMfsPathSafely({ kuboRpcClient: kubo(community), path: `/${community.address}`, statOptions: { hash: true }, log });
            return true;
        } catch (e) {
            if (!(<Error>e).message.includes("file does not exist")) throw e;
            return false;
        }
    },

    async moveCommunityTree({ community, oldAddress, newAddress }) {
        try {
            await kubo(community)._client.files.mv(`/${oldAddress}`, `/${newAddress}`); // Could throw
        } catch (e) {
            if (e instanceof Error && e.message !== "file does not exist") {
                community._log.error(
                    "_movePostUpdatesFolderToNewAddress: Failed to move directory of post updates in MFS",
                    community.address,
                    e
                );
                throw e; // A critical error
            }
        }
    },

    async removeCommunityTree({ community, log }) {
        await removeMfsFilesSafely({ kuboRpcClient: kubo(community), paths: ["/" + community.address], log });
    },

    async flushCommunityTree({ community }): Promise<CID | undefined> {
        // Every swap has flushed already: this is for the folder's cid in logs
        return kubo(community)._client.files.flush(`/${community.address}`);
    }
};
