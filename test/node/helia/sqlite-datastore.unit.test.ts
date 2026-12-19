import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Key } from "interface-datastore";
import { SqliteDatastore } from "../../../dist/node/runtime/node/helia-host/sqlite-datastore.js";

// The datastore of a Helia community host (issue #708)

describe("SqliteDatastore", () => {
    let dir: string;
    beforeEach(() => {
        dir = path.resolve(".tmp", `sqlite-datastore-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        fs.mkdirSync(dir, { recursive: true });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("a prefix query returns every key under the prefix, whatever characters follow it, and no other", async () => {
        const datastore = new SqliteDatastore(path.join(dir, "datastore.sqlite"));
        const under = ["/ns/a", "/ns/\uFFFF", "/ns/😀", "/ns/\u{10FFFF}x"];
        for (const key of [...under, "/ns", "/nr/z", "/nt/a", "/ns0"]) datastore.put(new Key(key), new Uint8Array([1]));
        const keys: string[] = [];
        for await (const key of datastore.queryKeys({ prefix: "/ns/" })) keys.push(key.toString());
        expect(keys.sort()).toEqual([...under].sort());
        const pairs: string[] = [];
        for await (const { key } of datastore.query({ prefix: "/ns/" })) pairs.push(key.toString());
        expect(pairs.sort()).toEqual([...under].sort());
        datastore.close();
    });

    // libp2p's peer store reads every peer with a pause between two of them. better-sqlite3 refuses any write, and
    // close(), on a connection with a statement still open, so a community's write in such a pause failed
    it("a write, or a close, while a query is halfway through works, and the query still returns every key", async () => {
        const datastore = new SqliteDatastore(path.join(dir, "datastore.sqlite"));
        // More than two of the pages a query reads at a time
        const stored = Array.from({ length: 600 }, (_, i) => `/peers/${String(i).padStart(4, "0")}`);
        datastore.putAll(stored.map((key) => ({ key: new Key(key), value: new Uint8Array([1]) })));
        const keys: string[] = [];
        for await (const { key } of datastore.query({ prefix: "/peers/" })) {
            keys.push(key.toString());
            datastore.put(new Key("/other"), new Uint8Array([keys.length % 256]));
        }
        expect(keys).toEqual(stored);

        const allKeys: string[] = [];
        for await (const key of datastore.queryKeys({})) {
            allKeys.push(key.toString());
            datastore.put(new Key("/other"), new Uint8Array([1]));
        }
        expect(allKeys).toEqual(["/other", ...stored]);

        for await (const _ of datastore.query({ prefix: "/peers/" })) {
            datastore.close();
            break;
        }
        expect(datastore.db.open).toBe(false);
    });
});
