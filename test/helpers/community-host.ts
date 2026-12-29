import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { CID } from "multiformats/cid";
import { Key } from "interface-datastore";
import { unixfs } from "@helia/unixfs";
import type { LocalCommunity } from "../../dist/node/runtime/node/community/local-community.js";
import type { PKC } from "../../dist/node/pkc/pkc.js";
import type { InputPKCOptions } from "../../dist/node/types.js";
import type { Libp2pJsClient } from "../../dist/node/helia/libp2pjsClient.js";
import { isHeliaHostTestMode } from "../../dist/node/test/test-util.js";
import { getCommunityIpfsBackend } from "../../dist/node/runtime/node/community/ipfs-backend/index.js";
import { itSkipIfRpc, describeSkipIfRpc } from "./conditional-tests.js";

// What a community's host holds, asked of the host itself: the test server's Kubo, or the PKC's own libp2p-js (Helia) node
// under PKC_TEST_COMMUNITY_HOST=helia (issue #708). Not over RPC, where the host is in another process.

// For a test about Kubo itself: its API, its MFS, its daemon. Say above each use why it has no counterpart on Helia
export const itOnKuboHostOnly = isHeliaHostTestMode() ? itSkipIfRpc.skip : itSkipIfRpc;
export const describeOnKuboHostOnly = isHeliaHostTestMode() ? describeSkipIfRpc.skip : describeSkipIfRpc;

function heliaHostOf(pkc: PKC) {
    const client: Libp2pJsClient | undefined = Object.values(pkc.clients.libp2pJsClients)[0];
    return client?._host;
}

// Where a Helia host keeps the cids of a community's postUpdates buckets (helia-backend.ts)
const treeKeyOf = (address: string) => new Key("/pkc/post-updates-tree/" + address);

const kuboOf = (pkc: PKC) => Object.values(pkc.clients.kuboRpcClients)[0]._client;

// Whether the host keeps the block of this cid, for any of its communities
export async function isPinnedByHost({ pkc, cid }: { pkc: PKC; cid: string }): Promise<boolean> {
    const heliaHost = heliaHostOf(pkc);
    if (heliaHost) return heliaHost.storage.owned.isReferenced(CID.parse(cid));
    try {
        for await (const _ of kuboOf(pkc).pin.ls({ paths: cid })) return true;
        return false;
    } catch (e) {
        if ((e as Error).message.includes("is not pinned")) return false;
        throw e;
    }
}

// The size of a file in the community's postUpdates tree ("/<address>/postUpdates/<bucket>/<post cid>/update"),
// undefined when there is no such file
export async function hostedPostUpdateSize({ community, path }: { community: LocalCommunity; path: string }): Promise<number | undefined> {
    const heliaHost = heliaHostOf(community._pkc);
    if (!heliaHost) {
        try {
            return (await kuboOf(community._pkc).files.stat(path)).size;
        } catch (e) {
            if ((e as Error).message === "file does not exist") return undefined;
            throw e;
        }
    }
    const [address, , bucket, ...pathInBucket] = path.split("/").filter(Boolean);
    const key = treeKeyOf(address);
    if (!heliaHost.storage.datastore.has(key)) return undefined;
    const tree = JSON.parse(new TextDecoder().decode(heliaHost.storage.datastore.get(key))) as { buckets: Record<string, string> };
    if (!tree.buckets[bucket]) return undefined;
    let size = 0;
    try {
        const files = unixfs({ blockstore: heliaHost.storage.owned });
        for await (const chunk of files.cat(CID.parse(tree.buckets[bucket]), { path: pathInBucket.join("/") })) size += chunk.byteLength;
    } catch (e) {
        // The directory has no such entry. A missing block is another NotFoundError, and a real failure
        if ((e as Error).message.startsWith("No link ")) return undefined;
        throw e;
    }
    return size;
}

// The pubsub topics the host is subscribed to
export async function subscribedTopicsOfHost(pkc: PKC): Promise<string[]> {
    if (heliaHostOf(pkc)) return Object.values(pkc.clients.libp2pJsClients)[0]._helia.libp2p.services.pubsub.getTopics();
    return Object.values(pkc.clients.pubsubKuboRpcClients)[0]._client.pubsub.ls();
}

// Whether the host has a postUpdates tree under this address, whatever is in it
export async function hostHasTreeOf({ pkc, address }: { pkc: PKC; address: string }): Promise<boolean> {
    const heliaHost = heliaHostOf(pkc);
    if (heliaHost) return heliaHost.storage.datastore.has(treeKeyOf(address));
    try {
        await kuboOf(pkc).files.stat("/" + address);
        return true;
    } catch (e) {
        if ((e as Error).message === "file does not exist") return false;
        throw e;
    }
}

// For a test's cleanup of a tree that no community owns any more
export async function removeTreeFromHostIfAny({ pkc, address }: { pkc: PKC; address: string }): Promise<void> {
    if (!(await hostHasTreeOf({ pkc, address }))) return;
    const heliaHost = heliaHostOf(pkc);
    if (heliaHost) heliaHost.storage.datastore.delete(treeKeyOf(address));
    else await kuboOf(pkc).files.rm("/" + address, { recursive: true });
}

// The IPFS options for an RPC server of the test's own that hosts as this PKC does. On Helia it gets a node of its own: the
// PKC's node keeps what it hosts under the PKC's dataPath, not the server's. It brings the PKC's routers too, which a node
// cannot start without
export function ipfsOptionsForRpcServer(
    pkc: PKC
): Pick<InputPKCOptions, "kuboRpcClientsOptions" | "libp2pJsClientsOptions" | "httpRoutersOptions"> {
    if (!heliaHostOf(pkc)) return { kuboRpcClientsOptions: pkc.kuboRpcClientsOptions as InputPKCOptions["kuboRpcClientsOptions"] };
    return {
        kuboRpcClientsOptions: [],
        httpRoutersOptions: pkc.httpRoutersOptions as InputPKCOptions["httpRoutersOptions"],
        libp2pJsClientsOptions: pkc.libp2pJsClientsOptions!.map((options) => ({
            ...options,
            key: `rpc-server-of:${options.key}:${randomUUID()}`
        }))
    };
}

// For a test that gives its own nodes the test server's Kubo. Under PKC_TEST_COMMUNITY_HOST=helia it gives nothing, and
// mockPKC makes the node a Helia host: a Kubo host there is on mock pubsub, which the libp2p-js readers never see
export function kuboOptionsUnlessHeliaHost(kuboUrl = "http://localhost:15001/api/v0"): Pick<InputPKCOptions, "kuboRpcClientsOptions"> {
    return isHeliaHostTestMode() ? {} : { kuboRpcClientsOptions: [kuboUrl] };
}

// A spy on the host being given the community's signer key, which start() does once it goes online: Kubo's key import. A
// Helia host signs with the key itself and imports nothing, so there it is the step of start() that stands in its place
export function spyOnSignerKeyGivenToHost(community: LocalCommunity) {
    if (heliaHostOf(community._pkc)) return vi.spyOn(getCommunityIpfsBackend(community), "ensureSignerKey");
    return vi.spyOn(community._pkc._clientsManager.getDefaultKuboRpcClient()._client.key, "import");
}
