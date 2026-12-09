import { it, beforeAll, beforeEach, afterAll, expect } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import fs from "node:fs";
import path from "node:path";
import env from "../../../dist/node/version.js";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { STORAGE_KEYS } from "../../../dist/node/constants.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import signers from "../../fixtures/signers.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type Database from "better-sqlite3";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:v52-to-v53" });

// v52 -> v53 adds the unreferencedPins table (issue #671): every cid the community has pinned in Kubo that no
// row or record of its database names. Before it, the cids waiting to be unpinned were an array in the stored
// state (_cidsToUnPin), and a migration dropped the commentUpdates rows without queueing the reply pages they
// named, and reset the stored posts without queueing their pages: one whole generation of pages stayed pinned
// for good on every version bump. The migration moves the array into the table and queues what it forgets.

const COMMUNITY_ADDRESS = "12D3KooWTestCommunityAddressV53";
const now = Math.floor(Date.now() / 1000);
const POST_CID = "QmV53Post";
const REPLY_CID = "QmV53Reply";
const signature = {
    type: "ed25519",
    signature: "sig",
    publicKey: "pk",
    signedPropertyNames: ["communityPublicKey", "author", "timestamp"]
};

interface FakeCommunity {
    address: string;
    _pkc: { noData: boolean; dataPath: string | undefined };
    _dbHandler?: DbHandler;
    // updateDbInternalState (run by the migration) reads the current state and mirrors it into raw
    _getDbInternalState: () => unknown;
    raw: { communityIpfs?: unknown; localCommunity?: unknown };
    _blocksToRm: string[];
    _mfsPathsToRemove: Set<string>;
    _editsStoredNotApplied: Set<unknown>;
    _log: typeof testLog;
    _clientsManager: object;
}

interface DbHandlerPrivate {
    _db: Database.Database;
    _createdTables: boolean;
    _unreferencedPinsTableReady: boolean;
    _purgeCommentsWithInvalidSchemaOrSignature: () => Promise<void>;
    _purgeCommentEditsWithInvalidSchemaOrSignature: () => Promise<void>;
    _purgePublicationTablesWithDuplicateSignatures: () => Promise<void>;
}

const getPrivate = (handler: DbHandler) => handler as unknown as DbHandlerPrivate;

