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
});
