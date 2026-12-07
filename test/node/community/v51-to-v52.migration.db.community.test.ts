import { it, beforeAll, afterAll, expect } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import env from "../../../dist/node/version.js";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { STORAGE_KEYS } from "../../../dist/node/constants.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import signers from "../../fixtures/signers.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type Database from "better-sqlite3";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:v51-to-v52" });

// v51 -> v52 adds the unreferencedPins table (issue #671): every cid the community has pinned in Kubo that no
// row or record of its database names. Before it, the cids waiting to be unpinned were an array in the stored
// state (_cidsToUnPin), and a migration dropped the commentUpdates rows without queueing the reply pages they
// named, and reset the stored posts without queueing their pages: one whole generation of pages stayed pinned
// for good on every version bump. The migration moves the array into the table and queues what it forgets.

const COMMUNITY_ADDRESS = "12D3KooWTestCommunityAddressV52";
const now = Math.floor(Date.now() / 1000);
const POST_CID = "QmV52Post";
const REPLY_CID = "QmV52Reply";
const signature = {
    type: "ed25519",
    signature: "sig",
    publicKey: "pk",
    signedPropertyNames: ["communityPublicKey", "author", "timestamp"]
};

interface FakeCommunity {
    address: string;
    _pkc: { noData: boolean; dataPath: undefined };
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
    _purgeCommentsWithInvalidSchemaOrSignature: () => Promise<void>;
    _purgeCommentEditsWithInvalidSchemaOrSignature: () => Promise<void>;
    _purgePublicationTablesWithDuplicateSignatures: () => Promise<void>;
}

const getPrivate = (handler: DbHandler) => handler as unknown as DbHandlerPrivate;

// Uses DbHandler directly (Node-only) and seeds the private internal state; cannot run under RPC.
describeSkipIfRpc("v51 -> v52 DB migration (the unpin queue becomes the unreferencedPins table)", () => {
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
        // v51 and v52 differ by one table, so the others are created at the current schema and that one is dropped
        await dbHandler.createOrMigrateTablesIfNeeded();
        const priv = getPrivate(dbHandler);
        const db = priv._db;
        db.exec("DROP TABLE unreferencedPins");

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

        // What a v51 community had stored: the post's row names two reply pages of one sort and one of another,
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
                best: { commentCids: [REPLY_CID], allPageCids: ["QmV52RepliesBestPage1", "QmV52RepliesBestPage2"] },
                new: { allPageCids: ["QmV52RepliesNewPage1"] }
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
            _internalStateUpdateId: "v51-uuid",
            _pendingEditProps: [],
            _mfsPathsToRemove: [],
            updateCid: "QmV52UpdateCid",
            statsCid: "QmV52StatsCid",
            // the stored form of posts: per sort, the comments of the preloaded page and every page of the sort
            posts: {
                hot: { commentCids: [POST_CID], allPageCids: ["QmV52PostsHotPage1", "QmV52PostsHotPage2"] },
                new: { allPageCids: ["QmV52PostsNewPage1"] }
            },
            // superseded before the upgrade and still inside its grace period
            _cidsToUnPin: ["QmV52SupersededBeforeTheUpgrade1", "QmV52SupersededBeforeTheUpgrade2"]
        });

        priv._purgeCommentsWithInvalidSchemaOrSignature = async () => {};
        priv._purgeCommentEditsWithInvalidSchemaOrSignature = async () => {};
        priv._purgePublicationTablesWithDuplicateSignatures = async () => {};
        db.pragma("user_version = 51");
        priv._createdTables = false;
        migrationStartedAtMs = Date.now();
        await dbHandler.createOrMigrateTablesIfNeeded();

        queued = db.prepare("SELECT cid, unpinAfter FROM unreferencedPins ORDER BY cid").all() as typeof queued;
        migratedState = (await dbHandler.keyvGet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY])) as Record<string, unknown>;
    });

    const queuedCids = () => queued.map((row) => row.cid);

    it("DB version was bumped to the latest", () => {
        expect(getPrivate(dbHandler!)._db.pragma("user_version", { simple: true })).to.equal(env.DB_VERSION);
        expect(env.DB_VERSION).to.be.greaterThanOrEqual(52);
    });

    it("moves the cids that were waiting in the stored state into the table, and takes the array out of the state", () => {
        expect(queuedCids()).to.include.members(["QmV52SupersededBeforeTheUpgrade1", "QmV52SupersededBeforeTheUpgrade2"]);
        expect(migratedState).to.not.have.property("_cidsToUnPin");
    });

    it("queues every reply page the dropped commentUpdates rows named", () => {
        expect(queuedCids()).to.include.members(["QmV52RepliesBestPage1", "QmV52RepliesBestPage2", "QmV52RepliesNewPage1"]);
    });

    it("queues every posts page the stored state named before its posts were reset", () => {
        expect(queuedCids()).to.include.members(["QmV52PostsHotPage1", "QmV52PostsHotPage2", "QmV52PostsNewPage1"]);
        expect(migratedState.posts).to.equal(undefined);
    });

    it("queues nothing else: not the comments the pages list, nor the record and stats the state still names", () => {
        expect(queuedCids()).to.have.lengthOf(8);
        expect(queuedCids()).to.not.include.members([POST_CID, REPLY_CID, "QmV52UpdateCid", "QmV52StatsCid"]);
    });

    it("gives each of them the grace period of a superseded cid, which a reader may still be fetching", () => {
        const thirtyMinutesMs = 30 * 60 * 1000;
        for (const row of queued) {
            expect(row.unpinAfter, row.cid).to.be.at.least(migrationStartedAtMs + thirtyMinutesMs);
            expect(row.unpinAfter, row.cid).to.be.at.most(Date.now() + thirtyMinutesMs);
        }
        expect(dbHandler!.queryCidsQueuedForUnpin(Date.now())).to.deep.equal([]);
        expect(dbHandler!.queryCidsQueuedForUnpin(Date.now() + thirtyMinutesMs)).to.have.lengthOf(8);
    });

    it("keeps the comments, and rebuilds commentUpdates empty", () => {
        const db = getPrivate(dbHandler!)._db;
        expect(db.prepare("SELECT COUNT(*) AS n FROM comments").get()).to.deep.equal({ n: 2 });
        expect(db.prepare("SELECT COUNT(*) AS n FROM commentUpdates").get()).to.deep.equal({ n: 0 });
    });
});