// Uses DbHandler directly (Node-only) and seeds the private internal state; cannot run under RPC.
describeSkipIfRpc("v52 -> v53 DB migration (the unpin queue becomes the unreferencedPins table)", () => {
    let dbHandler: DbHandler | undefined;
    let queued: { cid: string; unpinAfter: number | null }[];
    let migratedState: Record<string, unknown>;
    let migrationStartedAtMs: number;

    afterAll(() => {
        dbHandler?.destoryConnection();
        dbHandler = undefined;
    });

    beforeAll(async () => {
        const fakeCommunity: FakeCommunity = {
            address: COMMUNITY_ADDRESS,
            _pkc: { noData: true, dataPath: undefined },
            _getDbInternalState: () => fakeCommunity._dbHandler!.keyvGet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY]),
            raw: {},
            _blocksToRm: [],
            _mfsPathsToRemove: new Set<string>(),
            _editsStoredNotApplied: new Set(),
            _log: testLog,
            _clientsManager: {}
        };
        dbHandler = new DbHandler(fakeCommunity as unknown as LocalCommunity);
        fakeCommunity._dbHandler = dbHandler;
        await dbHandler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
        // v52 and v53 differ by one table, so the others are created at the current schema and that one is dropped
        await dbHandler.createOrMigrateTablesIfNeeded();
        const priv = getPrivate(dbHandler);
        const db = priv._db;
        db.exec("DROP TABLE unreferencedPins");
        priv._unreferencedPinsTableReady = false; // as a handler that opens a v52 database finds it

        const insertComment = db.prepare(
            `INSERT INTO comments (cid, authorSignerAddress, author, parentCid, postCid, communityPublicKey, content, timestamp, signature,
                depth, protocolVersion, insertedAt)
             VALUES (?, ?, ?, ?, ?, ?, 'content', ?, ?, ?, '1.0.0', ?)`
        );
        const author = { address: signers[1].address };
        insertComment.run(
            POST_CID,
            author.address,
            JSON.stringify(author),
            null,
            POST_CID,
            COMMUNITY_ADDRESS,
            now - 300,
            JSON.stringify(signature),
            0,
            now - 300
        );
        insertComment.run(
            REPLY_CID,
            author.address,
            JSON.stringify(author),
            POST_CID,
            POST_CID,
            COMMUNITY_ADDRESS,
            now - 200,
            JSON.stringify({ ...signature, signature: "sig2" }),
            1,
            now - 200
        );

        // What a v52 community had stored: the post's row names two reply pages of one sort and one of another,
        // next to the cids of the comments on them, which are not pages and must stay pinned
        const insertUpdate = db.prepare(
            `INSERT INTO commentUpdates (cid, upvoteCount, downvoteCount, replyCount, childCount, updatedAt, protocolVersion, signature,
                replies, publishedToPostUpdatesMFS, insertedAt)
             VALUES (?, 0, 0, ?, ?, ?, '1.0.0', ?, ?, 1, ?)`
        );
        insertUpdate.run(
            POST_CID,
            1,
            1,
            now - 100,
            JSON.stringify(signature),
            JSON.stringify({
                best: { commentCids: [REPLY_CID], allPageCids: ["QmV53RepliesBestPage1", "QmV53RepliesBestPage2"] },
                new: { allPageCids: ["QmV53RepliesNewPage1"] }
            }),
            now - 100
        );
        insertUpdate.run(REPLY_CID, 0, 0, now - 100, JSON.stringify(signature), null, now - 100);

        await dbHandler.keyvSet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY], {
            address: COMMUNITY_ADDRESS,
            createdAt: now - 1000,
            updatedAt: now - 100,
            protocolVersion: "1.0.0",
            encryption: { type: "ed25519-aes-gcm", publicKey: signers[0].publicKey },
            signer: {
                type: "ed25519",
                publicKey: signers[0].publicKey,
                privateKey: signers[0].privateKey,
                address: signers[0].address,
                shortAddress: signers[0].address.slice(8).slice(0, 12)
            },
            settings: { challenges: [] },
            challenges: [],
            _usingDefaultChallenge: false,
            _internalStateUpdateId: "v52-uuid",
            _pendingEditProps: [],
            _mfsPathsToRemove: [],
            updateCid: "QmV53UpdateCid",
            statsCid: "QmV53StatsCid",
            // the stored form of posts: per sort, the comments of the preloaded page and every page of the sort
            posts: {
                hot: { commentCids: [POST_CID], allPageCids: ["QmV53PostsHotPage1", "QmV53PostsHotPage2"] },
                new: { allPageCids: ["QmV53PostsNewPage1"] }
            },
            // superseded before the upgrade and still inside its grace period
            _cidsToUnPin: ["QmV53SupersededBeforeTheUpgrade1", "QmV53SupersededBeforeTheUpgrade2"]
        });

        priv._purgeCommentsWithInvalidSchemaOrSignature = async () => {};
        priv._purgeCommentEditsWithInvalidSchemaOrSignature = async () => {};
        priv._purgePublicationTablesWithDuplicateSignatures = async () => {};
        db.pragma("user_version = 52");
        priv._createdTables = false;
        migrationStartedAtMs = Date.now();
        await dbHandler.createOrMigrateTablesIfNeeded();

        queued = db.prepare("SELECT cid, unpinAfter FROM unreferencedPins ORDER BY cid").all() as typeof queued;
        migratedState = (await dbHandler.keyvGet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY])) as Record<string, unknown>;
    });

    const queuedCids = () => queued.map((row) => row.cid);

    it("DB version was bumped to the latest", () => {
        expect(getPrivate(dbHandler!)._db.pragma("user_version", { simple: true })).to.equal(env.DB_VERSION);
        expect(env.DB_VERSION).to.be.greaterThanOrEqual(53);
    });

    it("moves the cids that were waiting in the stored state into the table, and takes the array out of the state", () => {
        expect(queuedCids()).to.include.members(["QmV53SupersededBeforeTheUpgrade1", "QmV53SupersededBeforeTheUpgrade2"]);
        expect(migratedState).to.not.have.property("_cidsToUnPin");
    });

    it("queues every reply page the dropped commentUpdates rows named", () => {
        expect(queuedCids()).to.include.members(["QmV53RepliesBestPage1", "QmV53RepliesBestPage2", "QmV53RepliesNewPage1"]);
    });

    it("queues every posts page the stored state named before its posts were reset", () => {
        expect(queuedCids()).to.include.members(["QmV53PostsHotPage1", "QmV53PostsHotPage2", "QmV53PostsNewPage1"]);
        expect(migratedState.posts).to.equal(undefined);
    });

    it("queues nothing else: not the comments the pages list, nor the record and stats the state still names", () => {
        expect(queuedCids()).to.have.lengthOf(8);
        const queuedNow = new Set(queuedCids());
        expect([POST_CID, REPLY_CID, "QmV53UpdateCid", "QmV53StatsCid"].filter((cid) => queuedNow.has(cid))).to.deep.equal([]);
    });

    // The record readers have still names every one of these pages until the community publishes again, and the
    // first cycle after a migration rebuilds every CommentUpdate before it does, which takes a while on a big board
    it("does not let the pages become due before the community has published again, however long that takes", () => {
        const pages = queuedCids().filter((cid) => cid.includes("Page"));
        expect(pages).to.have.lengthOf(6);
        const tenYearsMs = 10 * 365 * 24 * 60 * 60 * 1000;
        const dueWithinTenYears = new Set(dbHandler!.queryCidsQueuedForUnpin(Date.now() + tenYearsMs));
        expect(pages.filter((cid) => dueWithinTenYears.has(cid))).to.deep.equal([]);
    });

    it("keeps the grace period of the cids that were superseded before the upgrade", () => {
        const thirtyMinutesMs = 30 * 60 * 1000;
        const supersededBefore = queued.filter((row) => row.cid.includes("SupersededBeforeTheUpgrade"));
        expect(supersededBefore).to.have.lengthOf(2);
        for (const row of supersededBefore) {
            expect(row.unpinAfter, row.cid).to.be.at.least(migrationStartedAtMs + thirtyMinutesMs);
            expect(row.unpinAfter, row.cid).to.be.at.most(Date.now() + thirtyMinutesMs);
        }
    });

    it("starts the grace period of the pages when the community publishes", () => {
        const thirtyMinutesMs = 30 * 60 * 1000;
        dbHandler!.startGraceOfCidsSupersededBeforePublish();
        expect(dbHandler!.queryCidsQueuedForUnpin(Date.now())).to.deep.equal([]);
        expect(dbHandler!.queryCidsQueuedForUnpin(Date.now() + thirtyMinutesMs)).to.have.lengthOf(8);
    });

    it("keeps the comments, and rebuilds commentUpdates empty", () => {
        const db = getPrivate(dbHandler!)._db;
        expect(db.prepare("SELECT COUNT(*) AS n FROM comments").get()).to.deep.equal({ n: 2 });
        expect(db.prepare("SELECT COUNT(*) AS n FROM commentUpdates").get()).to.deep.equal({ n: 0 });
    });
});

