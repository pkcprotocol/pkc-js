import type { AbortOptions } from "@libp2p/interface";
import type { BlockstoreCid, ChildBlockstore } from "./lru-blockstore.js";

type AwaitIterable<T> = Iterable<T> | AsyncIterable<T>;

// The blockstore of a Helia node that hosts communities (issue #708): two tiers.
//
//   owned  the blocks the node's communities published (records, pages, comments, CommentUpdates). Never evicted;
//          written only through putOwned, by the host.
//   cache  everything the node fetched while reading, in the size-capped LRU (#240). Helia's own puts (bitswap
//          fetches) land here.
//
// Reads look in owned first, so bitswap serves a host's blocks to peers, and a host reading its own community never
// fetches. Marked in #708 as something to replace with one store if the benchmarks call for it.
export class TieredBlockstore {
    readonly owned: ChildBlockstore;
    readonly cache: ChildBlockstore & {
        putMany?: unknown;
    };

    // Told of every block that enters or leaves the owned tier (the host keeps an index of them, see OwnedBlockIndex)
    private readonly ownedIndex: { add(multihash: Uint8Array): void; delete(multihash: Uint8Array): void } | undefined;

    constructor({
        owned,
        cache,
        ownedIndex
    }: {
        owned: ChildBlockstore;
        cache: ChildBlockstore;
        ownedIndex?: { add(multihash: Uint8Array): void; delete(multihash: Uint8Array): void };
    }) {
        this.owned = owned;
        this.cache = cache;
        this.ownedIndex = ownedIndex;
    }

    async has(cid: BlockstoreCid, options?: AbortOptions): Promise<boolean> {
        return (await this.owned.has(cid, options)) || (await this.cache.has(cid, options));
    }

    // Helia's writes: blocks fetched from the network
    async put(cid: BlockstoreCid, val: Uint8Array | AwaitIterable<Uint8Array>, options?: AbortOptions) {
        // A block the host already owns needs no second copy in the cache
        if (await this.owned.has(cid, options)) return cid;
        await this.cache.put(cid, val, options);
        return cid;
    }

    // The host's writes: what its communities publish
    async putOwned(cid: BlockstoreCid, bytes: Uint8Array, options?: AbortOptions) {
        await this.owned.put(cid, bytes, options);
        this.ownedIndex?.add(cid.multihash.bytes);
        return cid;
    }

    async *get(cid: BlockstoreCid, options?: AbortOptions): AsyncGenerator<Uint8Array> {
        if (await this.owned.has(cid, options)) yield* this.owned.get(cid, options);
        else yield* this.cache.get(cid, options);
    }

    async getBytes(cid: BlockstoreCid, options?: AbortOptions): Promise<Uint8Array> {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of this.get(cid, options)) {
            chunks.push(chunk);
            size += chunk.byteLength;
        }
        if (chunks.length === 1) return chunks[0];
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return bytes;
    }

    async delete(cid: BlockstoreCid, options?: AbortOptions): Promise<void> {
        if (await this.owned.has(cid, options)) {
            await this.owned.delete(cid, options);
            this.ownedIndex?.delete(cid.multihash.bytes);
        }
        if (await this.cache.has(cid, options)) await this.cache.delete(cid, options);
    }

    async *putMany(source: AwaitIterable<{ cid: BlockstoreCid; bytes: Uint8Array | AwaitIterable<Uint8Array> }>, options?: AbortOptions) {
        for await (const { cid, bytes } of source) {
            await this.put(cid, bytes, options);
            yield cid;
        }
    }

    async *getMany(source: AwaitIterable<BlockstoreCid>, options?: AbortOptions) {
        for await (const cid of source) yield { cid, bytes: this.get(cid, options) };
    }

    async *deleteMany(source: AwaitIterable<BlockstoreCid>, options?: AbortOptions) {
        for await (const cid of source) {
            await this.delete(cid, options);
            yield cid;
        }
    }

    async *getAll(options?: AbortOptions) {
        yield* this.owned.getAll(options);
        yield* this.cache.getAll(options);
    }
}