// The rules of the table, on a database at the current version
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
        dbHandler.forgetPinsNowReferenced(["QmPageA"]);
        expect(rows()).to.deep.equal([{ cid: "QmPageB", unpinAfter: null }]);
    });

    it("a pin nothing came to name is due at once when the next cycle starts", () => {
        expect(dbHandler.queuePinsLeftUnreferenced()).to.equal(1);
        expect(dbHandler.queryCidsQueuedForUnpin(Date.now())).to.deep.equal(["QmPageB"]);
        expect(dbHandler.queuePinsLeftUnreferenced()).to.equal(0);
    });

    it("a queued cid the cycle pins again stops waiting, and is not removed as unpinned", () => {
        dbHandler.recordPinsAboutToBeMade(["QmPageB"]);
        expect(dbHandler.queryCidsQueuedForUnpin()).to.deep.equal([]);
        dbHandler.removeUnpinnedCidsFromQueue(["QmPageB"]);
        expect(rows()).to.deep.equal([{ cid: "QmPageB", unpinAfter: null }]);
        dbHandler.forgetPinsNowReferenced(["QmPageB"]);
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

    it("a queued cid a stored row names again is forgotten, so it is not unpinned", () => {
        dbHandler.forgetPinsNowReferenced(["QmSuperseded"]);
        expect(rows()).to.deep.equal([]);
    });

    it("a cid is removed from the queue once it is unpinned", () => {
        dbHandler.queueCidsForUnpin(["QmUnpinned1", "QmUnpinned2"], 0);
        dbHandler.removeUnpinnedCidsFromQueue(["QmUnpinned1"]);
        expect(dbHandler.queryCidsQueuedForUnpin()).to.deep.equal(["QmUnpinned2"]);
        dbHandler.removeUnpinnedCidsFromQueue(["QmUnpinned2"]);
    });

    it("takes more cids in one call than SQLite binds in one statement", () => {
        const many = Array.from({ length: 2500 }, (_, i) => `QmMany${i}`);
        dbHandler.recordPinsAboutToBeMade(many);
        expect(dbHandler.queuePinsLeftUnreferenced()).to.equal(2500);
        dbHandler.removeUnpinnedCidsFromQueue(many);
        expect(rows()).to.deep.equal([]);
    });
});
