// The CIDv0 that `ipfs add` (kubo defaults) gives a string, computed without storing any block.
// Every comment, page and record CID in the protocol is this hash, so its output must never change.
//
// Kept dependency-free on purpose (no runtime, no util.ts) so the light ./client entry (#178) and
// zod schema modules can import it without pulling in the runtime.
//
// The `unixfs-v0-2015` profile (IPIP-499) is the legacy layout: CIDv0, dag-pb leaves (no raw leaves),
// 256 KiB fixed chunks, balanced tree with 174 children per node. That is exactly what
// ipfs-only-hash 4 (ipfs-unixfs-importer 7) produced; test/node-and-browser/ipfs-cid.test.ts pins
// golden vectors captured from it (issue #658).
import { importer } from "ipfs-unixfs-importer";
import type { CID } from "multiformats/cid";

// Only the root CID is needed, so blocks are discarded as they are produced
const discardingBlockstore = {
    put: async (cid: CID) => cid,
    get: async (): Promise<never> => {
        throw new Error("calculateIpfsCid does not store blocks");
    }
};

const textEncoder = new TextEncoder();

export async function calculateIpfsCid(content: string): Promise<string> {
    let rootCid: CID | undefined;
    for await (const entry of importer([{ content: textEncoder.encode(content) }], discardingBlockstore, {
        profile: "unixfs-v0-2015"
    }))
        rootCid = entry.cid;
    if (!rootCid) throw new Error("ipfs-unixfs-importer produced no CID");
    return rootCid.toString();
}
