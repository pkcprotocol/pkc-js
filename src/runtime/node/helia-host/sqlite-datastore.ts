import Database, { type Database as BetterSqlite3Database, type Statement } from "better-sqlite3";
import { BaseDatastore } from "datastore-core";
import { Key, type KeyQuery, type Pair, type Query } from "interface-datastore";
import { NotFoundError } from "interface-store";
import type { Logger } from "@pkcprotocol/pkc-logger";

// The datastore of a PKC's Helia node when it hosts communities (issue #708): IPNS records, each community's
// postUpdates tree, the node's peer key, libp2p's peer store. One SQLite file per PKC, through better-sqlite3, which
// pkc-js ships already. Synchronous like the rest of our SQLite use: each call is a single indexed statement.
//
// Marked in #708 as something to replace if the benchmarks show it matters.
// The multihashes of the blocks the node's communities published (the owned tier of TieredBlockstore), so the 22h full
// reprovide lists them without reading a single block back from disk, and later retention can count references to them.
const OWNED_BLOCK_INDEX_BATCH = 1000;
const OWNED_BLOCK_INDEX_FLUSH_MS = 100;
// After a write that failed (a full disk): its adds are kept, and tried again this much later
const OWNED_BLOCK_INDEX_RETRY_MS = 5000;

export class OwnedBlockIndex {
    private readonly insert: Statement<[Uint8Array]>;
    private readonly remove: Statement<[Uint8Array]>;
    private readonly countAll: Statement<[], { count: number }>;
    private readonly page: Statement<[Uint8Array, number], { multihash: Buffer }>;
    private readonly writeBatch: (adds: Uint8Array[]) => void;
    // Adds wait here and are written in one transaction, every 1,000 or 100 ms after the first: a transaction per block
    // cost as much as storing the block, and blocks are stored one await apart, so a per-tick batch held one add. A
    // block whose add is lost to a crash was announced when it was stored; only the 22h reprovide misses it.
    private pendingAdds: Uint8Array[] = [];
    private flushTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        db: BetterSqlite3Database,
        private readonly log: Logger
    ) {
        db.exec("CREATE TABLE IF NOT EXISTS owned_blocks (multihash BLOB PRIMARY KEY) WITHOUT ROWID");
        this.insert = db.prepare("INSERT OR IGNORE INTO owned_blocks (multihash) VALUES (?)");
        this.remove = db.prepare("DELETE FROM owned_blocks WHERE multihash = ?");
        this.countAll = db.prepare("SELECT COUNT(*) AS count FROM owned_blocks");
        this.page = db.prepare("SELECT multihash FROM owned_blocks WHERE multihash > ? ORDER BY multihash LIMIT ?");
        this.writeBatch = db.transaction((adds: Uint8Array[]) => {
            for (const multihash of adds) this.insert.run(multihash);
        });
    }

    add(multihash: Uint8Array): void {
        this.pendingAdds.push(multihash);
        if (this.pendingAdds.length >= OWNED_BLOCK_INDEX_BATCH) this.flush();
        else if (!this.flushTimer) this.scheduleFlush(OWNED_BLOCK_INDEX_FLUSH_MS);
    }

    private scheduleFlush(delayMs: number): void {
        this.flushTimer = setTimeout(() => {
            try {
                this.flush();
            } catch (e) {
                // Nobody awaits this write, and an error thrown out of a timer ends the process
                this.log.error("Failed to write", this.pendingAdds.length, "blocks to the owned block index, will retry", e);
                this.scheduleFlush(OWNED_BLOCK_INDEX_RETRY_MS);
            }
        }, delayMs);
        this.flushTimer.unref?.();
    }

    // Writes the adds still waiting. Every read flushes first, so a reader never misses a block that was stored
    flush(): void {
        if (this.flushTimer) clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        if (this.pendingAdds.length === 0) return;
        this.writeBatch(this.pendingAdds);
        // Only once they are written: a batch that throws stays for the next flush
        this.pendingAdds = [];
    }

    delete(multihash: Uint8Array): void {
        this.flush();
        this.remove.run(multihash);
    }

    count(): number {
        this.flush();
        return this.countAll.get()!.count;
    }

    // Every multihash, pageSize at a time, in key order: each page is one short indexed read, and the caller can yield
    // to the event loop between pages
    *pages(pageSize: number): Generator<Uint8Array[]> {
        this.flush();
        let after: Uint8Array = new Uint8Array(0);
        while (true) {
            const rows = this.page.all(after, pageSize);
            if (rows.length === 0) return;
            const page = rows.map((row) => new Uint8Array(row.multihash));
            yield page;
            after = page[page.length - 1];
        }
    }
}

