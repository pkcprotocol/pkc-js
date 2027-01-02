import { it, afterEach, expect } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import env from "../../../dist/node/version.js";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { STORAGE_KEYS } from "../../../dist/node/constants.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import signers from "../../fixtures/signers.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { CommunitySettings } from "../../../dist/node/community/types.js";
import type Database from "better-sqlite3";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:v53-to-v54" });

// v53 -> v54 adds settings.modQueue.visibility (issue #717). Until then every mod queue was published in the record.
// From v54 on, settings that do not say are read as private, so that no edit publishes a queue by leaving the setting
// out. A community that predates the setting must therefore have "public" written into its stored settings once, or
// the upgrade would turn its queue private and empty the `modQueue` its moderators read. No table changes.

const COMMUNITY_ADDRESS = "12D3KooWTestCommunityAddressV54";
const now = Math.floor(Date.now() / 1000);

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
    _purgeCommentsWithInvalidSchemaOrSignature: () => Promise<void>;
    _purgeCommentEditsWithInvalidSchemaOrSignature: () => Promise<void>;
    _purgePublicationTablesWithDuplicateSignatures: () => Promise<void>;
}

const getPrivate = (handler: DbHandler) => handler as unknown as DbHandlerPrivate;

// Uses DbHandler directly (Node-only) and seeds the private internal state; cannot run under RPC.
describeSkipIfRpc("v53 -> v54 DB migration (settings.modQueue.visibility is written for communities that predate it)", () => {
    let dbHandler: DbHandler | undefined;

    afterEach(() => {
        dbHandler?.destoryConnection();
        dbHandler = undefined;
    });

    // A database as a community at `fromDbVersion` left it, holding `settings`, after the migration ran on it
    async function migratedSettingsOf({ settings, fromDbVersion }: { settings: CommunitySettings; fromDbVersion: number }) {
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
        // v53 and v54 have the same tables, so they are created at the current schema
        await dbHandler.createOrMigrateTablesIfNeeded();
        const priv = getPrivate(dbHandler);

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
            settings,
            challenges: [],
            _usingDefaultChallenge: false,
            _internalStateUpdateId: "v53-uuid",
            _pendingEditProps: [],
            _mfsPathsToRemove: [],
            updateCid: "QmV54UpdateCid",
            statsCid: "QmV54StatsCid"
        });

        priv._purgeCommentsWithInvalidSchemaOrSignature = async () => {};
        priv._purgeCommentEditsWithInvalidSchemaOrSignature = async () => {};
        priv._purgePublicationTablesWithDuplicateSignatures = async () => {};
        priv._db.pragma(`user_version = ${fromDbVersion}`);
        priv._createdTables = false;
        await dbHandler.createOrMigrateTablesIfNeeded();

        expect(priv._db.pragma("user_version", { simple: true })).to.equal(env.DB_VERSION);
        const migratedState = (await dbHandler.keyvGet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY])) as { settings: CommunitySettings };
        return migratedState.settings;
    }

    it("DB version is at least 54", () => {
        expect(env.DB_VERSION).to.be.greaterThanOrEqual(54);
    });

    it("a community that predates the setting keeps its mod queue public, and keeps its other settings", async () => {
        const settings = await migratedSettingsOf({
            settings: { challenges: [], maxPendingApprovalCount: 7, fetchThumbnailUrls: true },
            fromDbVersion: 53
        });
        expect(settings.modQueue).to.deep.equal({ visibility: "public" });
        expect(settings.maxPendingApprovalCount).to.equal(7);
        expect(settings.fetchThumbnailUrls).to.be.true;
    });

    it("a community several versions behind gets it too", async () => {
        const settings = await migratedSettingsOf({ settings: { challenges: [] }, fromDbVersion: 50 });
        expect(settings.modQueue).to.deep.equal({ visibility: "public" });
    });

    it("a visibility the stored settings already name is left alone", async () => {
        const settings = await migratedSettingsOf({
            settings: { challenges: [], modQueue: { visibility: "private" } },
            fromDbVersion: 53
        });
        expect(settings.modQueue).to.deep.equal({ visibility: "private" });
    });
});
