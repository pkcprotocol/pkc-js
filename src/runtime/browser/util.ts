import type { KuboRpcClient, NativeFunctions } from "../../types.js";
import { default as browserNativeFunctions } from "./native-functions.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
// kubo-rpc-client is dynamic-imported inside createKuboRpcClient (below) so it stays off the eager
// import path; only a PKC that actually constructs a kubo client pays for it.
import { importKeyIntoKuboNodeOnce, throwIfKeyImportArgsAreInvalid, type ImportSignerIntoKuboNodeOptions } from "../../kubo-key-import.js";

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

export async function importSignerIntoKuboNode({
    log,
    ...importOptions
}: ImportSignerIntoKuboNodeOptions & { log: Logger }): Promise<{ id: string; name: string } | undefined> {
    throwIfKeyImportArgsAreInvalid(importOptions);
    const importedKey = await importKeyIntoKuboNodeOnce(importOptions);
    if (importedKey) log("importSignerIntoKuboNode: Imported IPNS' signer", importedKey, "into kubo node", importOptions.kuboRpcClient.url);
    return importedKey;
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