export class SqliteDatastore extends BaseDatastore {
    readonly ownedBlocks: OwnedBlockIndex;
    private readonly db: BetterSqlite3Database;
    private readonly statements: {
        put: Statement<[string, Uint8Array]>;
        get: Statement<[string], { value: Buffer }>;
        has: Statement<[string], { found: number }>;
        delete: Statement<[string]>;
        all: Statement<[], { key: string; value: Buffer }>;
        allWithPrefix: Statement<[string, string], { key: string; value: Buffer }>;
        keys: Statement<[], { key: string }>;
        keysWithPrefix: Statement<[string, string], { key: string }>;
    };

    constructor(path: string, log: Logger) {
        super();
        this.db = new Database(path);
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("synchronous = NORMAL");
        this.db.exec("CREATE TABLE IF NOT EXISTS datastore (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID");
        this.ownedBlocks = new OwnedBlockIndex(this.db, log);
        this.statements = {
            put: this.db.prepare("INSERT INTO datastore (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
            get: this.db.prepare("SELECT value FROM datastore WHERE key = ?"),
            has: this.db.prepare("SELECT 1 AS found FROM datastore WHERE key = ?"),
            delete: this.db.prepare("DELETE FROM datastore WHERE key = ?"),
            all: this.db.prepare("SELECT key, value FROM datastore ORDER BY key"),
            // A prefix range rather than LIKE: keys may hold % and _
            allWithPrefix: this.db.prepare("SELECT key, value FROM datastore WHERE key >= ? AND key < ? ORDER BY key"),
            keys: this.db.prepare("SELECT key FROM datastore ORDER BY key"),
            keysWithPrefix: this.db.prepare("SELECT key FROM datastore WHERE key >= ? AND key < ? ORDER BY key")
        };
    }

    override put(key: Key, value: Uint8Array): Key {
        this.statements.put.run(key.toString(), value);
        return key;
    }

    override get(key: Key): Uint8Array {
        const row = this.statements.get.get(key.toString());
        if (!row) throw new NotFoundError(`No value for key ${key.toString()}`);
        return new Uint8Array(row.value.buffer, row.value.byteOffset, row.value.byteLength);
    }

    override has(key: Key): boolean {
        return this.statements.has.get(key.toString()) !== undefined;
    }

    override delete(key: Key): void {
        this.statements.delete.run(key.toString());
    }

    // Several writes in one transaction, so a crash leaves all of them or none
    putAll(pairs: Pair[]): void {
        this.db.transaction(() => {
            for (const { key, value } of pairs) this.statements.put.run(key.toString(), value);
        })();
    }

    override *_all(q: Query): Generator<Pair> {
        const rows =
            q.prefix === undefined ? this.statements.all.iterate() : this.statements.allWithPrefix.iterate(...prefixRange(q.prefix));
        for (const row of rows) yield { key: new Key(row.key), value: new Uint8Array(row.value) };
    }

    override *_allKeys(q: KeyQuery): Generator<Key> {
        const rows =
            q.prefix === undefined ? this.statements.keys.iterate() : this.statements.keysWithPrefix.iterate(...prefixRange(q.prefix));
        for (const row of rows) yield new Key(row.key);
    }

    close(): void {
        if (this.db.open) {
            try {
                this.ownedBlocks.flush();
            } finally {
                this.db.close();
            }
        }
    }
}

// [prefix, the first string after every string that starts with prefix). Datastore keys are UTF-8 text, which SQLite orders
// by code point, so that is the prefix with its last code point moved up by one ("/ns/" -> "/ns0").
function prefixRange(prefix: string): [string, string] {
    const codePoints = Array.from(prefix, (char) => char.codePointAt(0)!);
    // Nothing comes after the highest code point, so the one before it moves up instead
    while (codePoints[codePoints.length - 1] === 0x10ffff) codePoints.pop();
    // No prefix to speak of: an upper bound above every key, which all start with "/"
    if (codePoints.length === 0) return [prefix, "0"];
    const last = codePoints[codePoints.length - 1];
    codePoints[codePoints.length - 1] = last === 0xd7ff ? 0xe000 : last + 1; // surrogates are not characters
    return [prefix, String.fromCodePoint(...codePoints)];
}
