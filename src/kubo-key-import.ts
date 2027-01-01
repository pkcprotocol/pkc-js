import type { KuboRpcClient } from "./types.js";
import { PKCError } from "./pkc-error.js";

export type ImportSignerIntoKuboNodeOptions = {
    ipnsKeyName: string;
    ipfsKey: Uint8Array; // the private key as a libp2p protobuf
    kuboRpcClient: Pick<KuboRpcClient, "_client" | "url">;
};

export function throwIfKeyImportArgsAreInvalid({ ipnsKeyName, ipfsKey }: Pick<ImportSignerIntoKuboNodeOptions, "ipnsKeyName" | "ipfsKey">) {
    if (typeof ipnsKeyName !== "string") throw Error("ipnsKeyName needs to be defined before importing key into IPFS node");
    if (!ipfsKey || ipfsKey.constructor?.name !== "Uint8Array" || ipfsKey.byteLength <= 0)
        throw Error("ipfsKey needs to be defined before importing key into IPFS node");
}

// Asks the Kubo node once to import the key. Returns undefined when the node already has a key with that name.
// Throws ERR_FAILED_TO_IMPORT_IPFS_KEY when Kubo refuses the key, and the client's own error when Kubo gave no answer.
export async function importKeyIntoKuboNodeOnce({
    ipnsKeyName,
    ipfsKey,
    kuboRpcClient
}: ImportSignerIntoKuboNodeOptions): Promise<{ id: string; name: string } | undefined> {
    try {
        const { id, name } = await kuboRpcClient._client.key.import(ipnsKeyName, ipfsKey, { ipnsBase: "b58mh" });
        return { id, name };
    } catch (error) {
        // matched by name: kubo-rpc-client is only ever imported dynamically
        if (!(error instanceof Error) || error.name !== "HTTPError") throw error;
        // Kubo answers every failure with HTTP 500, so only its message tells this one apart
        if (error.message === `key with name '${ipnsKeyName}' already exists`) return undefined;
        const response = (error as Error & { response?: Response }).response;
        throw new PKCError("ERR_FAILED_TO_IMPORT_IPFS_KEY", {
            kuboRpcUrl: kuboRpcClient.url,
            status: response?.status,
            statusText: response?.statusText,
            kuboErrorMessage: error.message,
            ipnsKeyName
        });
    }
}