// A v52 database with the stored state and CommentUpdate rows the caller gives it, ready to be migrated
async function createV52Database({
    state,
    repliesByCid,
    dataPath
}: {
    state: Record<string, unknown>;
    repliesByCid: Record<string, unknown>;
    dataPath?: string; // a database file under it, in memory without one
}): Promise<DbHandler> {
    const fakeCommunity: FakeCommunity = {
        address: COMMUNITY_ADDRESS,
        _pkc: { noData: !dataPath, dataPath },
        _getDbInternalState: () => fakeCommunity._dbHandler!.keyvGet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY]),
        raw: {},
        _blocksToRm: [],
        _mfsPathsToRemove: new Set<string>(),
        _editsStoredNotApplied: new Set(),
        _log: testLog,
        _clientsManager: {}
    };
    const handler = new DbHandler(fakeCommunity as unknown as LocalCommunity);
    fakeCommunity._dbHandler = handler;
    await handler.initDbIfNeeded({ fileMustExist: false });
    await handler.createOrMigrateTablesIfNeeded();
    const priv = getPrivate(handler);
    const db = priv._db;
    db.exec("DROP TABLE unreferencedPins");
    priv._unreferencedPinsTableReady = false; // as a handler that opens a v52 database finds it
    const author = { address: signers[1].address };
    const insertComment = db.prepare(
        `INSERT INTO comments (cid, authorSignerAddress, author, postCid, communityPublicKey, content, timestamp, signature,
            depth, protocolVersion, insertedAt)
         VALUES (?, ?, ?, ?, ?, 'content', ?, ?, 0, '1.0.0', ?)`
    );
    const insertUpdate = db.prepare(
        `INSERT INTO commentUpdates (cid, upvoteCount, downvoteCount, replyCount, childCount, updatedAt, protocolVersion, signature,
            replies, publishedToPostUpdatesMFS, insertedAt)
         VALUES (?, 0, 0, 1, 1, ?, '1.0.0', ?, ?, 1, ?)`
    );
    Object.entries(repliesByCid).forEach(([cid, replies], i) => {
        const sig = JSON.stringify({ ...signature, signature: `sig-${i}` });
        insertComment.run(cid, author.address, JSON.stringify(author), cid, COMMUNITY_ADDRESS, now - 300, sig, now - 300);
        insertUpdate.run(cid, now - 100, sig, JSON.stringify(replies), now - 100);
    });
    await handler.keyvSet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY], {
        address: COMMUNITY_ADDRESS,
        createdAt: now - 1000,
        updatedAt: now - 100,
        protocolVersion: "1.0.0",
        encryption: { type: "ed25519-aes-gcm", publicKey: signers[0].publicKey },
        signer: {
            type: "ed25519",
            publicKey: signers[0].publicKey,
            privateKey: signers[0].privateKey,
            address: signers[0].address,
            shortAddress: signers[0].address.slice(8).slice(0, 12)
        },
        settings: { challenges: [] },
        challenges: [],
        _usingDefaultChallenge: false,
        _internalStateUpdateId: "v52-uuid",
        _pendingEditProps: [],
        _mfsPathsToRemove: [],
        updateCid: "QmV53UpdateCid",
        ...state
    });
    priv._purgeCommentsWithInvalidSchemaOrSignature = async () => {};
    priv._purgeCommentEditsWithInvalidSchemaOrSignature = async () => {};
    priv._purgePublicationTablesWithDuplicateSignatures = async () => {};
    db.pragma("user_version = 52");
    priv._createdTables = false;
    return handler;
}

