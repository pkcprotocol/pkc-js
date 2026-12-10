import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { FsBlockstore } from "blockstore-fs";
import { Key } from "interface-datastore";
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from "@libp2p/crypto/keys";
import type { PrivateKey } from "@libp2p/interface";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { SqliteDatastore } from "./sqlite-datastore.js";

// What a PKC's Helia node needs to host communities (issue #708), on Node with a dataPath: a blockstore for the blocks
// its communities publish (never evicted), a persistent datastore, a peer key that survives restarts (provider records
// and later AutoTLS certificates are tied to it), and an address to listen on. In the browser there is none of this
// (runtime/browser/helia-host/host-storage.ts), and the node stays a reader.
export interface HeliaHostStorage {
    owned: FsBlockstore;
    datastore: SqliteDatastore;
    privateKey: PrivateKey;
    listenAddrs: string[];
    close: () => Promise<void>;
}

const PEER_KEY = new Key("/pkc/libp2p-private-key");

// The IPNS records the node publishes for its communities, or serves for others (an anchor's)
export const hostIpnsRecordKey = (ipnsName: string) => new Key("/pkc/ipns-record/" + ipnsName);

// A record the node itself holds for ipnsName, which it answers with as Kubo's namesys does, before any network
export function readHostIpnsRecord(storage: HeliaHostStorage, ipnsName: string): Uint8Array | undefined {
    const key = hostIpnsRecordKey(ipnsName);
    return storage.datastore.has(key) ? storage.datastore.get(key) : undefined;
}
export const DEFAULT_HOST_LISTEN_PORT = 4002; // not Kubo's 4001, so both can run on one machine

// 4002 when it is free, else a port the OS picks: two PKCs on one machine (or in one test process) must not fail on it
async function pickListenPort(preferred: number): Promise<number> {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once("error", () => resolve(0));
        server.listen(preferred, "0.0.0.0", () => server.close(() => resolve(preferred)));
    });
}

async function loadOrCreatePeerKey(datastore: SqliteDatastore): Promise<PrivateKey> {
    if (datastore.has(PEER_KEY)) return privateKeyFromProtobuf(datastore.get(PEER_KEY));
    const privateKey = await generateKeyPair("Ed25519");
    datastore.put(PEER_KEY, privateKeyToProtobuf(privateKey));
    return privateKey;
}

export async function createHeliaHostStorage({
    dataPath,
    key,
    log
}: {
    dataPath: string | undefined;
    key: string;
    log: Logger;
}): Promise<HeliaHostStorage | undefined> {
    if (!dataPath) return undefined;
    // The key is any string the caller chose (slashes included), so it is encoded before it names files
    const fileName = encodeURIComponent(key);
    const owned = new FsBlockstore(path.join(dataPath, "blockstore", `${fileName}-owned`));
    await owned.open();
    const datastoreDir = path.join(dataPath, "helia");
    fs.mkdirSync(datastoreDir, { recursive: true });
    const datastore = new SqliteDatastore(path.join(datastoreDir, `${fileName}.sqlite`));
    const privateKey = await loadOrCreatePeerKey(datastore);
    const port = await pickListenPort(DEFAULT_HOST_LISTEN_PORT);
    if (port !== DEFAULT_HOST_LISTEN_PORT)
        log(`Port ${DEFAULT_HOST_LISTEN_PORT} is taken, the libp2p-js node of key ${key} listens on a port the OS picks`);
    return {
        owned,
        datastore,
        privateKey,
        listenAddrs: [`/ip4/0.0.0.0/tcp/${port}`],
        close: async () => {
            await owned.close();
            datastore.close();
        }
    };
}
