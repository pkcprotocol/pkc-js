import Database, { type Database as BetterSqlite3Database, type Statement } from "better-sqlite3";
import { BaseDatastore } from "datastore-core";
import { Key, type KeyQuery, type Pair, type Query } from "interface-datastore";
import { NotFoundError } from "interface-store";

// How many rows a query reads at a time
const QUERY_PAGE_SIZE = 256;

// The datastore of a PKC's Helia node when it hosts communities (issue #708): IPNS records, each community's
// postUpdates tree, the node's peer key, libp2p's peer store. One SQLite file per PKC, through better-sqlite3, which
// pkc-js ships already. Synchronous like the rest of our SQLite use: each call is a single indexed statement.
//
// Marked in #708 as something to replace if the benchmarks show it matters.
export class SqliteDatastore extends BaseDatastore {
    // Shared with the index of the owned blocks (host-storage.ts), so a community's tree and the holds on it change in one
    // transaction
    readonly db: BetterSqlite3Database;
    private readonly statements: {
        put: Statement<[string, Uint8Array]>;
        get: Statement<[string], { value: Buffer }>;
        has: Statement<[string], { found: number }>;
        delete: Statement<[string]>;
        page: Statement<[string, string, number], { key: string; value: Buffer }>;
        pageOfKeys: Statement<[string, string, number], { key: string }>;
    };

    constructor(path: string) {
        super();
        this.db = new Database(path);
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("synchronous = NORMAL");
        this.db.exec("CREATE TABLE IF NOT EXISTS datastore (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID");
        this.statements = {
            put: this.db.prepare("INSERT INTO datastore (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
            get: this.db.prepare("SELECT value FROM datastore WHERE key = ?"),
            has: this.db.prepare("SELECT 1 AS found FROM datastore WHERE key = ?"),
            delete: this.db.prepare("DELETE FROM datastore WHERE key = ?"),
            page: this.db.prepare("SELECT key, value FROM datastore WHERE key >= ? AND key < ? ORDER BY key LIMIT ?"),
            pageOfKeys: this.db.prepare("SELECT key FROM datastore WHERE key >= ? AND key < ? ORDER BY key LIMIT ?")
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
        for (const row of inPages(q.prefix, (from, end) => this.statements.page.all(from, end, QUERY_PAGE_SIZE)))
            yield { key: new Key(row.key), value: new Uint8Array(row.value) };
    }

    override *_allKeys(q: KeyQuery): Generator<Key> {
        for (const row of inPages(q.prefix, (from, end) => this.statements.pageOfKeys.all(from, end, QUERY_PAGE_SIZE)))
            yield new Key(row.key);
    }

    close(): void {
        if (this.db.open) this.db.close();
    }
}

// The rows under a prefix, or all of them, read a page at a time and never through Statement.iterate(). A caller may pause
// between two rows for as long as it likes (libp2p's peer store does), and better-sqlite3 refuses every write, and
// close(), on a connection that has a statement open.
function* inPages<Row extends { key: string }>(prefix: string | undefined, readPage: (from: string, end: string) => Row[]) {
    // Without a prefix: every key starts with "/", and "0" is the character after it
    let [from, end] = prefix === undefined ? ["", "0"] : prefixRange(prefix);
    while (true) {
        const page = readPage(from, end);
        yield* page;
        if (page.length < QUERY_PAGE_SIZE) return;
        from = page[page.length - 1].key + "\0"; // the first string after that key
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
