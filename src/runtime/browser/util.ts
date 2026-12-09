import type { KuboRpcClient, NativeFunctions } from "../../types.js";
import { default as browserNativeFunctions } from "./native-functions.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
// kubo-rpc-client is dynamic-imported inside createKuboRpcClient (below) so it stays off the eager
// import path; only a PKC that actually constructs a kubo client pays for it.
import { PKCError } from "../../pkc-error.js";

// Functions should not be called in browser
export const getDefaultDataPath = () => undefined;

export const mkdir = () => {
    throw Error("mkdir should not be called in browser");
};

export const listCommunities = () => {
    throw Error("listCommunities should not be called in browser");
};

export const isLocalCommunityAddress = (): boolean => {
    throw Error("isLocalCommunityAddress should not be called in browser");
};

export const findLocalCommunityAddress = (): string | undefined => {
    throw Error("findLocalCommunityAddress should not be called in browser");
};

export const registerLocalCommunity = () => {
    throw Error("registerLocalCommunity should not be called in browser");
};

export const markLocalCommunityDbAsBeingWritten = (): (() => void) => {
    throw Error("markLocalCommunityDbAsBeingWritten should not be called in browser");
};

export const monitorCommunitiesDirectory = () => {
    throw Error("monitorCommunitiesDirectory should not be called in browser");
};

export const tryToDeleteCommunitiesThatFailedToBeDeletedBefore = () => {
    throw Error("tryToDeleteCommunitiesThatFailedToBeDeletedBefore should not be called in browser");
};

export async function importSignerIntoKuboNode(ipnsKeyName: string, ipfsKey: Uint8Array, ipfsNode: KuboRpcClient["_clientOptions"]) {
    const data = new FormData();
    if (typeof ipnsKeyName !== "string") throw Error("ipnsKeyName needs to be defined before importing key into IPFS node");
    if (!ipfsKey || ipfsKey.constructor?.name !== "Uint8Array" || ipfsKey.byteLength <= 0)
        throw Error("ipfsKey needs to be defined before importing key into IPFS node");

    // create a fresh ArrayBuffer-backed view to avoid SharedArrayBuffer issues
    const normalizedKey = Uint8Array.from(ipfsKey);
    data.append("file", new Blob([normalizedKey.buffer]));
    const nodeUrl = ipfsNode.url;
    if (!nodeUrl) throw Error(`Can't figure out ipfs node URL from ipfsNode (${JSON.stringify(ipfsNode)}`);
    const url = `${nodeUrl}/key/import?arg=${ipnsKeyName}&ipns-base=b58mh`;
    const res = await fetch(url, {
        method: "POST",
        body: data,
        headers: ipfsNode.headers
    });

    if (res.status !== 200)
        throw new PKCError("ERR_FAILED_TO_IMPORT_IPFS_KEY", { url, status: res.status, statusText: res.statusText, ipnsKeyName });
    const resJson = (await res.json()) as { Id: string; Name: string };

    return { id: resJson.Id, name: resJson.Name };
}

export async function createKuboRpcClient(
    kuboRpcClientOptions: KuboRpcClient["_clientOptions"],
    log: Logger
): Promise<KuboRpcClient["_client"]> {
    log("createKuboRpcClient: Creating a new ipfs client on browser with options", kuboRpcClientOptions);
    const { create: CreateKuboRpcClient } = await import("@pkcprotocol/kubo-rpc-client");

    const kuboRpcClient = CreateKuboRpcClient({
        ...kuboRpcClientOptions
    });

    return kuboRpcClient;
}

export const nativeFunctions: NativeFunctions = browserNativeFunctions;
export const setNativeFunctions = (newNativeFunctions: Partial<NativeFunctions>) => {
    if (!newNativeFunctions) throw Error(`User passed an undefined object to setNativeFunctions`);
    //@ts-expect-error
    for (const i in newNativeFunctions) nativeFunctions[i] = newNativeFunctions[i];
};
