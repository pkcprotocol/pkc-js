// Building blocks of the record-design simulator (issue #763). Nothing here talks to a daemon or holds a board in
// memory: each structure answers "which blocks does this change rewrite, and how large are they" for a structure of
// n entries, sampling the size of a block the first time it is touched. That keeps a 100M-comment board as cheap to
// simulate as a 100k one. validate.mjs builds the same structures exactly, at sizes where that fits, and compares.

// Byte sizes the model uses. Every one is an estimate of the encoded record; the real-Kubo track measures them.
export const BYTES = {
    comment: 1000, // a CommentIpfs block (the production board averages about 1 KB)
    update: 400, // a CommentUpdate with its own data only: counts, signature, the cids of its reply structures
    pageEntry: 117, // {"cid":"Qm...","updateCid":"Qm..."} in a page
    indexEntry: 55, // one page cid in an index node
    dirEntry: 92, // one UnixFS directory link: a 46-char name, a 34-byte cid, sizes and protobuf framing
    dirNode: 10, // UnixFS framing of a directory or shard node
    postFolder: 200, // postUpdates/<bucket>/<postCid>: two links (update, replies)
    authorRecord: 300,
    communityRecord: 80_000 // with the embedded first page of ~50 posts and its authors' records
};

export function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// 32-bit string hash (FNV-1a with a final avalanche), for deterministic per-node sampling
export function hash32(text, seed = 0) {
    let h = (0x811c9dc5 ^ seed) >>> 0;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b) >>> 0;
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
}

function sampleBinomial(n, p, random) {
    if (n <= 0) return 0;
    const mean = n * p;
    if (mean < 30) {
        // Poisson by inversion: p is small wherever this is called (1 / fanout)
        const limit = Math.exp(-mean);
        let k = 0;
        let product = random();
        while (product > limit) {
            k++;
            product *= random();
        }
        return Math.min(k, n);
    }
    const u1 = Math.max(random(), 1e-12);
    const normal = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * random());
    return Math.max(0, Math.min(n, Math.round(mean + normal * Math.sqrt(mean * (1 - p)))));
}

// How many of `fanout` slots are taken when k keys land in them uniformly
function occupiedSlots(k, fanout, random) {
    if (k >= fanout * 12) return fanout;
    if (k > 4000) return Math.round(fanout * (1 - Math.pow(1 - 1 / fanout, k)));
    const taken = new Set();
    for (let i = 0; i < k; i++) taken.add(Math.floor(random() * fanout));
    return taken.size;
}

// A UnixFS directory of n entries keyed by name. Below `shardAtBytes` it is one block that lists every entry, so any
// change rewrites the whole block. Above it, it is a HAMT: a slot of a shard holds an entry, or a child shard when
// two or more names share that hash prefix, and a change rewrites the shards on the path of that name only.
export class Folder {
    constructor({ id, entries, fanout = 256, shardAtBytes = 262_144, entryBytes = BYTES.dirEntry, plainEntryBytes = 80 }) {
        this.id = id;
        this.entries = entries;
        this.fanout = fanout;
        this.entryBytes = entryBytes;
        // Kubo decides on an estimate of the directory size: name length plus cid length per link
        this.sharded = entries * plainEntryBytes > shardAtBytes;
        this._keysUnder = new Map([["", entries]]);
        this._bytes = new Map();
    }

    _nodeBytes(prefix) {
        let bytes = this._bytes.get(prefix);
        if (bytes === undefined) {
            const random = mulberry32(hash32(this.id + "#" + prefix, 7));
            bytes = BYTES.dirNode + occupiedSlots(this._keysUnder.get(prefix), this.fanout, random) * this.entryBytes;
            this._bytes.set(prefix, bytes);
        }
        return bytes;
    }

    // The blocks on the way to `name`, root first: [{ id, bytes }]. The same list is what a change to that entry
    // rewrites and what a reader fetches, one round trip per block, to look the entry up.
    path(name) {
        if (!this.sharded) return [{ id: this.id, bytes: BYTES.dirNode + this.entries * this.entryBytes }];
        const nodes = [];
        let prefix = "";
        const bitsPerLevel = Math.log2(this.fanout);
        for (let level = 0; level < 12; level++) {
            nodes.push({ id: this.id + "/" + prefix, bytes: this._nodeBytes(prefix) });
            const digit = (hash32(name, level + 1) >>> (32 - bitsPerLevel)).toString(36);
            const child = prefix + digit + ".";
            let keys = this._keysUnder.get(child);
            if (keys === undefined) {
                const random = mulberry32(hash32(this.id + "#" + child, 3));
                // this name is under the child; each of the other keys of the parent is too with probability 1/fanout
                keys = 1 + sampleBinomial(this._keysUnder.get(prefix) - 1, 1 / this.fanout, random);
                this._keysUnder.set(child, keys);
            }
            if (keys < 2) break; // the slot holds the entry itself
            prefix = child;
        }
        return nodes;
    }
}

// An ordered list of n entries cut into pages. A page ends at an entry whose own hash says so (one entry in
// `pageEntries` on average), so the cuts travel with the entries: an insert or a removal changes the page it lands in
// and no other. The pages are listed by an index tree of `indexFanout` children per node.
export class PagedList {
    constructor({ id, entries, pageEntries = 50, indexFanout = 256, entryBytes = BYTES.pageEntry }) {
        this.id = id;
        this.entries = entries;
        this.pageEntries = pageEntries;
        this.indexFanout = indexFanout;
        this.entryBytes = entryBytes;
        this.pages = Math.max(1, Math.round(entries / pageEntries));
        // a list of one page is that page, with no index above it
        this.indexLevels = this.pages <= 1 ? 0 : Math.max(1, Math.ceil(Math.log(this.pages) / Math.log(indexFanout)));
    }

    _pageBytes(page) {
        if (this.pages <= 1) return this.entries * this.entryBytes;
        // page lengths are geometric with the configured mean
        const u = Math.max(mulberry32(hash32(this.id + "#" + page, 11))(), 1e-12);
        const length = 1 + Math.floor(Math.log(u) / Math.log(1 - 1 / this.pageEntries));
        return length * this.entryBytes;
    }

    _indexNodes(page) {
        const nodes = [];
        for (let level = 1; level <= this.indexLevels; level++) {
            const span = Math.pow(this.indexFanout, level);
            const children = Math.min(this.indexFanout, Math.ceil(this.pages / (span / this.indexFanout)));
            nodes.push({ id: `${this.id}/ix${level}/${Math.floor(page / span)}`, bytes: children * BYTES.indexEntry });
        }
        return nodes.reverse(); // root first
    }

    // The blocks that hold the entry at `rank` (0 = first): the index nodes root first, then the page
    path(rank) {
        const page = Math.min(this.pages - 1, Math.floor(rank / this.pageEntries));
        return [...this._indexNodes(page), { id: `${this.id}/pg/${page}`, bytes: this._pageBytes(page) }];
    }
}

// What one publish cycle rewrites: blocks deduplicated by id (two changes under one shard rewrite it once),
// signatures, and the bytes of both.
export class Cycle {
    constructor() {
        this.blocks = new Map();
        this.signatures = 0;
    }
    write(nodes) {
        for (const node of nodes) this.blocks.set(node.id, node.bytes);
    }
    writeBlock(id, bytes) {
        this.blocks.set(id, bytes);
    }
    sign(count = 1) {
        this.signatures += count;
    }
    totals() {
        let bytes = 0;
        for (const size of this.blocks.values()) bytes += size;
        return { blocks: this.blocks.size, bytes, signatures: this.signatures };
    }
}
