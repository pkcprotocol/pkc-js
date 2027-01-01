import type { Logger } from "@pkcprotocol/pkc-logger";

// Browsers do not host communities: the libp2p-js node stays a reader (see runtime/node/helia-host/host-storage.ts)
export type HeliaHostStorage = never;

export async function createHeliaHostStorage(_args: { dataPath: string | undefined; key: string; log: Logger }): Promise<undefined> {
    return undefined;
}

export function readHostIpnsRecord(_storage: HeliaHostStorage, _ipnsName: string): undefined {
    return undefined;
}

export function readForeignIpnsRecord(_storage: HeliaHostStorage, _ipnsName: string): undefined {
    return undefined;
}
