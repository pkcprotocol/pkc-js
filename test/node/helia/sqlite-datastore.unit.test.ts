import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import PkcLogger from "@pkcprotocol/pkc-logger";
import { Key } from "interface-datastore";
import { OwnedBlockIndex, SqliteDatastore } from "../../../dist/node/runtime/node/helia-host/sqlite-datastore.js";

// The datastore of a Helia community host (issue #708)

const log = PkcLogger({ namespace: "pkc-js:test:sqlite-datastore" });

describe("OwnedBlockIndex", () => {
    const multihashOf = (n: number) => new Uint8Array([0x12, 0x20, n]);

    it("a failed background write neither throws out of its timer nor loses the adds", async () => {
        const db = new Database(":memory:");
        const index = new OwnedBlockIndex(db, log);
        const uncaught = vi.fn();
        // vitest's own listener fails the run on an uncaught exception; this one records it for the assertion
        const others = process.listeners("uncaughtException");
        for (const listener of others) process.off("uncaughtException", listener);
        process.on("uncaughtException", uncaught);
        try {
            db.pragma("query_only = ON"); // every write fails, as on a full disk
            index.add(multihashOf(1));
            await new Promise((resolve) => setTimeout(resolve, 300));
        } finally {
            process.off("uncaughtException", uncaught);
            for (const listener of others) process.on("uncaughtException", listener);
        }
        expect(uncaught).not.toHaveBeenCalled();
        db.pragma("query_only = OFF");
        index.add(multihashOf(2));
        expect(index.count()).toBe(2);
        db.close();
    });
});

describe("SqliteDatastore", () => {
    let dir: string;
    beforeEach(() => {
        dir = path.resolve(".tmp", `sqlite-datastore-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        fs.mkdirSync(dir, { recursive: true });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("a prefix query returns every key under the prefix, whatever characters follow it, and no other", async () => {
        const datastore = new SqliteDatastore(path.join(dir, "datastore.sqlite"), log);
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
