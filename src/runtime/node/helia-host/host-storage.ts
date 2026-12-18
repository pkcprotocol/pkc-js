import fs from "node:fs";
import path from "node:path";
import { FsBlockstore } from "blockstore-fs";
import { Key } from "interface-datastore";
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from "@libp2p/crypto/keys";
import type { PrivateKey } from "@libp2p/interface";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { RefCountedBlockstore } from "@pkcprotocol/refcounted-blockstore";
import { SqliteDatastore } from "./sqlite-datastore.js";

// What a PKC's Helia node needs to host communities (issue #708), on Node with a dataPath: a blockstore for the blocks
// its communities publish (kept while a community holds them, deleted an hour after), a persistent datastore, a peer key that survives restarts (provider records
// and later AutoTLS certificates are tied to it). In the browser there is none of this
// (runtime/browser/helia-host/host-storage.ts), and the node stays a reader.
export interface HeliaHostStorage {
    owned: RefCountedBlockstore;
    datastore: SqliteDatastore;
    privateKey: PrivateKey;
    close: () => Promise<void>;
}

const PEER_KEY = new Key("/pkc/libp2p-private-key");

// The IPNS records the node signs for its communities. Nobody can have a newer one
export const hostIpnsRecordKey = (ipnsName: string) => new Key("/pkc/ipns-record/" + ipnsName);
// The records it serves for others (an anchor's). Their owner may have published a newer one elsewhere since
export const foreignIpnsRecordKey = (ipnsName: string) => new Key("/pkc/foreign-ipns-record/" + ipnsName);

// A record this node signed for ipnsName, which it answers with as Kubo's namesys does, before any network
export function readHostIpnsRecord(storage: HeliaHostStorage, ipnsName: string): Uint8Array | undefined {
    const key = hostIpnsRecordKey(ipnsName);
    return storage.datastore.has(key) ? storage.datastore.get(key) : undefined;
}

// A record this node serves for someone else: a lower bound, never the answer on its own
export function readForeignIpnsRecord(storage: HeliaHostStorage, ipnsName: string): Uint8Array | undefined {
    const key = foreignIpnsRecordKey(ipnsName);
    return storage.datastore.has(key) ? storage.datastore.get(key) : undefined;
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
    const hostDir = path.join(dataPath, "helia");
    fs.mkdirSync(hostDir, { recursive: true });
    // Not under <dataPath>/blockstore, where every client's evicting cache has a directory named after its key: no key may
    // make a cache out of these blocks
    const ownedFiles = new FsBlockstore(path.join(hostDir, `${fileName}-owned-blocks`));
    await ownedFiles.open();
    const datastore = new SqliteDatastore(path.join(hostDir, `${fileName}.sqlite`));
    const owned = new RefCountedBlockstore({
        blockstore: ownedFiles,
        index: datastore.db,
        onError: (message, error) => log.error(message, error)
    });
    const privateKey = await loadOrCreatePeerKey(datastore);
    return {
        owned,
        datastore,
        privateKey,
        close: async () => {
            await owned.close();
            await ownedFiles.close();
            datastore.close();
        }
    };
}