// Uses DbHandler directly (Node-only) and seeds the private internal state; cannot run under RPC.
describeSkipIfRpc("v52 -> v53 DB migration, the cases a small database does not show (issue #671)", () => {
    const opened: DbHandler[] = [];
    afterAll(() => opened.forEach((handler) => handler.destoryConnection()));

    // More cids than one queue write holds, so the queue is written to while the rows are still being read
    it("queues the reply pages of a board that has more of them than one write holds", async () => {
        const pagesOf = (post: number) => Array.from({ length: 400 }, (_, i) => `QmV53Post${post}Page${i}`);
        const handler = await createV52Database({
            state: {},
            repliesByCid: {
                QmV53ManyA: { best: { allPageCids: pagesOf(0) } },
                QmV53ManyB: { best: { allPageCids: pagesOf(1) } },
                QmV53ManyC: { best: { allPageCids: pagesOf(2) } }
            }
        });
        opened.push(handler);
        await handler.createOrMigrateTablesIfNeeded();
        expect(handler.queryCidsQueuedForUnpin(undefined, { includeAwaitingPublish: true })).to.have.members([
            ...pagesOf(0),
            ...pagesOf(1),
            ...pagesOf(2)
        ]);
    });

    // The form a sort was stored in before it listed every page: the cid of the first page that is not preloaded
    it("queues the page a sort entry of the older stored form points at with nextCid", async () => {
        const handler = await createV52Database({
            state: { posts: { hot: { commentCids: ["QmV53Legacy"], nextCid: "QmV53PostsLegacyNextPage" } } },
            repliesByCid: { QmV53Legacy: { best: { commentCids: ["QmV53SomeReply"], nextCid: "QmV53RepliesLegacyNextPage" } } }
        });
        opened.push(handler);
        await handler.createOrMigrateTablesIfNeeded();
        expect(handler.queryCidsQueuedForUnpin(undefined, { includeAwaitingPublish: true })).to.have.members([
            "QmV53RepliesLegacyNextPage",
            "QmV53PostsLegacyNextPage"
        ]);
    });

    // The wire form, which a database stored until v38: a preloaded sort is absent from pageCids, so the page after
    // its preloaded one is named only by pages[sort].nextCid
    it("queues the page after a preloaded page of the wire form, named only by pages[sort].nextCid", async () => {
        const handler = await createV52Database({
            state: {
                posts: {
                    pages: { hot: { comments: [], nextCid: "QmV53WirePostsHotNextPage" } },
                    pageCids: { new: "QmV53WirePostsNewPage" }
                }
            },
            repliesByCid: {
                QmV53Wire: {
                    pages: { best: { comments: [], nextCid: "QmV53WireRepliesBestNextPage" } },
                    pageCids: { new: "QmV53WireRepliesNewPage" }
                }
            }
        });
        opened.push(handler);
        await handler.createOrMigrateTablesIfNeeded();
        expect(handler.queryCidsQueuedForUnpin(undefined, { includeAwaitingPublish: true })).to.have.members([
            "QmV53WirePostsHotNextPage",
            "QmV53WirePostsNewPage",
            "QmV53WireRepliesBestNextPage",
            "QmV53WireRepliesNewPage"
        ]);
    });

    // settings.pages lets a sort be called anything that is not a forbidden wire name, so also the keys of the wire form
    it("queues the pages of stored sorts named pages and pageCids", async () => {
        const handler = await createV52Database({
            state: {},
            repliesByCid: {
                QmV53OddSortNames: {
                    pages: { commentCids: ["QmV53SomeReply"], allPageCids: ["QmV53SortNamedPagesPage"] },
                    pageCids: { commentCids: ["QmV53SomeReply"], allPageCids: ["QmV53SortNamedPageCidsPage"] }
                }
            }
        });
        opened.push(handler);
        await handler.createOrMigrateTablesIfNeeded();
        expect(handler.queryCidsQueuedForUnpin(undefined, { includeAwaitingPublish: true })).to.have.members([
            "QmV53SortNamedPagesPage",
            "QmV53SortNamedPageCidsPage"
        ]);
    });

    // A challenge package that is not installed makes the migration throw while it rebuilds the stored challenges,
    // which is after the tables are migrated. start() throws until the owner installs it (issue #428), and the
    // migration that runs then must still move what was waiting to be unpinned.
    it("moves the cids waiting in the stored state even when the migration first fails after its tables are migrated", async () => {
        // On a file: a failed migration closes the connection, and an in-memory database does not outlive that
        const dataPath = path.join(process.cwd(), ".tmp", `v52-to-v53-${Date.now()}`);
        await fs.promises.mkdir(path.join(dataPath, "communities"), { recursive: true });
        const handler = await createV52Database({
            dataPath,
            state: {
                settings: { challenges: [{ path: "/a/challenge/file/that/is/not/there.js" }] },
                _cidsToUnPin: ["QmV53WaitingThroughAFailedMigration"],
                posts: { hot: { allPageCids: ["QmV53PostsPageThroughAFailedMigration"] } }
            },
            repliesByCid: {}
        });
        opened.push(handler);
        try {
            await expect(handler.createOrMigrateTablesIfNeeded()).rejects.toThrow();
            await handler.initDbIfNeeded(); // the failed migration closed the connection
            expect(getPrivate(handler)._db.pragma("user_version", { simple: true }), "the tables were migrated before it failed").to.equal(
                env.DB_VERSION
            );

            // the owner fixes the settings and starts the community again
            const stateKey = STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY];
            const stored = (await handler.keyvGet(stateKey)) as Record<string, unknown>;
            await handler.keyvSet(stateKey, { ...stored, settings: { challenges: [] } });
            getPrivate(handler)._createdTables = false;
            await handler.createOrMigrateTablesIfNeeded();

            expect(handler.queryCidsQueuedForUnpin(undefined, { includeAwaitingPublish: true })).to.include.members([
                "QmV53WaitingThroughAFailedMigration",
                "QmV53PostsPageThroughAFailedMigration"
            ]);
            expect((await handler.keyvGet(stateKey)) as Record<string, unknown>).to.not.have.property("_cidsToUnPin");
        } finally {
            handler.destoryConnection();
            await fs.promises.rm(dataPath, { recursive: true, force: true });
        }
    });

    // The copy taken before a migration is what an owner restores to go back to the version they upgraded from. It
    // must be the database as that version left it: with the cids still waiting in the stored state, which the older
    // version unpins, and without a table it does not know. A failed migration keeps its copy, so it can be read here.
    it("takes the copy before the migration while the cids waiting to be unpinned are still in the stored state", async () => {
        const dataPath = path.join(process.cwd(), ".tmp", `v52-to-v53-backup-${Date.now()}`);
        await fs.promises.mkdir(path.join(dataPath, "communities"), { recursive: true });
        const handler = await createV52Database({
            dataPath,
            state: {
                settings: { challenges: [{ path: "/a/challenge/file/that/is/not/there.js" }] },
                _cidsToUnPin: ["QmV53WaitingWhenTheCopyIsTaken"]
            },
            repliesByCid: {}
        });
        opened.push(handler);
        try {
            await expect(handler.createOrMigrateTablesIfNeeded()).rejects.toThrow();
            const backupDir = path.join(dataPath, "communities", ".backup_before_migration");
            const backups = await fs.promises.readdir(backupDir);
            expect(backups).to.have.length(1);
            const { default: BetterSqlite3 } = await import("better-sqlite3");
            const backup = new BetterSqlite3(path.join(backupDir, backups[0]), { readonly: true });
            try {
                expect(backup.pragma("user_version", { simple: true })).to.equal(52);
                const tables = (backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
                    (row) => row.name
                );
                expect(tables, "the copy has a table the older version does not know").to.not.include("unreferencedPins");
                const stored = backup
                    .prepare("SELECT value FROM keyv WHERE key = ?")
                    .get(`keyv:${STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY]}`) as { value: string };
                expect(stored.value, "the copy lost the cids its stored state had waiting to be unpinned").to.include(
                    "QmV53WaitingWhenTheCopyIsTaken"
                );
            } finally {
                backup.close();
            }
        } finally {
            handler.destoryConnection();
            await fs.promises.rm(dataPath, { recursive: true, force: true });
        }
    });

    // delete() opens the database of a community without migrating it, and unpins everything through the queue
    it("has a queue on a database that was never migrated to v53", async () => {
        const handler = await createV52Database({ state: {}, repliesByCid: {} });
        opened.push(handler);
        expect(handler.countCidsQueuedForUnpin()).to.equal(0);
        expect(handler.queryCidsQueuedForUnpin()).to.deep.equal([]);
        handler.queueCidsForUnpin(["QmV53QueuedWithoutAMigration"], 0);
        expect(handler.queryCidsQueuedForUnpin(Date.now())).to.deep.equal(["QmV53QueuedWithoutAMigration"]);
        expect(handler.queuePinsLeftUnreferenced()).to.equal(0);
    });

    // delete() of a community that was never started after the upgrade: the cids its stored state still had waiting
    // to be unpinned are in that state only, and delete() unpins through the queue
    it("takes in the cids waiting in the stored state of a database that was never migrated to v53", async () => {
        const handler = await createV52Database({ state: { _cidsToUnPin: ["QmV53WaitingInAnUnmigratedState"] }, repliesByCid: {} });
        opened.push(handler);
        handler.queueCidsForUnpin(["QmV53UpdateCid"], 0); // what delete() queues first: the cids of its record
        expect(handler.queryCidsQueuedForUnpin()).to.include("QmV53WaitingInAnUnmigratedState");
    });
});

// The rules of the table, on a database at the current version. Uses DbHandler directly (Node-only), so it cannot
// run under RPC: the RPC client has no DbHandler.
describeSkipIfRpc("unreferencedPins table (issue #671)", () => {
    let dbHandler: DbHandler;
    const rows = () =>
        getPrivate(dbHandler)._db.prepare("SELECT cid, unpinAfter FROM unreferencedPins ORDER BY cid").all() as {
            cid: string;
            unpinAfter: number | null;
        }[];

    beforeAll(async () => {
        dbHandler = new DbHandler({
            address: "12D3KooWUnreferencedPins",
            _pkc: { noData: true },
            _log: testLog
        } as unknown as LocalCommunity);
        await dbHandler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
        await dbHandler.createOrMigrateTablesIfNeeded();
    });

    afterAll(() => dbHandler.destoryConnection());

    // Each rule starts from an empty table and seeds the rows it needs, so any one of them can run alone
    beforeEach(() => {
        getPrivate(dbHandler)._db.exec("DELETE FROM unreferencedPins");
    });

    it("a pin about to be made has no time, and is not in the unpin queue", () => {
        dbHandler.recordPinsAboutToBeMade(["QmPageA", "QmPageB", "QmPageA"]);
        expect(rows()).to.deep.equal([
            { cid: "QmPageA", unpinAfter: null },
            { cid: "QmPageB", unpinAfter: null }
        ]);
        expect(dbHandler.queryCidsQueuedForUnpin()).to.deep.equal([]);
        expect(dbHandler.countCidsQueuedForUnpin()).to.equal(0);
    });

    it("a pin a stored row names is forgotten", () => {
        dbHandler.recordPinsAboutToBeMade(["QmPageA", "QmPageB"]);
        dbHandler.forgetPinsNowReferenced(["QmPageA"]);
        expect(rows()).to.deep.equal([{ cid: "QmPageB", unpinAfter: null }]);
    });

    it("a pin nothing came to name is due at once when the next cycle starts", () => {
        dbHandler.recordPinsAboutToBeMade(["QmPageB"]);
        expect(dbHandler.queuePinsLeftUnreferenced()).to.equal(1);
        expect(dbHandler.queryCidsQueuedForUnpin(Date.now())).to.deep.equal(["QmPageB"]);
        expect(dbHandler.queuePinsLeftUnreferenced()).to.equal(0);
    });

    it("a queued cid the cycle pins again stops waiting, and is not removed as unpinned", () => {
        dbHandler.queueCidsForUnpin(["QmPageB"], 0); // left by an earlier cycle: due at once
        dbHandler.recordPinsAboutToBeMade(["QmPageB"]);
        expect(dbHandler.queryCidsQueuedForUnpin()).to.deep.equal([]);
        dbHandler.removeUnpinnedCidsFromQueue(["QmPageB"]);
        expect(rows()).to.deep.equal([{ cid: "QmPageB", unpinAfter: null }]);
    });

    it("a superseded cid waits out its grace period, and queueing it again does not extend the wait", () => {
        dbHandler.queueCidsForUnpin(["QmSuperseded"], 1000);
        dbHandler.queueCidsForUnpin(["QmSuperseded"], 5000);
        expect(rows()).to.deep.equal([{ cid: "QmSuperseded", unpinAfter: 1000 }]);
        expect(dbHandler.queryCidsQueuedForUnpin(999)).to.deep.equal([]);
        expect(dbHandler.queryCidsQueuedForUnpin(1000)).to.deep.equal(["QmSuperseded"]);
        dbHandler.queueCidsForUnpin(["QmSuperseded"], 10);
        expect(rows()).to.deep.equal([{ cid: "QmSuperseded", unpinAfter: 10 }]);
    });

    // The cid was published and superseded, so readers of that earlier record may still be fetching it. A cycle that
    // generates the same block again and then fails must not turn it into a pin nothing ever named.
    it("a superseded cid the cycle pins again keeps the end of its grace period", () => {
        dbHandler.queueCidsForUnpin(["QmSuperseded"], 10);
        dbHandler.recordPinsAboutToBeMade(["QmSuperseded"]);
        expect(dbHandler.queuePinsLeftUnreferenced()).to.equal(0);
        expect(rows()).to.deep.equal([{ cid: "QmSuperseded", unpinAfter: 10 }]);
    });

    // A record whose publish errored after Kubo may have applied it names the cid again: readers can be pointed at it
    it("a superseded cid named by a record whose publish errored stops counting down its grace period", () => {
        dbHandler.queueCidsForUnpin(["QmSuperseded"], 10);
        dbHandler.holdCidsOfARecordWhosePublishErrored(["QmSuperseded"]);
        expect(rows()).to.deep.equal([{ cid: "QmSuperseded", unpinAfter: Number.MAX_SAFE_INTEGER }]);
        expect(dbHandler.queryCidsQueuedForUnpin()).to.deep.equal([]);
    });

    // A purged comment's reply pages are due at once, and a later pass that queues every stored reply page to wait
    // for the next publish must not hold them
    it("a cid due earlier keeps its time when queued to wait for the next publish", () => {
        dbHandler.queueCidsForUnpin(["QmDueAtOnce"], 0);
        dbHandler.queueCidsSupersededBeforePublish(["QmDueAtOnce"]);
        expect(rows()).to.deep.equal([{ cid: "QmDueAtOnce", unpinAfter: 0 }]);
    });

    it("a queued cid a stored row names again is forgotten, so it is not unpinned", () => {
        dbHandler.queueCidsForUnpin(["QmSuperseded"], 10);
        dbHandler.forgetPinsNowReferenced(["QmSuperseded"]);
        expect(rows()).to.deep.equal([]);
    });

    it("a cid is removed from the queue once it is unpinned", () => {
        dbHandler.queueCidsForUnpin(["QmUnpinned1", "QmUnpinned2"], 0);
        dbHandler.removeUnpinnedCidsFromQueue(["QmUnpinned1"]);
        expect(dbHandler.queryCidsQueuedForUnpin()).to.deep.equal(["QmUnpinned2"]);
    });

    it("takes more cids in one call than SQLite binds in one statement", () => {
        const many = Array.from({ length: 2500 }, (_, i) => `QmMany${i}`);
        dbHandler.recordPinsAboutToBeMade(many);
        expect(dbHandler.queuePinsLeftUnreferenced()).to.equal(2500);
        dbHandler.removeUnpinnedCidsFromQueue(many);
        expect(rows()).to.deep.equal([]);
    });
});
