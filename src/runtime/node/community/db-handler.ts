import { forbiddenKeysOf } from "../../../unknown-props.js";
import { hideClassPrivateProps, isStringDomain, removeNullUndefinedValues, timestamp, withSortedKeys } from "../../../util.js";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { PKCError } from "../../../pkc-error.js";
import path from "path";
import assert from "assert";
import fs from "fs";
import os from "os";
import {
    deleteOldCommunityInWindows,
    deriveCommentIpfsFromCommentTableRow,
    forgetCommunityThatFailedToBeDeleted,
    getDefaultCommunityDbConfig,
    removeFileRetryingWhileBusy
} from "../util.js";
import env from "../../../version.js";
import Database, { type Database as BetterSqlite3Database, type Statement } from "better-sqlite3";
import { sha256 } from "js-sha256";

import { getCommunitiesRegistry, markCommunityDbAsBeingWritten, type StartOwnership } from "./communities-registry.js";
import type { PageOptions } from "./page-generator.js";
import type {
    InternalCommunityRecordAfterFirstUpdateType,
    InternalCommunityRecordBeforeFirstUpdateType,
    CommunityStats,
    ExportCommunityModLogsOptions
} from "../../../community/types.js";
import { LocalCommunity } from "./local-community.js";
import { isDefaultChallengeStructure } from "./local-community/defaults.js";
import {
    addAllCidsUnderPurgedCommentToBeRemoved,
    flushUnpinGracePeriodOnNextUnpin,
    queueCleanupOfCommentPurgedWithoutRemovingItsBlocks,
    UNPIN_GRACE_PERIOD_MS
} from "./local-community/cleanup.js";
import { exportsStateOf } from "./local-community/export.js";
import { updateDbInternalState } from "./local-community/db-state.js";
import { getPKCAddressFromPublicKey, getPKCAddressFromPublicKeySync } from "../../../signer/util.js";
import { clone, entries as remedaEntries, firstBy, isPlainObject, keys, mapToObj, mapValues, omit, pick, sumBy, uniqueBy } from "remeda";
import type {
    CommentEditPubsubMessagePublication,
    CommentEditSignature,
    CommentEditsTableRow,
    CommentEditsTableRowInsert
} from "../../../publications/comment-edit/types.js";
import type {
    CommentIpfsType,
    CommentsTableRow,
    CommentsTableRowInsert,
    CommentUpdatesRow,
    CommentUpdatesTableRowInsert,
    CommentUpdateType,
    CommunityAuthor,
    DbRepliesSortEntry
} from "../../../publications/comment/types.js";
import { CommentIpfsSchema, CommentUpdateSchema } from "../../../publications/comment/schema.js";
import { verifyCommentEdit, verifyCommentIpfs } from "../../../signer/signatures.js";
import type { PageIpfs, RepliesPagesTypeIpfs } from "../../../pages/types.js";
import type { CommentModerationsTableRowInsert, CommentModerationTableRow } from "../../../publications/comment-moderation/types.js";
import { getCommunityChallengeFromCommunityChallengeSettings, pkcJsChallenges } from "./challenges/index.js";
import KeyvBetterSqlite3 from "./keyv-better-sqlite3.js";

import { STORAGE_KEYS } from "../../../constants.js";
import {
    CommentEditPubsubMessagePublicationSchema,
    CommentEditPubsubMessagePublicationWithFlexibleAuthorSchema
} from "../../../publications/comment-edit/schema.js";
import { TIMEFRAMES_TO_SECONDS } from "../../../pages/util.js";
import type { VotesTableRow, VotesTableRowInsert } from "../../../publications/vote/types.js";
import {
    parseCommentEditsRow,
    parseCommentUpdateRow,
    parseCommentsTableRow,
    parseVoteRow,
    parseCommentModerationRow,
    createPositionalCommentRowMapper,
    type PositionalCommentRowMapper
} from "./db-row-parser.js";
import { ZodError } from "zod";
import { messages } from "../../../errors.js";
import type { PseudonymityAliasRow, PurgedCommentTableRows } from "./db-handler-types.js";
import { getAuthorNameFromWire } from "../../../publications/publication-author.js";
import type { PageSortReplyEntry } from "../../../pages/types.js";

// What the update cycle calculates per comment (issue #352): everything of a CommentUpdate but the signature, the
// timestamp, the reply pages and the protocol version
export type CalculatedCommentUpdate = Omit<CommentUpdateType, "signature" | "updatedAt" | "replies" | "protocolVersion">;
export type CommentUpdateCalculationInput = Pick<CommentsTableRow, "cid" | "authorSignerAddress" | "timestamp"> & {
    challengeCommentUpdate?: Record<string, unknown>;
};
// One cycle's author aggregates, keyed by the address set and domain they were computed for, together with the
// publication write generation they were read at (DbHandler._publicationWriteGeneration). A vote, comment, edit or
// moderation stored between two slices of the cycle advances the generation and the next slice starts the memo over,
// so a comment's author.community is never older than the vote counts read in the same slice.
// expandedAddresses: the alias-expanded address set of each plain author address, computed once per generation.
// The expansion walks every comment of the address (idx_comments_authorSignerAddress); run per slice, as it was,
// a board whose posts are mostly one author's walked that author's whole board for each of its slices (issue #471).
export type CommunityAuthorMemo = {
    writeGeneration: number;
    authors: Map<string, CommunityAuthor | undefined>;
    expandedAddresses: Map<string, Set<string>>;
};
export const createCommunityAuthorMemo = (): CommunityAuthorMemo => ({
    writeGeneration: -1,
    authors: new Map(),
    expandedAddresses: new Map()
});

// Per-connection temp table holding the rowids of the comments the update cycle has to recalculate (issue #355)
const COMMENTS_TO_UPDATE_TEMP_TABLE = "temp.commentsToUpdate";
const CHANGED_COMMENTS = "changedComments";
// Rowids start at 1 each time we empty the journal. A row past the limit means a full scan is needed.
const CHANGE_JOURNAL_LIMIT = 4096;
const JOURNAL_OVERFLOW = `EXISTS (SELECT 1 FROM ${CHANGED_COMMENTS} WHERE rowid > ${CHANGE_JOURNAL_LIMIT})`;

const TABLES = Object.freeze({
    COMMENTS: "comments",
    COMMENT_UPDATES: "commentUpdates",
    VOTES: "votes",
    COMMENT_MODERATIONS: "commentModerations",
    COMMENT_EDITS: "commentEdits",
    PSEUDONYMITY_ALIASES: "pseudonymityAliases"
});

// SQLite matches expression indexes by the expression itself. A malformed legacy row must not
// prevent opening the database to run the migration sweeps.
const COMMENT_SIGNATURE_SQL = "CASE WHEN json_valid(signature) THEN json_extract(signature, '$.signature') END";

// Every cid this community has pinned in Kubo that no row or record of this database names (issue #671). Kubo never
// collects a pinned block, so a pin that is in neither place can never be let go of: one production repo held 1.49
// million of them. `unpinAfter` NULL is a pin the cycle is making, written before the pin and deleted in the
// transaction that stores the row or record naming it; one still here when the next cycle starts was never named. A
// time (ms) is a cid that was superseded, unpinned once it passes (the grace period of issue #305).
// Not in TABLES: no other table refers to it and a migration has nothing to convert in it.
const UNREFERENCED_PINS_TABLE = "unreferencedPins";
const UNREFERENCED_PINS_WRITE_SLICE = 500; // cids per statement, under SQLite's bound-parameter limit
// The `unpinAfter` of a cid that stored rows stopped naming before the record that drops it was published: no time
// yet. Readers hold the last record that went out, which names it, until the community publishes again, and that
// can be a long while when publishing keeps failing or a migration is rebuilding a big board. Its grace period
// starts at that publish (startGraceOfCidsSupersededBeforePublish). Later than any time, so it is never due by one.
const UNPIN_AFTER_THE_NEXT_PUBLISH = Number.MAX_SAFE_INTEGER;

// The page cids a stored `replies` or `posts` value names, read from the object or from its JSON as a row holds it.
// Only page cids: the same value lists comment cids (commentCids), whose pins belong to their comments. The stored form
// is one entry per sort with allPageCids; a value from before that form (until v38) is the wire form, with pageCids
// and the preloaded pages.
function pageCidsOfStoredPages(stored: unknown): string[] {
    let pages: unknown = stored;
    if (typeof stored === "string") {
        try {
            pages = JSON.parse(stored);
        } catch {
            return []; // an unreadable value names nothing that can be unpinned
        }
    }
    if (!pages || typeof pages !== "object") return [];
    const cids: string[] = [];
    const addStrings = (values: unknown) => {
        if (values && typeof values === "object")
            for (const value of Object.values(values)) if (typeof value === "string") cids.push(value);
    };
    const addNextCid = (entry: unknown) => {
        if (entry && typeof entry === "object" && "nextCid" in entry && typeof entry.nextCid === "string") cids.push(entry.nextCid);
    };
    for (const [key, entry] of Object.entries(pages)) {
        if (!entry || typeof entry !== "object") continue;
        // Every entry is read as a stored sort entry, even under a key of the wire form: settings.pages can name a sort
        // pages or pageCids. The two readings cannot mix up: a stored entry holds arrays and strings, not page objects
        if ("allPageCids" in entry) addStrings(entry.allPageCids);
        addNextCid(entry); // the stored form before it listed every page: the first page that is not preloaded
        if (key === "pageCids") addStrings(entry);
        // the wire form's preloaded pages: a preloaded sort is not in pageCids, so its next page is named only here
        if (key === "pages") for (const page of Object.values(entry)) addNextCid(page);
    }
    return [...new Set(cids)];
}

// The address an alias row's original public key derives to, or null when the key is malformed (kept, never looked up)
// A moderation's `author` that sets the author's ban: a positive timestamp, future (a ban) or past (an unban).
// A 0 only removes the mark from the comment it was published on (commentUpdate.authorBanExpiresAt), so the author
// aggregate skips it and falls through to the newest row that does carry a timestamp (issue #363).
// The rows of a publication table a migration purges: a SQL condition over the table's own columns, and its parameters.
// `whereOnComments`, when set, replaces `where` on the comments table, for a condition on a column only comments have
type MigrationPurgeSelection = { where: string; params: string[]; whereOnComments?: string };

// The oldest DB version a migration can start from (issue #669)
const OLDEST_MIGRATABLE_DB_VERSION = 37;

// A comment, comment edit or comment moderation in the format from before the community rename (issue #669). Either
// mark is enough: the v37 migration kept the signed `subplebbitAddress` in extraProps, and the signed `author.address`
// stayed in the author column, where a record in the current format never has one
const PRE_RENAME_MARKS = `json_extract(extraProps, '$.subplebbitAddress') IS NOT NULL OR json_extract(author, '$.address') IS NOT NULL`;
// A comment also counts when its crosspost embeds a record in that format, at any depth: no reader can verify it either,
// and the signature sweep after the migration would delete it without the cleanup queued below. Only the records of the
// chain count ($.comment, $.comment.crosspost.comment, ...): a path is one of them when removing every
// ".crosspost.comment" from it leaves "$.comment". A key with the same name inside an extra prop of an embedded record
// is not a mark of the format
const EMBEDS_A_PRE_RENAME_RECORD = `EXISTS (SELECT 1 FROM json_tree(crosspost) WHERE
    (key = 'subplebbitAddress' AND replace(path, '.crosspost.comment', '') = '$.comment') OR
    (key = 'address' AND replace(path, '.crosspost.comment', '') = '$.comment.author'))`;
const IN_THE_PRE_RENAME_FORMAT: MigrationPurgeSelection = {
    where: `(${PRE_RENAME_MARKS})`,
    whereOnComments: `(${PRE_RENAME_MARKS} OR (crosspost IS NOT NULL AND ${EMBEDS_A_PRE_RENAME_RECORD}))`,
    params: []
};

function isAuthorBanRow(modEdit: { banExpiresAt?: number } | null | undefined): boolean {
    return typeof modEdit?.banExpiresAt === "number" && modEdit.banExpiresAt > 0;
}

function deriveAliasOriginalAuthorSignerAddress(originalAuthorPublicKey: string): string | null {
    try {
        return getPKCAddressFromPublicKeySync(originalAuthorPublicKey);
    } catch {
        return null;
    }
}

export class DbHandler {
    _db!: BetterSqlite3Database;
    private _community!: LocalCommunity;
    private _transactionDepth!: number;
    private _transactionGeneration = 0;
    private _dbConfig!: { filename: string } & Database.Options;
    private _keyv!: KeyvBetterSqlite3;
    private _createdTables: boolean;
    private _columnNamesByTable: Record<string, string[]>;
    private _positionalMappers: Map<string, PositionalCommentRowMapper>;
    // Advanced by every write to the publication tables (comments, votes, edits, moderations, aliases, purges). The
    // update cycle's author memo (CommunityAuthorMemo) is only reused while it stays the same.
    private _publicationWriteGeneration = 0;
    private _lastFlagScan?: { connection: BetterSqlite3Database; address: string; dataVersion: number };

    // Every method that writes a publication (a vote, comment, edit, moderation, an approval, a purge) calls this.
    // Besides dropping what was memoized from the old rows, it asks the community for a new record, which wakes its
    // publish loop: the loop does not poll the DB for changes (issue #576). A write inside readBackWithoutStoring is
    // rolled back, so it still drops the memo (the rows did change for the read that follows) but asks for no record.
    private _notePublicationWrite(): void {
        this._publicationWriteGeneration++;
        if (this._community && this._readBackWithoutStoringDepth === 0) this._community._communityUpdateTrigger = true;
    }
    private _readBackWithoutStoringDepth = 0;
    private _preparedStatements: Map<string, Statement>;
    private _log: Logger;
    // The address this handler has claimed the start of, from lockCommunityStart until unlockCommunityStart
    private _startLockAddress: string | undefined = undefined;

    constructor(community: DbHandler["_community"]) {
        this._community = community;
        this._log = community._log.child({ namespace: "db-handler" });
        this._transactionDepth = 0;
        this._createdTables = false;
        this._columnNamesByTable = {};
        this._positionalMappers = new Map();
        this._preparedStatements = new Map();
        hideClassPrivateProps(this);
    }

    // Statements the update cycle runs per comment, compiled once per connection: preparing the SQL again on every
    // call cost more than running some of them (issue #351). A cached statement keeps the mode (raw, pluck) its call
    // site sets, so one SQL string belongs to one call site.
    private _prepareCached(sql: string): Statement {
        let statement = this._preparedStatements.get(sql);
        if (!statement) {
            statement = this._db.prepare(sql);
            this._preparedStatements.set(sql, statement);
        }
        return statement;
    }

    private _parseCommentsTableRow(row: unknown): CommentsTableRow {
        const parsed = parseCommentsTableRow(row);
        return removeNullUndefinedValues(parsed) as CommentsTableRow;
    }

    private _parseCommentUpdatesRow(row: unknown): CommentUpdatesRow {
        const parsed = parseCommentUpdateRow(row);
        return removeNullUndefinedValues(parsed) as CommentUpdatesRow;
    }

    private _parseCommentEditsRow(row: unknown): CommentEditsTableRow & {
        commentAuthor?: string;
        pendingApproval?: boolean;
        id?: number | string;
    } {
        const parsedRow = parseCommentEditsRow(row);
        const parsed = removeNullUndefinedValues(parsedRow) as CommentEditsTableRow & {
            commentAuthor?: string;
            pendingApproval?: boolean;
            id?: number | string;
        };

        if (typeof parsed.id === "string") {
            const numericId = Number(parsed.id);
            if (!Number.isNaN(numericId)) parsed.id = numericId;
        }

        return parsed;
    }

    private _parseVoteRow(row: unknown): VotesTableRow {
        const parsed = parseVoteRow(row);
        return removeNullUndefinedValues(parsed) as VotesTableRow;
    }

    private _parseCommentModerationRow(row: unknown): CommentModerationTableRow {
        const parsed = parseCommentModerationRow(row);
        return removeNullUndefinedValues(parsed) as CommentModerationTableRow;
    }

    async initDbConfigIfNeeded() {
        if (!this._dbConfig) this._dbConfig = await getDefaultCommunityDbConfig(this._community.address, this._community._pkc);
    }

    toJSON() {
        return undefined;
    }

    async initDbIfNeeded(dbConfigOptions?: Partial<DbHandler["_dbConfig"]>) {
        const log = this._log;
        assert(
            typeof this._community.address === "string" && this._community.address.length > 0,
            `DbHandler needs to be an instantiated with a Community that has a valid address, (${this._community.address}) was provided`
        );
        await this.initDbConfigIfNeeded();
        const dbFilePath = this._dbConfig.filename;
        if (!this._db || !this._db.open) {
            this._columnNamesByTable = {}; // a reopened file may have been migrated by another process
            this._preparedStatements.clear();
            this._db = new Database(dbFilePath, { ...this._dbConfig, ...dbConfigOptions });
            if (!this._db.readonly) {
                this._db.pragma("journal_mode = WAL");
            }
            log("initDbIfNeeded: initialized a new connection to db", dbFilePath);
        }
        if (!this._keyv) {
            this._keyv = new KeyvBetterSqlite3(this._db, this._db.readonly ? { createTable: false } : undefined);
        }
    }

    async createOrMigrateTablesIfNeeded() {
        const log = this._log;
        if (this._createdTables) return;

        try {
            await this._createOrMigrateTablesIfNeeded();
        } catch (e) {
            await this.initDbIfNeeded();
            log.error(
                `createOrMigrateTablesIfNeeded: Community (${this._community.address}) failed to create/migrate tables. Current db version (${this.getDbVersion()}), latest db version (${env.DB_VERSION}). Error`,
                e
            );
            // A start() that fails here has claimed the community, and its stop() gives the claim back and closes the
            // connection
            if (this._startLockAddress === undefined) this.destoryConnection();
            throw e;
        }
        hideClassPrivateProps(this);
    }

    getDbConfig() {
        return this._dbConfig;
    }

    keyvGet<Value>(key: string): Value | undefined {
        try {
            const res = this._keyv.get<Value>(key);
            return res;
        } catch (e: any) {
            e.details = { ...e.details, key };
            throw e;
        }
    }

    keyvSet(key: string, value: any, ttl?: number) {
        return this._keyv.set(key, value, ttl);
    }

    keyvDelete(key: string) {
        return this._keyv.delete(key);
    }

    keyvHas(key: string) {
        return this._keyv.has(key);
    }

    destoryConnection() {
        const log = this._log;
        // A handler that has claimed the community's start is running it, and a running community needs its connection.
        // stop() gives the claim back before it gets here, so anything else that does is a caller that took a starting
        // or started community for a stopped one. The connection stays open. Under vitest it throws, so a test that
        // reaches such a path fails.
        if (this.holdsStartLock() && this._db?.open) {
            const error = new Error(
                `Refused to close the DB connection of community (${this._startLockAddress}) while it has the community started (issue #561)`
            );
            log.error(error);
            if (process.env["VITEST"]) throw error;
            return;
        }
        this._startLockAddress = undefined;
        this._preparedStatements.clear(); // statements belong to the connection
        if (this._db && this._db.open) {
            try {
                if (!this._db.readonly) this._db.exec("PRAGMA wal_checkpoint"); // write all wal to disk
            } catch (e) {
                // The checkpoint throws on a file that is not a database. The connection is closed all the same:
                // an open handle keeps the file locked on Windows (issue #540)
                log.error(
                    "destroyConnection: Failed to checkpoint the WAL of community",
                    this._community.address,
                    "before closing its DB",
                    e
                );
            } finally {
                this._db.close();
            }
        }
        if (this._keyv) this._keyv.disconnect();

        //@ts-expect-error
        this._db = this._keyv = undefined;
        this._lastFlagScan = undefined;
        this._transactionDepth = 0;

        log("destroyConnection: Destroyed DB connection to community", this._community.address, "successfully");
    }

    createTransaction(): void {
        if (this._transactionDepth === 0) {
            this._db.exec("BEGIN");
            this._guardAgainstTransactionAcrossAwait();
        }
        this._transactionDepth++;
    }

    // The connection and its transaction depth are shared by every challenge exchange and the update loop, so
    // a transaction left open across an await is joined by every write that runs meanwhile, and its rollback
    // discards those writes too (issue #417). Transactions must open and close in one synchronous run. An
    // await always yields to the microtask queue, so a transaction still open when this microtask runs spans
    // one. Under vitest it throws, so a test that reaches such a transaction fails.
    private _guardAgainstTransactionAcrossAwait(): void {
        const transactionGeneration = ++this._transactionGeneration;
        queueMicrotask(() => {
            if (this._transactionDepth === 0 || this._transactionGeneration !== transactionGeneration) return;
            const error = new Error(
                "A DB transaction was left open across an await. Transactions must open and close synchronously (issue #417)"
            );
            this._log.error("createTransaction:", error);
            if (process.env["VITEST"]) throw error;
        });
    }

    // Runs write and then read inside a savepoint that is always rolled back, so the caller gets a row exactly
    // as SQLite stores it without storing it. This lets a check that has to await run on the stored form with
    // no transaction open (issue #417).
    readBackWithoutStoring<T>(opts: { write: () => void; read: () => T }): T {
        this._db.exec("SAVEPOINT read_back_without_storing");
        this._readBackWithoutStoringDepth++;
        try {
            opts.write();
            return opts.read();
        } finally {
            this._readBackWithoutStoringDepth--;
            // what was memoized inside the savepoint was read from rows that are about to be gone
            this._publicationWriteGeneration++;
            this._db.exec("ROLLBACK TO read_back_without_storing");
            this._db.exec("RELEASE read_back_without_storing");
        }
    }

    commitTransaction(): void {
        if (this._transactionDepth > 0) {
            this._transactionDepth--;
            if (this._transactionDepth === 0) {
                this._db.exec("COMMIT");
            }
        }
    }

    rollbackTransaction(): void {
        const log = this._log;
        if (this._transactionDepth > 0) {
            if (this._transactionDepth === 1) {
                try {
                    this._db.exec("ROLLBACK");
                } catch (e) {
                    log.error(`rollbackTransaction: Failed to rollback transaction due to error`, e);
                }
            }
            this._transactionDepth--;
        } else if (this._db && this._db.open && this._db.inTransaction) {
            log(`rollbackTransaction: Transaction depth was 0, but DB was in transaction. Attempting rollback.`);
            try {
                this._db.exec("ROLLBACK");
            } catch (e) {
                log.error(`rollbackTransaction: Failed to rollback transaction (fallback) due to error`, e);
            }
        }
        if (this._transactionDepth < 0) this._transactionDepth = 0;
        log.trace(`rollbackTransaction: Rolledback transaction, this._transactionDepth = ${this._transactionDepth}`);
    }

    async rollbackAllTransactions() {
        const log = this._log;
        let initialDepth = this._transactionDepth;
        while (this._transactionDepth > 0) {
            this.rollbackTransaction();
        }
        if (initialDepth > 0) {
            log.trace(
                `rollbackAllTransactions: Rolled back all transactions. Initial depth was ${initialDepth}, now ${this._transactionDepth}.`
            );
        }
    }

    private _createCommentsTable(tableName: string) {
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${tableName} (
                cid TEXT NOT NULL PRIMARY KEY UNIQUE,
                authorSignerAddress TEXT NOT NULL,
                author TEXT NULLABLE, -- JSON
                link TEXT NULLABLE,
                linkWidth INTEGER NULLABLE,
                linkHeight INTEGER NULLABLE,
                thumbnailUrl TEXT NULLABLE,
                thumbnailUrlWidth INTEGER NULLABLE,
                thumbnailUrlHeight INTEGER NULLABLE,
                parentCid TEXT NULLABLE REFERENCES ${TABLES.COMMENTS}(cid),
                postCid TEXT NOT NULL REFERENCES ${TABLES.COMMENTS}(cid),
                previousCid TEXT NULLABLE,
                communityPublicKey TEXT,
                communityName TEXT,
                content TEXT NULLABLE,
                timestamp INTEGER NOT NULL, 
                signature TEXT NOT NULL, -- JSON
                originalCommentSignatureEncoded TEXT NULLABLE, -- original publication signature before local anonymization
                title TEXT NULLABLE,
                depth INTEGER NOT NULL,
                linkHtmlTagName TEXT NULLABLE,
                flairs TEXT NULLABLE, -- JSON
                spoiler INTEGER NULLABLE, -- BOOLEAN (0/1)
                pendingApproval INTEGER NULLABLE, -- BOOLEAN (0/1)
                number INTEGER NULLABLE,
                postNumber INTEGER NULLABLE,
                nsfw INTEGER NULLABLE, -- BOOLEAN (0/1)
                pseudonymityMode TEXT NULLABLE,
                quotedCids TEXT NULLABLE, -- JSON array
                crosspost TEXT NULLABLE, -- JSON: {cid, comment} of the comment this one reposts, stored verbatim so the embedded record keeps reproducing its cid
                gallery TEXT NULLABLE, -- JSON array of media items, stored verbatim since items are loose and author-signed
                extraProps TEXT NULLABLE, -- JSON
                challengeCommentUpdate TEXT NULLABLE, -- JSON: challenge-supplied partial CommentUpdate seeded into queryCalculatedCommentUpdate with lowest priority
                protocolVersion TEXT NOT NULL,
                insertedAt INTEGER NOT NULL
            )
        `);
    }

    private _createCommentUpdatesTable(tableName: string) {
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${tableName} (
                cid TEXT NOT NULL PRIMARY KEY UNIQUE REFERENCES ${TABLES.COMMENTS}(cid),
                edit TEXT NULLABLE, -- JSON
                upvoteCount INTEGER NOT NULL,
                downvoteCount INTEGER NOT NULL,
                replyCount INTEGER NOT NULL,
                childCount INTEGER NOT NULL,
                number INTEGER NULLABLE,
                postNumber INTEGER NULLABLE,
                flairs TEXT NULLABLE, -- JSON
                spoiler INTEGER NULLABLE, -- BOOLEAN (0/1)
                nsfw INTEGER NULLABLE, -- BOOLEAN (0/1)
                pinned INTEGER NULLABLE, -- BOOLEAN (0/1)
                locked INTEGER NULLABLE, -- BOOLEAN (0/1)
                archived INTEGER NULLABLE, -- BOOLEAN (0/1)
                removed INTEGER NULLABLE, -- BOOLEAN (0/1)
                approved INTEGER NULLABLE, -- BOOLEAN (0/1)
                reason TEXT NULLABLE,
                authorBanExpiresAt INTEGER NULLABLE, -- the ban a mod published on this comment (issue #363)
                updatedAt INTEGER NOT NULL CHECK(updatedAt > 0), 
                protocolVersion TEXT NOT NULL,
                signature TEXT NOT NULL, -- JSON
                author TEXT NULLABLE, -- JSON
                replies TEXT NULLABLE, -- JSON: CID refs per sort (DbRepliesSchema)
                lastChildCid TEXT NULLABLE,
                lastReplyTimestamp INTEGER NULLABLE,
                postUpdatesBucket INTEGER NULLABLE,
                publishedToPostUpdatesMFS INTEGER NOT NULL, -- BOOLEAN (0/1)
                insertedAt INTEGER NOT NULL,
                extraProps TEXT NULLABLE -- JSON: unknown keys of the signed record (issue #572); a snapshot, this table is rebuilt on every DB_VERSION bump
            )
        `);
    }

    // The comment tree lookups every page and update cycle runs: children of a comment (reply pages, stale_replies),
    // every reply under a post (requireReplies sorts). Without them each is a full scan of the comments table.
    private _createCommentsIndexes() {
        this._db.exec(`CREATE INDEX IF NOT EXISTS idx_comments_parentCid ON ${TABLES.COMMENTS}(parentCid)`);
        this._db.exec(`CREATE INDEX IF NOT EXISTS idx_comments_postCid ON ${TABLES.COMMENTS}(postCid)`);
    }

    // A new comment checks for duplicates before and after the challenge (#653). SQLite needs an index
    // for each side of the signature OR, and likewise for the author address/domain lookup in moderation.
    // Match the predicates of the two MAX queries so SQLite can read the last eligible number directly.
    private _createPublicationIndexes() {
        const notPending = this._pendingApprovalClause(TABLES.COMMENTS);
        this._db.exec(`
            CREATE INDEX IF NOT EXISTS idx_comments_signature ON ${TABLES.COMMENTS}(${COMMENT_SIGNATURE_SQL});
            CREATE INDEX IF NOT EXISTS idx_comments_originalCommentSignatureEncoded
                ON ${TABLES.COMMENTS}(originalCommentSignatureEncoded) WHERE originalCommentSignatureEncoded IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_comments_number
                ON ${TABLES.COMMENTS}(number) WHERE number IS NOT NULL AND ${notPending};
            CREATE INDEX IF NOT EXISTS idx_comments_postNumber
                ON ${TABLES.COMMENTS}(postNumber) WHERE postNumber IS NOT NULL AND depth = 0 AND ${notPending};
            CREATE INDEX IF NOT EXISTS idx_comments_pendingApproval
                ON ${TABLES.COMMENTS}(pendingApproval) WHERE pendingApproval = 1;
            CREATE INDEX IF NOT EXISTS idx_commentModerations_targetAuthorSignerAddress
                ON ${TABLES.COMMENT_MODERATIONS}(targetAuthorSignerAddress) WHERE targetAuthorSignerAddress IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_commentModerations_targetAuthorDomain
                ON ${TABLES.COMMENT_MODERATIONS}(targetAuthorDomain) WHERE targetAuthorDomain IS NOT NULL;
        `);
    }

    private _createVotesTable(tableName: string) {
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${tableName} (
                commentCid TEXT NOT NULL REFERENCES ${TABLES.COMMENTS}(cid),
                authorSignerAddress TEXT NOT NULL,
                timestamp INTEGER CHECK(timestamp > 0) NOT NULL, 
                vote INTEGER CHECK(vote BETWEEN -1 AND 1) NOT NULL,
                protocolVersion TEXT NOT NULL,
                insertedAt INTEGER NOT NULL, 
                extraProps TEXT NULLABLE, -- JSON
                PRIMARY KEY (commentCid, authorSignerAddress)
            )
        `);
    }

    private _createCommentEditsTable(tableName: string) {
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${tableName} (
                commentCid TEXT NOT NULL REFERENCES ${TABLES.COMMENTS}(cid),
                authorSignerAddress TEXT NOT NULL,
                author TEXT NULLABLE, -- JSON
                signature TEXT NOT NULL, -- JSON
                protocolVersion TEXT NOT NULL,
                communityPublicKey TEXT,
                communityName TEXT,
                timestamp INTEGER CHECK(timestamp > 0) NOT NULL,
                content TEXT NULLABLE,
                reason TEXT NULLABLE,
                deleted INTEGER NULLABLE, -- BOOLEAN (0/1)
                flairs TEXT NULLABLE, -- JSON
                spoiler INTEGER NULLABLE, -- BOOLEAN (0/1)
                nsfw INTEGER NULLABLE, -- BOOLEAN (0/1)
                isAuthorEdit INTEGER NOT NULL, -- BOOLEAN (0/1)
                insertedAt INTEGER NOT NULL, 
                extraProps TEXT NULLABLE -- JSON
            )
        `);
    }

    private _createCommentModerationsTable(tableName: string) {
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${tableName} (
                commentCid TEXT NOT NULL,
                author TEXT NULLABLE, -- JSON
                signature TEXT NOT NULL, -- JSON
                modSignerAddress TEXT NOT NULL,
                protocolVersion TEXT NOT NULL,
                communityPublicKey TEXT,
                communityName TEXT,
                timestamp INTEGER CHECK(timestamp > 0) NOT NULL,
                commentModeration TEXT NOT NULL, -- JSON
                insertedAt INTEGER NOT NULL,
                extraProps TEXT NULLABLE, -- JSON
                targetAuthorSignerAddress TEXT NULLABLE, -- the signer address of the comment author being moderated (for bans/flairs)
                targetAuthorDomain TEXT NULLABLE -- the domain address (e.g., spammer.bso) of the comment author being moderated
            )
        `);
    }

    private _createPseudonymityAliasesTable(tableName: string) {
        this._db.exec(`
            CREATE TABLE IF NOT EXISTS ${tableName} (
                commentCid TEXT NOT NULL PRIMARY KEY UNIQUE REFERENCES ${TABLES.COMMENTS}(cid) ON DELETE CASCADE,
                aliasPrivateKey TEXT NOT NULL,
                originalAuthorPublicKey TEXT NOT NULL,
                originalAuthorSignerAddress TEXT NULLABLE, -- derived from originalAuthorPublicKey at insert, so an author's aliases are an indexed lookup (issue #351)
                originalAuthorName TEXT NULLABLE, -- the original author's name (e.g., user.bso) if they used one
                mode TEXT NOT NULL CHECK(mode IN ('per-post', 'per-reply', 'per-author')),
                insertedAt INTEGER NOT NULL
            )
        `);
    }

    // The lookups the update cycle runs per comment: an author's comments (author.community karma), an author's
    // aliases, and a comment's edits and moderations (flags, reason, flairs, approval, the author's latest edit).
    // Without them each is a full scan of its table (issue #351).
    private _createAuthorIndexes() {
        this._db.exec(`CREATE INDEX IF NOT EXISTS idx_comments_authorSignerAddress ON ${TABLES.COMMENTS}(authorSignerAddress)`);
        this._db.exec(
            `CREATE INDEX IF NOT EXISTS idx_pseudonymityAliases_originalAuthorSignerAddress ON ${TABLES.PSEUDONYMITY_ALIASES}(originalAuthorSignerAddress)`
        );
        this._db.exec(`CREATE INDEX IF NOT EXISTS idx_commentEdits_commentCid ON ${TABLES.COMMENT_EDITS}(commentCid)`);
        this._db.exec(`CREATE INDEX IF NOT EXISTS idx_commentModerations_commentCid ON ${TABLES.COMMENT_MODERATIONS}(commentCid)`);
    }

    // A reply never has a bucket. The other two partial indexes cover the small exception
    // sets used by the purge scheduler and the count of visible comments.
    private _createUpdateIndexes() {
        this._db.exec(`
            CREATE INDEX IF NOT EXISTS idx_commentUpdates_postBuckets
                ON ${TABLES.COMMENT_UPDATES}(postUpdatesBucket, cid) WHERE postUpdatesBucket IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_commentUpdates_disapproved
                ON ${TABLES.COMMENT_UPDATES}(cid) WHERE approved = 0 OR approved = 'false';
            CREATE INDEX IF NOT EXISTS idx_commentUpdates_removedOrEdited
                ON ${TABLES.COMMENT_UPDATES}(cid) WHERE removed IS TRUE OR edit IS NOT NULL;
        `);
    }

    getDbVersion(): number {
        const result = this._db.pragma("user_version", { simple: true }) as number;
        return Number(result);
    }

    _migrateOldSettings(oldSettings: InternalCommunityRecordBeforeFirstUpdateType["settings"]) {
        const fieldsToRemove = ["post", "reply", "vote", "address", "role"] as const;
        const newSettings = clone(oldSettings);
        if (Array.isArray(newSettings.challenges)) {
            // Filter out challenges that reference removed built-in names
            newSettings.challenges = newSettings.challenges.filter((cs) => !cs.name || cs.path || cs.name in pkcJsChallenges);
            for (const oldChallengeSetting of newSettings.challenges)
                if (oldChallengeSetting.exclude)
                    for (const oldExcludeSetting of oldChallengeSetting.exclude) {
                        // < v42: the conflated `exclude.address` is split by kind into `publicKeys` (key-derived,
                        // verified against the signature) and `names` (domain, resolved to the signer). Issue #267.
                        // < v42: `exclude.role` renamed to `exclude.roles` (array fields are plural)
                        if (Array.isArray(oldExcludeSetting.role)) {
                            const oldRoles = oldExcludeSetting.role.filter((role): role is string => typeof role === "string");
                            if (oldRoles.length > 0)
                                oldExcludeSetting.roles = [...new Set([...(oldExcludeSetting.roles ?? []), ...oldRoles])];
                        }
                        if (Array.isArray(oldExcludeSetting.address)) {
                            const oldAddresses = oldExcludeSetting.address.filter(
                                (address): address is string => typeof address === "string"
                            );
                            const domains = oldAddresses.filter((address) => isStringDomain(address));
                            const signerAddresses = oldAddresses.filter((address) => !isStringDomain(address));
                            if (domains.length > 0)
                                oldExcludeSetting.names = [...new Set([...(oldExcludeSetting.names ?? []), ...domains])];
                            if (signerAddresses.length > 0)
                                oldExcludeSetting.publicKeys = [...new Set([...(oldExcludeSetting.publicKeys ?? []), ...signerAddresses])];
                        }
                        for (const fieldToMove of fieldsToRemove) delete oldExcludeSetting[fieldToMove];
                    }
        }
        return newSettings;
    }

    async _createOrMigrateTablesIfNeeded() {
        const log = this._log;
        const currentDbVersion = this.getDbVersion();
        log.trace(`createOrMigrateTablesIfNeeded: current db version: ${currentDbVersion}`);

        if (currentDbVersion > env.DB_VERSION)
            throw new Error(
                `DB version ${currentDbVersion} is greater than the latest version ${env.DB_VERSION}. You need to upgrade your client to accommodate the new DB version`
            );

        // 0 is a database with no tables yet. No database older than v37 is left, and the steps that converted the schema
        // from before the community rename are gone with the code that read its records (issue #669)
        if (currentDbVersion > 0 && currentDbVersion < OLDEST_MIGRATABLE_DB_VERSION)
            throw new Error(
                `DB version ${currentDbVersion} is older than ${OLDEST_MIGRATABLE_DB_VERSION}, the oldest this version of pkc-js can migrate. Start the community once with pkc-js 0.0.171 to migrate it, then upgrade again`
            );

        const needToMigrate = currentDbVersion < env.DB_VERSION;
        const dbPath = this._dbConfig.filename;
        let backupDbPath: string | undefined;
        const dbExistsAlready = fs.existsSync(dbPath);

        if (needToMigrate && dbExistsAlready && currentDbVersion > 0) {
            backupDbPath = path.join(
                path.dirname(dbPath),
                ".backup_before_migration",
                `${path.basename(dbPath)}.${currentDbVersion}.${timestamp()}`
            );
            if (!fs.existsSync(path.dirname(backupDbPath))) await fs.promises.mkdir(path.dirname(backupDbPath), { recursive: true });
            // Through the open connection, which is not closed: start() migrates on the connection it runs on
            await this._timeMigrationStep(`Copying db ${path.basename(dbPath)} to ${backupDbPath} before migration`, () =>
                this._db.backup(backupDbPath!)
            );
        }

        // After the copy, which is the database as the version it came from left it: creating the table moves the cids
        // an older stored state had waiting to be unpinned into it. Before the migration, which queues into it.
        this._hasUnreferencedPinsTable({ create: true });

        if (needToMigrate) {
            this._db.exec("PRAGMA foreign_keys = OFF");
            const tablesToDrop = ["challengeRequests", "challenges", "challengeAnswers", "challengeVerifications", "signers"];
            for (const tableName of tablesToDrop) this._db.exec(`DROP TABLE IF EXISTS ${tableName}`);
            // The table about to be dropped is the only record of where the comments a purge below takes are published
            if (currentDbVersion < 50) this._queueCleanupOfCommentsAMigrationWillPurge(this._signedForAnEthName());
            if (currentDbVersion < 52) this._queueCleanupOfCommentsAMigrationWillPurge(IN_THE_PRE_RENAME_FORMAT);
            // and of every reply page the community has pinned: the rebuilt rows name new pages (issue #671)
            this._queueReplyPagesOfCommentUpdatesForUnpin();
            this._queueWhatTheStoredStateNamesForUnpin();
            this._db.exec(`DROP TABLE IF EXISTS ${TABLES.COMMENT_UPDATES}`);
        }

        this._columnNamesByTable = {}; // the loop below rewrites every table's schema
        this._preparedStatements.clear();
        this._lastFlagScan = undefined; // dropping a table drops its TEMP triggers too
        const createTableFunctions = [
            this._createCommentsTable.bind(this),
            this._createCommentUpdatesTable.bind(this),
            this._createVotesTable.bind(this),
            this._createCommentModerationsTable.bind(this),
            this._createCommentEditsTable.bind(this),
            this._createPseudonymityAliasesTable.bind(this)
        ];
        const tables = Object.values(TABLES);

        for (let i = 0; i < tables.length; i++) {
            const tableName = tables[i];
            const tableExists = this._tableExists(tableName);
            const tempTableName = `${tableName}_${env.DB_VERSION}_new`;
            if (!tableExists && needToMigrate && this._tableExists(tempTableName)) {
                // An earlier run of this migration was killed between dropping the table and renaming its migrated copy,
                // when the two were separate commits. The copy is complete (the drop only ran after it), so it becomes the
                // table; creating an empty one here would lose every row
                log(
                    `createOrMigrateTablesIfNeeded: Table ${tableName} is missing but its migrated copy ${tempTableName} exists. Will restore the table from it`
                );
                this._db.exec(`ALTER TABLE ${tempTableName} RENAME TO ${tableName}`);
            } else if (!tableExists) {
                log(`createOrMigrateTablesIfNeeded: Table ${tableName} does not exist. Will create schema`);
                createTableFunctions[i](tableName);
            } else if (tableExists && needToMigrate) {
                await this._timeMigrationStep(
                    `Migrating table ${tableName} (${this._countRows(tableName)} rows) to new schema`,
                    async () => {
                        this._db.exec(`DROP TABLE IF EXISTS ${tempTableName}`);
                        createTableFunctions[i](tempTableName);
                        await this._copyTable(tableName, tempTableName, currentDbVersion);
                        // One commit, so a crash leaves either the old table or its migrated copy under the table's name,
                        // never neither (user_version is only bumped after every table, so the next start migrates again)
                        this._db.transaction(() => {
                            this._db.exec(`DROP TABLE ${tableName}`);
                            this._db.exec(`ALTER TABLE ${tempTableName} RENAME TO ${tableName}`);
                        })();
                    }
                );
            }
        }

        this._createUpdateIndexes();
        this._createCommentsIndexes(); // idempotent; the migration loop above recreates the tables without them
        this._createAuthorIndexes();
        this._createPublicationIndexes();

        if (needToMigrate) {
            // Before the sweeps below, so they do not verify rows that are about to go
            if (currentDbVersion < 50) this._purgePublicationsSignedForAnEthName();
            if (currentDbVersion < 52) this._purgePublicationsInThePreRenameFormat();
            // Each sweep is logged with its size and duration, so a long migration on a large community does not look like a
            // hung one (issue #652)
            await this._timeMigrationStep(`Verifying the schema and signature of ${this._countRows(TABLES.COMMENTS)} comments`, () =>
                this._purgeCommentsWithInvalidSchemaOrSignature()
            );
            await this._timeMigrationStep(
                `Verifying the schema and signature of ${this._countRows(TABLES.COMMENT_EDITS)} comment edits`,
                () => this._purgeCommentEditsWithInvalidSchemaOrSignature()
            );
            await this._timeMigrationStep(
                `Purging duplicate signatures among ${this._countRows(TABLES.COMMENTS)} comments, ${this._countRows(TABLES.COMMENT_EDITS)} comment edits and ${this._countRows(TABLES.COMMENT_MODERATIONS)} comment moderations`,
                () => this._purgePublicationTablesWithDuplicateSignatures()
            );
            if (currentDbVersion < 52) this._purgeModerationsOfCommentsNoLongerStored();
            if (currentDbVersion < 29) this._backfillApprovedCommentNumbers();
            if (currentDbVersion < 31) this._backfillTargetAuthorSignerAddress();
            if (currentDbVersion < 32) this._backfillTargetAuthorDomain();
            // v47: records are refused when a key is named like an object member or starts with `_` (the purges above
            // apply that rule to the comments and edits stored by an older version). The challenge extras a row holds are
            // community-chosen, not author-signed, so the offending keys are dropped from them instead of the row
            if (currentDbVersion < 47) this._stripForbiddenKeysFromChallengeCommentUpdates();

            this._db.exec("PRAGMA foreign_keys = ON");
            this._db.pragma(`user_version = ${env.DB_VERSION}`);
            await this.initDbIfNeeded(); // to init keyv

            const internalState = this.keyvHas(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY])
                ? ((await this.keyvGet(STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY])) as
                      | InternalCommunityRecordAfterFirstUpdateType
                      | InternalCommunityRecordBeforeFirstUpdateType)
                : undefined;
            if (internalState) {
                const protocolVersion = internalState.protocolVersion || env.PROTOCOL_VERSION;
                const _usingDefaultChallenge =
                    "_usingDefaultChallenge" in internalState
                        ? internalState._usingDefaultChallenge
                        : //@ts-expect-error - fallback for old DB records that predate _usingDefaultChallenge field
                          isDefaultChallengeStructure(internalState?.settings?.challenges);
                const updateCid: string =
                    "updateCid" in internalState && typeof internalState.updateCid === "string"
                        ? internalState.updateCid
                        : "QmYHzA8euDgUpNy3fh7JRwpPwt6jCgF35YTutYkyGGyr8f";
                const newSettings = this._migrateOldSettings(internalState.settings);
                const newChallenges = newSettings.challenges
                    ? await Promise.all(
                          newSettings.challenges?.map(
                              async (cs, challengeIndex) =>
                                  (
                                      await getCommunityChallengeFromCommunityChallengeSettings({
                                          communityChallengeSettings: cs,
                                          challengeIndex,
                                          pkc: this._community._pkc,
                                          log: this._community._log
                                      })
                                  ).communityChallenge
                          )
                      )
                    : newSettings.challenges;
                await updateDbInternalState(this._community, {
                    posts: undefined,
                    challenges: newChallenges,
                    settings: newSettings,
                    updateCid,
                    protocolVersion,
                    _usingDefaultChallenge
                });
            }
        }
        this._db.exec(`VACUUM;`); // Run vacuum outside transaction or after commit

        const newDbVersion = this.getDbVersion();
        assert.equal(newDbVersion, env.DB_VERSION);
        this._createdTables = true;
        this._columnNamesByTable = {}; // every table now carries the latest schema
        this._preparedStatements.clear();
        if (needToMigrate)
            log(
                `createOrMigrateTablesIfNeeded: Created/migrated the tables to the latest (${newDbVersion}) version and saved to path`,
                this._dbConfig.filename
            );
        if (backupDbPath) {
            // The migration is done, so a backup that can't be removed must not fail it: on Windows the file can be
            // busy for a moment, and a leftover backup is harmless while a community that won't start is not
            try {
                await removeFileRetryingWhileBusy(backupDbPath, { log });
            } catch (e) {
                log.error(
                    `createOrMigrateTablesIfNeeded: Failed to remove the pre-migration backup ${backupDbPath}. It is no longer needed and can be deleted`,
                    e
                );
            }
        }
    }

    // False for a DB a migration was killed in: it drops commentUpdates first and rebuilds every table after that, so until
    // the next start() finishes the migration either table can be missing
    hasCommentsAndCommentUpdatesTables(): boolean {
        return this._tableExists(TABLES.COMMENTS) && this._tableExists(TABLES.COMMENT_UPDATES);
    }

    private _tableExists(tableName: string): boolean {
        const stmt = this._db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?");
        return !!stmt.get(tableName);
    }

    private _backfillApprovedCommentNumbers() {
        const log = this._log;
        const comments = this._db
            .prepare(`SELECT cid, depth FROM ${TABLES.COMMENTS} WHERE pendingApproval IS NULL OR pendingApproval != 1 ORDER BY rowid ASC`)
            .all() as { cid: string; depth: number }[];

        if (comments.length === 0) return;

        let nextNumber = 1;
        let nextPostNumber = 1;
        const updateStmt = this._db.prepare(`UPDATE ${TABLES.COMMENTS} SET number = ?, postNumber = ? WHERE cid = ?`);
        const updateMany = this._db.transaction((items: { cid: string; depth: number }[]) => {
            for (const comment of items) {
                const postNumber = comment.depth === 0 ? nextPostNumber++ : null;
                updateStmt.run(nextNumber++, postNumber, comment.cid);
            }
        });
        updateMany(comments);
        log(`_backfillApprovedCommentNumbers: Backfilled number/postNumber for ${comments.length} non-pending comments`);
    }

    private _backfillTargetAuthorSignerAddress() {
        const log = this._log;

        // Find comment moderations that have author-related edits (bans/flairs) but no targetAuthorSignerAddress
        const moderationsToUpdate = this._db
            .prepare(
                `
            SELECT cm.rowid, cm.commentCid, c.authorSignerAddress,
                   pa.originalAuthorPublicKey
            FROM ${TABLES.COMMENT_MODERATIONS} cm
            LEFT JOIN ${TABLES.COMMENTS} c ON cm.commentCid = c.cid
            LEFT JOIN ${TABLES.PSEUDONYMITY_ALIASES} pa ON cm.commentCid = pa.commentCid
            WHERE cm.targetAuthorSignerAddress IS NULL
              AND json_extract(cm.commentModeration, '$.author') IS NOT NULL
        `
            )
            .all() as {
            rowid: number;
            commentCid: string;
            authorSignerAddress: string | null;
            originalAuthorPublicKey: string | null;
        }[];

        if (moderationsToUpdate.length === 0) return;

        const updateStmt = this._db.prepare(`UPDATE ${TABLES.COMMENT_MODERATIONS} SET targetAuthorSignerAddress = ? WHERE rowid = ?`);

        const updateMany = this._db.transaction((items: typeof moderationsToUpdate) => {
            for (const mod of items) {
                let targetAddress: string | null = null;

                // If the comment was published with pseudonymity, use the original author's address
                if (mod.originalAuthorPublicKey) {
                    try {
                        targetAddress = getPKCAddressFromPublicKeySync(mod.originalAuthorPublicKey);
                    } catch {
                        // If we can't derive the address from the public key, fall back to authorSignerAddress
                        targetAddress = mod.authorSignerAddress;
                    }
                } else {
                    targetAddress = mod.authorSignerAddress;
                }

                if (targetAddress) {
                    updateStmt.run(targetAddress, mod.rowid);
                }
            }
        });

        updateMany(moderationsToUpdate);
        log(
            `_backfillTargetAuthorSignerAddress: Backfilled targetAuthorSignerAddress for ${moderationsToUpdate.length} comment moderations`
        );
    }

    // comments.challengeCommentUpdate is spread into every CommentUpdate the community signs, and a CommentUpdate with a
    // forbidden key (see isForbiddenRecordKey) no longer verifies, so a stored extra with such a key would stall the
    // update cycle. The comment stays, only the key goes
    private _stripForbiddenKeysFromChallengeCommentUpdates() {
        const log = this._log;
        const rows = this._db
            .prepare(`SELECT cid, challengeCommentUpdate FROM ${TABLES.COMMENTS} WHERE challengeCommentUpdate IS NOT NULL`)
            .all() as { cid: string; challengeCommentUpdate: string }[];
        const update = this._db.prepare(`UPDATE ${TABLES.COMMENTS} SET challengeCommentUpdate = ? WHERE cid = ?`);
        for (const row of rows) {
            let extras: Record<string, unknown>;
            try {
                extras = JSON.parse(row.challengeCommentUpdate);
            } catch {
                continue; // not valid JSON: the query path reports it, this sweep only strips keys
            }
            if (typeof extras !== "object" || extras === null) continue;
            const topLevel = forbiddenKeysOf(extras);
            const author = extras.author as Record<string, unknown> | undefined;
            const authorKeys = forbiddenKeysOf(author);
            if (topLevel.length === 0 && authorKeys.length === 0) continue;
            log(
                `_stripForbiddenKeysFromChallengeCommentUpdates: Comment ${row.cid} has challenge commentUpdate keys that are no longer allowed, dropping`,
                [...topLevel, ...authorKeys]
            );
            const cleaned: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(extras)) if (!topLevel.includes(key)) cleaned[key] = value;
            if (author && authorKeys.length > 0) {
                const cleanedAuthor: Record<string, unknown> = {};
                for (const [key, value] of Object.entries(author)) if (!authorKeys.includes(key)) cleanedAuthor[key] = value;
                cleaned.author = cleanedAuthor;
            }
            update.run(Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned) : null, row.cid);
        }
    }

    private _backfillTargetAuthorDomain() {
        const log = this._log;

        // Find comment moderations that have author-related edits (bans/flairs) but no targetAuthorDomain
        // and the comment author used a domain address
        const moderationsToUpdate = this._db
            .prepare(
                `
            SELECT cm.rowid, c.author as commentAuthor,
                   pa.originalAuthorName
            FROM ${TABLES.COMMENT_MODERATIONS} cm
            LEFT JOIN ${TABLES.COMMENTS} c ON cm.commentCid = c.cid
            LEFT JOIN ${TABLES.PSEUDONYMITY_ALIASES} pa ON cm.commentCid = pa.commentCid
            WHERE cm.targetAuthorDomain IS NULL
              AND json_extract(cm.commentModeration, '$.author') IS NOT NULL
        `
            )
            .all() as {
            rowid: number;
            commentAuthor: string | null;
            originalAuthorName: string | null;
        }[];

        if (moderationsToUpdate.length === 0) return;

        const updateStmt = this._db.prepare(`UPDATE ${TABLES.COMMENT_MODERATIONS} SET targetAuthorDomain = ? WHERE rowid = ?`);

        let updatedCount = 0;
        const updateMany = this._db.transaction((items: typeof moderationsToUpdate) => {
            for (const mod of items) {
                let targetDomain: string | null = null;

                // If the comment was published with pseudonymity, use the original author's domain
                if (mod.originalAuthorName) {
                    targetDomain = mod.originalAuthorName;
                } else if (mod.commentAuthor) {
                    try {
                        const author = JSON.parse(mod.commentAuthor) as { address?: string; name?: string };
                        targetDomain = getAuthorNameFromWire(author) || null;
                    } catch {
                        // Ignore parse errors
                    }
                }

                if (targetDomain) {
                    updateStmt.run(targetDomain, mod.rowid);
                    updatedCount++;
                }
            }
        });

        updateMany(moderationsToUpdate);
        log(`_backfillTargetAuthorDomain: Backfilled targetAuthorDomain for ${updatedCount} comment moderations`);
    }

    private _getColumnNames(tableName: string): string[] {
        const results = this._db.pragma(`table_info(${tableName})`) as { name: string }[];
        return results.map((col) => col.name);
    }

    // Query column lists are derived from the zod schemas, which describe the *code's* view of a
    // record. A DB that has not been migrated yet is one or more columns behind that view, and
    // createCommunity() reads the DB (resolveDbPostsCidRefs) before start() gets the chance to
    // migrate it — selecting a column the table does not have throws and the community can never be
    // loaded, let alone migrated (issue #273). Intersecting with the table's real columns keeps such
    // a DB readable; the fields left out are optional on the wire and the migration in start()
    // backfills the schema immediately after.
    private _existingColumns(tableName: string, columns: string[]): string[] {
        if (!this._columnNamesByTable[tableName]) this._columnNamesByTable[tableName] = this._getColumnNames(tableName);
        const existing = this._columnNamesByTable[tableName];
        return columns.filter((column) => existing.includes(column));
    }

    private _countRows(tableName: string): number {
        return (this._db.prepare(`SELECT COUNT(*) AS rowCount FROM ${tableName}`).get() as { rowCount: number }).rowCount;
    }

    private async _timeMigrationStep<T>(description: string, step: () => T | Promise<T>): Promise<T> {
        const startedAt = performance.now();
        this._log(`createOrMigrateTablesIfNeeded: ${description}`);
        const result = await step();
        this._log(`createOrMigrateTablesIfNeeded: Done in ${Math.round(performance.now() - startedAt)} ms: ${description}`);
        return result;
    }

    private async _copyTable(srcTable: string, dstTable: string, currentDbVersion: number) {
        const log = this._log;
        const dstTableColumns = this._getColumnNames(dstTable);
        // Include rowid in the SELECT to preserve it
        const srcRecordsRaw: any[] = this._db.prepare(`SELECT rowid, * FROM ${srcTable} ORDER BY rowid ASC`).all();

        if (srcRecordsRaw.length > 0) {
            log(`copyTable: Attempting to copy ${srcRecordsRaw.length} records from ${srcTable} to ${dstTable}`);

            // Add rowid to the column list for insertion
            const columnsWithRowid = ["rowid", ...dstTableColumns];
            const insertStmt = this._db.prepare(
                `INSERT INTO ${dstTable} (${columnsWithRowid.join(", ")}) VALUES (${columnsWithRowid.map(() => "?").join(", ")})`
            );

            const recordsToInsert = [];
            for (let srcRecord of srcRecordsRaw) {
                srcRecord = { ...srcRecord }; // Ensure mutable

                // Pre-process specific migrations
                if (currentDbVersion <= 11 && srcTable === TABLES.COMMENT_EDITS) {
                    const parsedSig: CommentEditSignature =
                        typeof srcRecord.signature === "string" ? JSON.parse(srcRecord.signature) : srcRecord.signature;
                    const commentToBeEdited = this.queryComment(srcRecord.commentCid);
                    if (!commentToBeEdited) throw Error(`Failed to compute isAuthorEdit for ${srcRecord.commentCid}`);
                    srcRecord["isAuthorEdit"] = parsedSig.publicKey === commentToBeEdited.signature.publicKey;

                    const commentEditFieldsNotIncludedAnymore = ["removed"];
                    const extraProps = removeNullUndefinedValues(pick(srcRecord, commentEditFieldsNotIncludedAnymore)) as Record<
                        string,
                        any
                    >;

                    if (Object.keys(extraProps).length > 0) srcRecord.extraProps = { ...srcRecord.extraProps, ...extraProps };
                }
                if (currentDbVersion <= 12 && srcRecord["authorAddress"] && srcRecord["signature"]) {
                    const sig = typeof srcRecord.signature === "string" ? JSON.parse(srcRecord.signature) : srcRecord.signature;
                    srcRecord["authorSignerAddress"] = await getPKCAddressFromPublicKey(sig["publicKey"]);
                }
                if (srcTable === TABLES.COMMENTS) {
                    const commentIpfsFieldsNotIncludedAnymore = ["ipnsName"];
                    const extraProps = removeNullUndefinedValues(pick(srcRecord, commentIpfsFieldsNotIncludedAnymore)) as Record<
                        string,
                        any
                    >;

                    if (Object.keys(extraProps).length > 0) srcRecord.extraProps = { ...srcRecord.extraProps, ...extraProps };
                }

                // Rename pseudonymityAliases columns (v38 → v39)
                if (currentDbVersion < 39 && srcTable === TABLES.PSEUDONYMITY_ALIASES) {
                    if (srcRecord["originalAuthorSignerPublicKey"] !== undefined) {
                        srcRecord["originalAuthorPublicKey"] = srcRecord["originalAuthorSignerPublicKey"];
                        delete srcRecord["originalAuthorSignerPublicKey"];
                    }
                    if (srcRecord["originalAuthorDomain"] !== undefined) {
                        srcRecord["originalAuthorName"] = srcRecord["originalAuthorDomain"];
                        delete srcRecord["originalAuthorDomain"];
                    }
                }

                // The alias reverse-lookup column (v42 → v43, issue #351). After the v39 rename above, so a pre-v39 row's key
                // is already under originalAuthorPublicKey when it is derived.
                if (
                    currentDbVersion < 43 &&
                    srcTable === TABLES.PSEUDONYMITY_ALIASES &&
                    typeof srcRecord["originalAuthorPublicKey"] === "string"
                )
                    srcRecord["originalAuthorSignerAddress"] = deriveAliasOriginalAuthorSignerAddress(srcRecord["originalAuthorPublicKey"]);

                // Prepare record for insertion (stringify JSONs, convert booleans)
                const processedRecord = this._processRecordsForDbBeforeInsert([srcRecord])[0];

                // Map values including rowid (preserve the original rowid value)
                const finalRecordValues = columnsWithRowid.map((col) => {
                    if (col === "rowid") {
                        return srcRecord.rowid; // Use original rowid value
                    }
                    return processedRecord[col];
                });
                recordsToInsert.push(finalRecordValues);
            }

            if (recordsToInsert.length > 0) {
                const insertMany = this._db.transaction((items: any[][]) => {
                    for (const itemArgs of items) {
                        insertStmt.run(...itemArgs);
                    }
                });
                insertMany(recordsToInsert);
            }
        }
        log(`copyTable: copied table ${srcTable} to table ${dstTable}`);
    }

    // What the comments a migration's purge is about to take leave in kubo, queued for cleanup before anything is
    // changed: the pin on each comment, a post's CommentUpdate file in its postUpdates bucket, and the pinned pages of
    // a comment's replies. Done here and not in the purge because every migration starts by dropping the commentUpdates
    // table, the only place that says where those files and pages are, and the purge runs after the tables are
    // rewritten. Without it the purged posts' files would stay in postUpdates, which the community's record points at,
    // and keep being served.
    // The cids go into the unreferencedPins table and the MFS paths into the community's stored state, before the table
    // is dropped. A process that dies anywhere after this point, during the migration or before its first publish cycle
    // has cleaned up, finds them again on its next start; the migration, if it runs again, purges what is left and
    // queues the same things.
    // Read on the schema the DB has before the migration, and limited to the comments that go: the ones `purged`
    // selects and everything under them.
    private _queueCleanupOfCommentsAMigrationWillPurge(purged: MigrationPurgeSelection) {
        if (!this._tableExists(TABLES.COMMENTS)) return;
        const columnsOf = (table: string) => (this._db.pragma(`table_info(${table})`) as { name: string }[]).map((column) => column.name);
        // the schema before the migration: a version that predates the crosspost column (v41) has no crosspost to look into
        const commentsWhere =
            purged.whereOnComments && columnsOf(TABLES.COMMENTS).includes("crosspost") ? purged.whereOnComments : purged.where;
        const commentUpdateColumns = this._tableExists(TABLES.COMMENT_UPDATES) ? columnsOf(TABLES.COMMENT_UPDATES) : [];
        const hasBucket = commentUpdateColumns.includes("postUpdatesBucket");
        const hasReplies = commentUpdateColumns.includes("replies");
        const rows = this._db
            .prepare(
                `WITH RECURSIVE toPurge(cid) AS (
                     SELECT cid FROM ${TABLES.COMMENTS} WHERE ${commentsWhere}
                     UNION
                     SELECT child.cid FROM ${TABLES.COMMENTS} child JOIN toPurge ON child.parentCid = toPurge.cid
                 )
                 SELECT toPurge.cid AS cid,
                        ${hasBucket ? "cu.postUpdatesBucket" : "NULL"} AS postUpdatesBucket,
                        ${hasReplies ? "cu.replies" : "NULL"} AS replies
                 FROM toPurge ${commentUpdateColumns.length > 0 ? `LEFT JOIN ${TABLES.COMMENT_UPDATES} cu ON cu.cid = toPurge.cid` : ""}`
            )
            .all(...purged.params) as { cid: string; postUpdatesBucket: number | null; replies: string | null }[];
        if (rows.length === 0) return;
        for (const row of rows) {
            let replies: unknown;
            try {
                replies = typeof row.replies === "string" ? JSON.parse(row.replies) : undefined;
            } catch {
                replies = undefined; // an unreadable row has nothing to unpin
            }
            queueCleanupOfCommentPurgedWithoutRemovingItsBlocks(this._community, {
                cid: row.cid,
                postUpdatesBucket: row.postUpdatesBucket ?? undefined,
                replies: replies && typeof replies === "object" ? <CommentUpdatesRow["replies"]>replies : undefined
            });
        }
        // Unpinned in the first cycle after the upgrade, not after the grace period a superseded cid gets
        flushUnpinGracePeriodOnNextUnpin(this._community);
        // The cids are queued in their table by now. A community that has comments has a stored state, and the MFS
        // paths are merged into it as the publish cycle would store it
        const stateKey = STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY];
        this.runInWriteTransaction(() => {
            if (!this.keyvHas(stateKey)) return;
            const stored = this.keyvGet<{ _mfsPathsToRemove?: string[] }>(stateKey);
            if (!stored) return;
            this.keyvSet(stateKey, {
                ...stored,
                _mfsPathsToRemove: [...new Set([...(stored._mfsPathsToRemove ?? []), ...this._community._mfsPathsToRemove])]
            });
        });
    }

    // The table of a database that has it, created for one that does not when `create` is set. A community can be
    // opened without being migrated (delete() does, and it unpins everything through this queue), and a read-only
    // database cannot be given the table: its queue reads as empty.
    private _unreferencedPinsTableReady = false;
    private _hasUnreferencedPinsTable({ create }: { create: boolean }): boolean {
        if (this._unreferencedPinsTableReady) return true;
        if (!this._tableExists(UNREFERENCED_PINS_TABLE)) {
            if (!create) return false;
            this._createUnreferencedPinsTableIfMissing();
            this._unreferencedPinsTableReady = true;
            // A database created by an older version keeps what was waiting to be unpinned in its stored state. The
            // migration moves it, but delete() opens a community without migrating it and unpins through this table.
            this._queueWhatTheStoredStateNamesForUnpin();
        }
        return (this._unreferencedPinsTableReady = true);
    }

    private _createUnreferencedPinsTableIfMissing() {
        this._db.exec(
            `CREATE TABLE IF NOT EXISTS ${UNREFERENCED_PINS_TABLE} (
                cid TEXT NOT NULL PRIMARY KEY,
                unpinAfter INTEGER NULLABLE -- ms; NULL while the row or record that will name the cid is not stored yet
            ) WITHOUT ROWID`
        );
    }

    // What a migration is about to forget: the rows it drops are the only ones naming the reply pages pinned now, and
    // the rows it rebuilds name the pages generated after it. Read on whatever schema the DB has before the migration.
    private _queueReplyPagesOfCommentUpdatesForUnpin() {
        if (!this._tableExists(TABLES.COMMENT_UPDATES)) return;
        const columns = (this._db.pragma(`table_info(${TABLES.COMMENT_UPDATES})`) as { name: string }[]).map((column) => column.name);
        if (!columns.includes("replies")) return;
        // Read to the end before anything is written: the connection refuses a write while a read is still open on it
        const cids: string[] = [];
        for (const row of this._db
            .prepare(`SELECT replies FROM ${TABLES.COMMENT_UPDATES} WHERE replies IS NOT NULL`)
            .iterate() as Iterable<{ replies: string }>)
            cids.push(...pageCidsOfStoredPages(row.replies));
        this.queueCidsSupersededBeforePublish(cids);
    }

    // What the stored state is the only record of, and the migration is about to change: the posts pages, which are
    // generated again from the rebuilt rows, and the cids that were waiting to be unpinned in an array of the state
    // before v53. Before the tables are migrated and the version is set, so a migration that fails anywhere after this
    // has it done, and one that fails before it does it again.
    private _queueWhatTheStoredStateNamesForUnpin() {
        const stateKey = STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY];
        if (!this._keyv || !this.keyvHas(stateKey)) return;
        const stored = this.keyvGet<{ posts?: unknown; _cidsToUnPin?: unknown }>(stateKey);
        if (!stored) return;
        this.runInWriteTransaction(() => {
            // the posts pages are still what the published record names; the array was superseded and published before
            this.queueCidsSupersededBeforePublish(pageCidsOfStoredPages(stored.posts));
            this.queueCidsForUnpin(
                Array.isArray(stored._cidsToUnPin) ? stored._cidsToUnPin.filter((cid): cid is string => typeof cid === "string") : []
            );
            if ("_cidsToUnPin" in stored) this.keyvSet(stateKey, omit(stored, ["_cidsToUnPin"]));
        });
    }

    private _writeUnreferencedPins(cids: Iterable<string>, sqlFor: (placeholders: string) => string, ...params: number[]) {
        const unique = [...new Set(cids)];
        if (unique.length === 0 || !this._hasUnreferencedPinsTable({ create: false })) return;
        this.runInWriteTransaction(() => {
            for (let i = 0; i < unique.length; i += UNREFERENCED_PINS_WRITE_SLICE) {
                const slice = unique.slice(i, i + UNREFERENCED_PINS_WRITE_SLICE);
                this._db.prepare(sqlFor(slice.map(() => "?").join(","))).run(...slice, ...params);
            }
        });
    }

    // Called before the cycle pins these, so a cycle that fails or a process that dies before it stores what names
    // them leaves a row behind. A cid left by an earlier cycle (due at once) is pinned again here, so it stops being
    // due. A superseded cid keeps the end of its grace period: it was published, readers of that record may still be
    // fetching it, and a cycle that generates the same block again and then fails must not cut that short.
    recordPinsAboutToBeMade(cids: Iterable<string>): void {
        const unique = [...new Set(cids)];
        if (unique.length === 0) return;
        this._hasUnreferencedPinsTable({ create: true });
        const statement = this._prepareCached(
            `INSERT INTO ${UNREFERENCED_PINS_TABLE} (cid, unpinAfter) VALUES (?, NULL)
             ON CONFLICT(cid) DO UPDATE SET unpinAfter = CASE WHEN unpinAfter = 0 THEN NULL ELSE unpinAfter END`
        );
        this.runInWriteTransaction(() => {
            for (const cid of unique) statement.run(cid);
        });
    }

    // A stored row or record names these now. Called in the transaction that stores it.
    forgetPinsNowReferenced(cids: Iterable<string>): void {
        this._writeUnreferencedPins(cids, (placeholders) => `DELETE FROM ${UNREFERENCED_PINS_TABLE} WHERE cid IN (${placeholders})`);
    }

    // Nothing stored names these anymore. An earlier time already set on a cid is kept.
    queueCidsForUnpin(cids: Iterable<string>, unpinAfterMs: number = Date.now() + UNPIN_GRACE_PERIOD_MS): void {
        const unique = [...new Set(cids)];
        if (unique.length === 0) return;
        this._hasUnreferencedPinsTable({ create: true });
        const statement = this._prepareCached(
            `INSERT INTO ${UNREFERENCED_PINS_TABLE} (cid, unpinAfter) VALUES (?, ?)
             ON CONFLICT(cid) DO UPDATE SET unpinAfter = MIN(COALESCE(unpinAfter, excluded.unpinAfter), excluded.unpinAfter)`
        );
        this.runInWriteTransaction(() => {
            for (const cid of unique) statement.run(cid, unpinAfterMs);
        });
    }

    // Rows stopped naming these, and the record that drops them is not published yet: see UNPIN_AFTER_THE_NEXT_PUBLISH.
    // An earlier time already set on a cid is kept, as by queueCidsForUnpin.
    queueCidsSupersededBeforePublish(cids: Iterable<string>): void {
        this.queueCidsForUnpin(cids, UNPIN_AFTER_THE_NEXT_PUBLISH);
    }

    // The cids of a record whose publish errored: Kubo may have applied it, so readers can be pointed at it, and they
    // wait for the next publish that succeeds. This replaces an earlier time on a cid: a block superseded before and
    // still in its grace period (stats back at counts they had) can be named again by that record.
    holdCidsOfARecordWhosePublishErrored(cids: Iterable<string>): void {
        const unique = [...new Set(cids)];
        if (unique.length === 0) return;
        this._hasUnreferencedPinsTable({ create: true });
        const statement = this._prepareCached(
            `INSERT INTO ${UNREFERENCED_PINS_TABLE} (cid, unpinAfter) VALUES (?, ?)
             ON CONFLICT(cid) DO UPDATE SET unpinAfter = excluded.unpinAfter`
        );
        this.runInWriteTransaction(() => {
            for (const cid of unique) statement.run(cid, UNPIN_AFTER_THE_NEXT_PUBLISH);
        });
    }

    // The community has just published: what was waiting for that is superseded for readers from now
    startGraceOfCidsSupersededBeforePublish(unpinAfterMs: number = Date.now() + UNPIN_GRACE_PERIOD_MS): void {
        if (!this._hasUnreferencedPinsTable({ create: false })) return;
        this._prepareCached(`UPDATE ${UNREFERENCED_PINS_TABLE} SET unpinAfter = ? WHERE unpinAfter = ?`).run(
            unpinAfterMs,
            UNPIN_AFTER_THE_NEXT_PUBLISH
        );
    }

    // The pins of a cycle that did not get to store what names them: every row still without a time when the next
    // cycle starts. Never published, so no reader holds them and they are due at once. Returns how many there were.
    // A page serializes to the same cid whenever its content is the same, so a cycle that failed can have recorded a
    // cid a stored row or record already names. Those are checked against everything stored and forgotten instead:
    // unpinning one would take a page the community is publishing away from its readers. The check reads every
    // CommentUpdate row, which is why it runs only when a cycle did leave something behind.
    queuePinsLeftUnreferenced(): number {
        if (!this._hasUnreferencedPinsTable({ create: false })) return 0;
        return this.runInWriteTransaction(() => {
            const left = new Set(
                (this._prepareCached(`SELECT cid FROM ${UNREFERENCED_PINS_TABLE} WHERE unpinAfter IS NULL`).all() as { cid: string }[]).map(
                    (row) => row.cid
                )
            );
            if (left.size === 0) return 0;
            const named: string[] = [];
            const noteIfLeft = (cid: unknown) => {
                if (typeof cid === "string" && left.delete(cid)) named.push(cid);
            };
            for (const row of this._db
                .prepare(`SELECT replies FROM ${TABLES.COMMENT_UPDATES} WHERE replies IS NOT NULL`)
                .iterate() as Iterable<{ replies: string }>)
                for (const cid of pageCidsOfStoredPages(row.replies)) noteIfLeft(cid);
            const stateKey = STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY];
            const state = this.keyvHas(stateKey)
                ? this.keyvGet<{ updateCid?: unknown; statsCid?: unknown; posts?: unknown }>(stateKey)
                : undefined;
            if (state) {
                noteIfLeft(state.updateCid);
                noteIfLeft(state.statsCid);
                for (const cid of pageCidsOfStoredPages(state.posts)) noteIfLeft(cid);
            }
            this.forgetPinsNowReferenced(named);
            return this._prepareCached(`UPDATE ${UNREFERENCED_PINS_TABLE} SET unpinAfter = 0 WHERE unpinAfter IS NULL`).run().changes;
        });
    }

    // The queued cids whose time has passed, or, without a time, every queued cid but the ones still waiting for the next
    // publish: the record readers have names those, so only delete(), which takes the whole community away, includes them.
    queryCidsQueuedForUnpin(dueByMs?: number, { includeAwaitingPublish = false }: { includeAwaitingPublish?: boolean } = {}): string[] {
        if (!this._hasUnreferencedPinsTable({ create: false })) return [];
        const until = dueByMs ?? (includeAwaitingPublish ? UNPIN_AFTER_THE_NEXT_PUBLISH : UNPIN_AFTER_THE_NEXT_PUBLISH - 1);
        const rows = this._prepareCached(`SELECT cid FROM ${UNREFERENCED_PINS_TABLE} WHERE unpinAfter IS NOT NULL AND unpinAfter <= ?`).all(
            until
        ) as { cid: string }[];
        return rows.map((row) => row.cid);
    }

    // Every row, whatever its time, read without a write: for delete() when the database refuses its writes
    queryEveryUnreferencedPin(): string[] {
        if (!this._hasUnreferencedPinsTable({ create: false })) return [];
        return (this._prepareCached(`SELECT cid FROM ${UNREFERENCED_PINS_TABLE}`).all() as { cid: string }[]).map((row) => row.cid);
    }

    countCidsQueuedForUnpin({ includeAwaitingPublish = false }: { includeAwaitingPublish?: boolean } = {}): number {
        if (!this._hasUnreferencedPinsTable({ create: false })) return 0;
        return (
            this._prepareCached(
                `SELECT COUNT(*) AS count FROM ${UNREFERENCED_PINS_TABLE} WHERE unpinAfter IS NOT NULL AND unpinAfter <= ?`
            ).get(includeAwaitingPublish ? UNPIN_AFTER_THE_NEXT_PUBLISH : UNPIN_AFTER_THE_NEXT_PUBLISH - 1) as { count: number }
        ).count;
    }

    // After their pins were removed. Not a cid the cycle recorded again meanwhile: that one is pinned.
    removeUnpinnedCidsFromQueue(cids: Iterable<string>): void {
        this._writeUnreferencedPins(
            cids,
            (placeholders) => `DELETE FROM ${UNREFERENCED_PINS_TABLE} WHERE unpinAfter IS NOT NULL AND cid IN (${placeholders})`
        );
    }

    // What a migration's purge does with the publications `purged` selects: each comment goes with everything under it
    // (a reply cannot be reached without its parent), and the comment edits and comment moderations go on their own,
    // whether or not their comment stays. The moderations are purged too, unlike in any other purge, which keeps them
    // so that a ban outlives the comment it was issued on: an author ban issued through a purged moderation ends here.
    private _purgePublicationsAMigrationSelects(purged: MigrationPurgeSelection) {
        const cids = (
            this._db
                .prepare(`SELECT cid FROM ${TABLES.COMMENTS} WHERE ${purged.whereOnComments ?? purged.where} ORDER BY rowid ASC`)
                .all(...purged.params) as {
                cid: string;
            }[]
        ).map((row) => row.cid);
        const alreadyPurgedCids = new Set<string>();
        for (const cid of cids) {
            if (alreadyPurgedCids.has(cid)) continue; // went with an ancestor
            // what they leave in kubo was queued for cleanup before the migration changed anything
            for (const row of this.purgeComment(cid)) alreadyPurgedCids.add(row.commentTableRow.cid);
        }
        // The comments that stay and have an edit purged get a new CommentUpdate
        const cidsOfEditedComments = (
            this._db.prepare(`SELECT DISTINCT commentCid FROM ${TABLES.COMMENT_EDITS} WHERE ${purged.where}`).all(...purged.params) as {
                commentCid: string;
            }[]
        ).map((row) => row.commentCid);
        const purgedEdits = this._db.prepare(`DELETE FROM ${TABLES.COMMENT_EDITS} WHERE ${purged.where}`).run(...purged.params).changes;
        // A moderation changes its comment's flags, and a ban is carried by every comment of the banned author
        const moderated = this._db
            .prepare(`SELECT DISTINCT commentCid, targetAuthorSignerAddress FROM ${TABLES.COMMENT_MODERATIONS} WHERE ${purged.where}`)
            .all(...purged.params) as { commentCid: string; targetAuthorSignerAddress: string | null }[];
        const purgedModerations = this._db
            .prepare(`DELETE FROM ${TABLES.COMMENT_MODERATIONS} WHERE ${purged.where}`)
            .run(...purged.params).changes;
        const cidsToUpdate = new Set([...cidsOfEditedComments, ...moderated.map((row) => row.commentCid)]);
        const authorsNoLongerModerated = [
            ...new Set(moderated.map((row) => row.targetAuthorSignerAddress).filter((a): a is string => !!a))
        ];
        const cidsOfAuthor = this._db.prepare(`SELECT cid FROM ${TABLES.COMMENTS} WHERE authorSignerAddress = ?`);
        for (const author of authorsNoLongerModerated)
            for (const { cid } of cidsOfAuthor.all(author) as { cid: string }[]) cidsToUpdate.add(cid);
        if (cidsToUpdate.size > 0) this.forceUpdateOnAllCommentsWithCid([...cidsToUpdate]);
        return { purgedComments: alreadyPurgedCids.size, purgedEdits, purgedModerations };
    }

    // A comment, comment edit or comment moderation signed for a `.eth` name that is not the community's own
    private _signedForAnEthName(): MigrationPurgeSelection {
        return { where: `lower(communityName) LIKE '%.eth' AND communityName != ?`, params: [this._community.address] };
    }

    // v50 (issue #636), the one place pkc-js names a TLD. `x.bso` used to be an alias of the ENS name `x.eth`, so a
    // community named `x.bso` holds comments its authors signed for `x.eth`, most of them from before the community
    // took the `.bso` spelling. The two are different names now, in different registries: such a comment does not
    // belong to this community, a client rejects every page that carries one, and nobody but its author could sign it
    // again. They are purged here, once, on the upgrade to v50, with the comment edits and comment moderations signed
    // that way. A community that is itself named with `.eth` keeps its own. A comment signed for any other name than
    // the community's (one it had before a rename) is not touched: the community identity rule hides it, and renaming
    // back shows it again.
    private _purgePublicationsSignedForAnEthName() {
        const { purgedComments, purgedEdits, purgedModerations } = this._purgePublicationsAMigrationSelects(this._signedForAnEthName());
        if (purgedComments > 0 || purgedEdits > 0 || purgedModerations > 0)
            this._log(
                `Community (${this._community.address}) purged ${purgedComments} comments that were signed for a .eth community name or were under one, ${purgedEdits} comment edits and ${purgedModerations} comment moderations signed for one. A .eth name is no longer an alias of a .bso name (issue #636)`
            );
    }

    // v52 (issue #669). Before the community rename a publication named its community with one signed
    // `subplebbitAddress`, and its author with a signed `author.address`. Nothing reads that format any more: a client
    // rejects every page that carries such a comment, and nobody but its author could sign it again. They are purged
    // here, once, on the upgrade to v52, with the comment edits and comment moderations in that format, and with the
    // comments whose crosspost embeds such a record.
    private _purgePublicationsInThePreRenameFormat() {
        const { purgedComments, purgedEdits, purgedModerations } = this._purgePublicationsAMigrationSelects(IN_THE_PRE_RENAME_FORMAT);
        if (purgedComments > 0 || purgedEdits > 0 || purgedModerations > 0)
            this._log(
                `Community (${this._community.address}) purged ${purgedComments} comments that were in the format from before the community rename or were under one, ${purgedEdits} comment edits and ${purgedModerations} comment moderations in that format (issue #669)`
            );
    }

    // v52 (issue #669): every moderation whose comment is no longer stored is deleted, the purge moderations among them,
    // except the ones that act on the author: a ban or an author flair applies to every comment of that author and
    // outlives the comment it was issued on. A cleanup of what had piled up and not a rule: a later purge leaves its
    // moderations as before. Runs after every step of the migration that deletes comments (the purge above and the
    // signature sweeps), so a moderation of a comment any of them took goes too.
    private _purgeModerationsOfCommentsNoLongerStored() {
        const purged = this._db
            .prepare(
                `DELETE FROM ${TABLES.COMMENT_MODERATIONS}
                 WHERE NOT EXISTS (SELECT 1 FROM ${TABLES.COMMENTS} c WHERE c.cid = ${TABLES.COMMENT_MODERATIONS}.commentCid)
                   AND json_extract(commentModeration, '$.author') IS NULL`
            )
            .run().changes;
        if (purged > 0)
            this._log(
                `Community (${this._community.address}) deleted ${purged} comment moderations of comments that are no longer stored, keeping the ones that ban or flair an author (issue #669)`
            );
    }

    private async _purgePublicationTablesWithDuplicateSignatures() {
        const log = this._log;
        // commentUpdates is not swept: the migration drops it and recreates it empty before the sweeps run
        const publicationTables = [TABLES.COMMENTS, TABLES.COMMENT_EDITS, TABLES.COMMENT_MODERATIONS] as const;

        for (const tableName of publicationTables) {
            const columnNames = this._getColumnNames(tableName);
            if (!columnNames.includes("signature")) {
                log.trace(
                    `_purgePublicationTablesWithDuplicateSignatures: Skipping duplicate signature purge for ${tableName} because column signature is missing.`
                );
                continue;
            }

            // One pass: number the rows of each signature.signature by rowid and return all but the first, so the lowest
            // rowid of each signature survives. A correlated EXISTS over the earlier rows grew with the square of the
            // table, since nothing indexes the signature, and froze the process for hours on a large community (issue #652)
            const selectCid = tableName === TABLES.COMMENTS ? ", cid" : "";
            const duplicateRows = this._db
                .prepare(
                    `
                        SELECT rowid${selectCid}
                        FROM (
                            SELECT rowid${selectCid}, ROW_NUMBER() OVER (
                                PARTITION BY json_extract(signature, '$.signature') ORDER BY rowid
                            ) AS signatureOccurrence
                            FROM ${tableName}
                            WHERE json_valid(signature) = 1
                              AND json_extract(signature, '$.signature') IS NOT NULL
                        )
                        WHERE signatureOccurrence > 1
                    `
                )
                .all() as { rowid: number; cid?: string }[];

            if (duplicateRows.length === 0) continue;

            if (tableName === TABLES.COMMENTS) {
                for (const { cid } of duplicateRows) {
                    const purgedRows = this.purgeComment(cid!);
                    for (const row of purgedRows) addAllCidsUnderPurgedCommentToBeRemoved(this._community, row);
                }
                log(
                    `_purgePublicationTablesWithDuplicateSignatures: Purged ${duplicateRows.length} duplicate comment row(s) based on signature.signature with higher rowid values.`
                );
                continue;
            }

            const deleteStmt = this._db.prepare(`DELETE FROM ${tableName} WHERE rowid = ?`);
            const deleteMany = this._db.transaction((rows: { rowid: number }[]) => {
                for (const row of rows) deleteStmt.run(row.rowid);
            });
            deleteMany(duplicateRows);

            log(
                `_purgePublicationTablesWithDuplicateSignatures: Purged ${duplicateRows.length} duplicate row(s) from ${tableName} based on signature.signature with higher rowid values.`
            );
        }
    }

    private async _purgeCommentEditsWithInvalidSchemaOrSignature() {
        const log = this._log;

        const commentEditsOrderedByASC = this._db
            .prepare(`SELECT rowid as rowid, * FROM ${TABLES.COMMENT_EDITS} ORDER BY rowid ASC`)
            .all() as (CommentEditsTableRow & { rowid: number })[];

        for (const rawCommentEditRecord of commentEditsOrderedByASC) {
            let commentEditRecord: CommentEditsTableRow;
            try {
                commentEditRecord = this._parseCommentEditsRow(rawCommentEditRecord);
            } catch (error) {
                if (error instanceof ZodError) {
                    log.error(
                        `_purgeCommentEditsWithInvalidSchemaOrSignature: Comment edit (${rawCommentEditRecord.commentCid}) row ${rawCommentEditRecord.rowid} in DB failed to parse and will be purged from comment edits table.`,
                        error
                    );
                    this._deleteCommentEditRow(rawCommentEditRecord.rowid);
                    continue;
                }
                throw error;
            }

            try {
                CommentEditPubsubMessagePublicationWithFlexibleAuthorSchema.strip().parse(commentEditRecord);
            } catch (e) {
                log.error(
                    `_purgeCommentEditsWithInvalidSchemaOrSignature: Comment edit (${commentEditRecord.commentCid}) row ${rawCommentEditRecord.rowid} in DB has an invalid schema and will be purged from comment edits table.`,
                    e
                );
                this._deleteCommentEditRow(rawCommentEditRecord.rowid);
                continue;
            }

            const commentEditWithExtraProps = this._spreadExtraProps({ ...commentEditRecord });
            const commentEditPubsub = pick(commentEditWithExtraProps, [
                ...(commentEditWithExtraProps.signature.signedPropertyNames as CommentEditSignature["signedPropertyNames"]),
                "signature"
            ]) as CommentEditPubsubMessagePublication;
            const validRes = await verifyCommentEdit({
                edit: commentEditPubsub,
                resolveAuthorNames: false,
                clientsManager: this._community._clientsManager
            });
            if (!validRes.valid && validRes.reason === messages.ERR_SIGNATURE_IS_INVALID) {
                log.error(
                    `_purgeCommentEditsWithInvalidSchemaOrSignature: Comment edit (${commentEditRecord.commentCid}) row ${rawCommentEditRecord.rowid} in DB has invalid signature due to ${validRes.reason}. Removing comment edit entry.`
                );
                this._deleteCommentEditRow(rawCommentEditRecord.rowid);
            }
        }
    }

    private async _purgeCommentsWithInvalidSchemaOrSignature() {
        const log = this._log;

        const commentsOrderedByASC = this._db.prepare(`SELECT * FROM ${TABLES.COMMENTS} ORDER BY rowid ASC`).all() as CommentsTableRow[];
        const alreadyPurgedCids = new Set<string>();
        // A purged comment, and every comment purged with it, leaves the pin on its CommentIpfs behind. Its rows are
        // gone, so the queue written here is the only record of it left: without it the pin stayed for good, as it
        // did for 4,546 comments one node purged in a migration (issue #671). The reply pages were queued before the
        // migration dropped commentUpdates. Unpinned, the blocks go at the node's next garbage collection.
        const purgeAndQueueForUnpin = (cid: string) => {
            const purged = this.purgeComment(cid);
            for (const p of purged) alreadyPurgedCids.add(p.commentTableRow.cid);
            this.queueCidsForUnpin(
                purged.flatMap((p) => [p.commentTableRow.cid, ...pageCidsOfStoredPages(p.commentUpdateTableRow?.replies)])
            );
        };

        for (const rawCommentRecord of commentsOrderedByASC) {
            if (alreadyPurgedCids.has(rawCommentRecord.cid)) continue;

            let commentRecord: CommentsTableRow;
            try {
                commentRecord = this._parseCommentsTableRow(rawCommentRecord);
            } catch (error) {
                if (error instanceof ZodError) {
                    purgeAndQueueForUnpin(rawCommentRecord.cid);
                    continue;
                }
                throw error;
            }

            try {
                CommentIpfsSchema.strip().parse(commentRecord);
            } catch (e) {
                log.error(
                    `_purgeCommentsWithInvalidSchema: Comment (${commentRecord.cid}) in DB has an invalid schema, will be purged.`,
                    e
                );
                purgeAndQueueForUnpin(commentRecord.cid);
                continue;
            }
            const validRes = await verifyCommentIpfs({
                comment: deriveCommentIpfsFromCommentTableRow(commentRecord),
                resolveAuthorNames: false,
                calculatedCommentCid: commentRecord.cid,
                clientsManager: this._community._clientsManager
            });
            if (!validRes.valid) {
                log.error(
                    `_purgeCommentsWithInvalidSchema: Comment ${commentRecord.cid} in DB has invalid signature due to ${validRes.reason}. Will be purged.`
                );
                purgeAndQueueForUnpin(commentRecord.cid);
            }
        }
    }

    deleteVote(authorSignerAddress: VotesTableRow["authorSignerAddress"], commentCid: VotesTableRow["commentCid"]): void {
        this._notePublicationWrite();
        this._db
            .prepare(`DELETE FROM ${TABLES.VOTES} WHERE commentCid = ? AND authorSignerAddress = ?`)
            .run(commentCid, authorSignerAddress);
    }

    private _deleteCommentEditRow(rowid: number): boolean {
        this._notePublicationWrite();
        const deleteResult = this._db.prepare(`DELETE FROM ${TABLES.COMMENT_EDITS} WHERE rowid = ?`).run(rowid);
        return deleteResult.changes > 0;
    }

    insertVotes(votes: VotesTableRowInsert[]): void {
        this._notePublicationWrite();
        if (votes.length === 0) return;
        const processedVotes = this._processRecordsForDbBeforeInsert(votes);

        // Get all column names from the votes table to create defaults
        const columnNames = this._getColumnNames(TABLES.VOTES);

        const stmt = this._db.prepare(`
            INSERT INTO ${TABLES.VOTES} 
            (commentCid, authorSignerAddress, timestamp, vote, protocolVersion, insertedAt, extraProps) 
            VALUES (@commentCid, @authorSignerAddress, @timestamp, @vote, @protocolVersion, @insertedAt, @extraProps)
        `);

        const insertMany = this._db.transaction((items: VotesTableRowInsert[]) => {
            for (const vote of items) {
                // Create default object with null values for all columns
                const defaults: Record<string, null> = {};
                columnNames.forEach((column) => {
                    if (!(column in vote)) {
                        defaults[column] = null;
                    }
                });

                // Merge defaults with actual vote data
                const completeVote = { ...defaults, ...vote };
                stmt.run(completeVote);
            }
        });

        insertMany(processedVotes);
    }

    insertComments(comments: CommentsTableRowInsert[]): void {
        this._notePublicationWrite();
        if (comments.length === 0) return;
        const processedComments = this._processRecordsForDbBeforeInsert(comments);

        // Get all column names from the comments table to create defaults
        const columnNames = this._getColumnNames(TABLES.COMMENTS) as (keyof CommentsTableRow)[];

        // TODO: refactor to derive column list from CommentsTableRowSchema instead of hardcoding.
        // Adding a new column to the comments table requires updating this list manually, which is error-prone.
        const stmt = this._db.prepare(`
            INSERT INTO ${TABLES.COMMENTS}
            (cid, authorSignerAddress, author, link, linkWidth, linkHeight, thumbnailUrl, thumbnailUrlWidth, thumbnailUrlHeight, parentCid, postCid, previousCid, communityPublicKey, communityName, content, timestamp, signature, originalCommentSignatureEncoded, title, depth, linkHtmlTagName, flairs, spoiler, pendingApproval, number, postNumber, nsfw, pseudonymityMode, quotedCids, crosspost, gallery, extraProps, challengeCommentUpdate, protocolVersion, insertedAt)
            VALUES (@cid, @authorSignerAddress, @author, @link, @linkWidth, @linkHeight, @thumbnailUrl, @thumbnailUrlWidth, @thumbnailUrlHeight, @parentCid, @postCid, @previousCid, @communityPublicKey, @communityName, @content, @timestamp, @signature, @originalCommentSignatureEncoded, @title, @depth, @linkHtmlTagName, @flairs, @spoiler, @pendingApproval, @number, @postNumber, @nsfw, @pseudonymityMode, @quotedCids, @crosspost, @gallery, @extraProps, @challengeCommentUpdate, @protocolVersion, @insertedAt)
        `);

        // Create default object with null values for all columns
        const defaults = mapToObj(columnNames, (column) => [column, null]);

        const insertMany = this._db.transaction((items: CommentsTableRowInsert[]) => {
            for (const comment of items) {
                // Merge defaults with actual comment data
                const completeComment = { ...defaults, ...comment };
                stmt.run(completeComment);
            }
        });

        insertMany(processedComments);
    }

    insertPseudonymityAliases(aliases: PseudonymityAliasRow[]): void {
        this._notePublicationWrite();
        if (aliases.length === 0) return;
        const processedAliases = this._processRecordsForDbBeforeInsert(aliases).map((alias) => ({
            ...alias,
            originalAuthorSignerAddress: deriveAliasOriginalAuthorSignerAddress(alias.originalAuthorPublicKey)
        }));
        const stmt = this._db.prepare(`
            INSERT OR REPLACE INTO ${TABLES.PSEUDONYMITY_ALIASES}
            (commentCid, aliasPrivateKey, originalAuthorPublicKey, originalAuthorSignerAddress, originalAuthorName, mode, insertedAt)
            VALUES (@commentCid, @aliasPrivateKey, @originalAuthorPublicKey, @originalAuthorSignerAddress, @originalAuthorName, @mode, @insertedAt)
        `);

        const insertMany = this._db.transaction((items: PseudonymityAliasRow[]) => {
            for (const alias of items) stmt.run(alias);
        });

        insertMany(processedAliases);
    }

    upsertCommentUpdates(updates: CommentUpdatesTableRowInsert[]): void {
        const processedUpdates = this._processRecordsForDbBeforeInsert(updates);

        // Get all column names from the comment_updates table to create defaults
        const columnNames = this._getColumnNames(TABLES.COMMENT_UPDATES) as (keyof CommentUpdatesRow)[];

        const stmt = this._prepareCached(`
            INSERT INTO ${TABLES.COMMENT_UPDATES} 
            (cid, edit, upvoteCount, downvoteCount, replyCount, childCount, number, postNumber, flairs, spoiler, nsfw, pinned, locked, archived, removed, approved, reason, authorBanExpiresAt, updatedAt, protocolVersion, signature, author, replies, lastChildCid, lastReplyTimestamp, postUpdatesBucket, publishedToPostUpdatesMFS, insertedAt, extraProps)
            VALUES (@cid, @edit, @upvoteCount, @downvoteCount, @replyCount, @childCount, @number, @postNumber, @flairs, @spoiler, @nsfw, @pinned, @locked, @archived, @removed, @approved, @reason, @authorBanExpiresAt, @updatedAt, @protocolVersion, @signature, @author, @replies, @lastChildCid, @lastReplyTimestamp, @postUpdatesBucket, @publishedToPostUpdatesMFS, @insertedAt, @extraProps)
            ON CONFLICT(cid) DO UPDATE SET
                edit = excluded.edit, upvoteCount = excluded.upvoteCount, downvoteCount = excluded.downvoteCount, replyCount = excluded.replyCount, childCount = excluded.childCount,
                number = COALESCE(excluded.number, ${TABLES.COMMENT_UPDATES}.number),
                postNumber = COALESCE(excluded.postNumber, ${TABLES.COMMENT_UPDATES}.postNumber),
                flairs = excluded.flairs, spoiler = excluded.spoiler, nsfw = excluded.nsfw, pinned = excluded.pinned, locked = excluded.locked, archived = excluded.archived,
                removed = excluded.removed, approved = excluded.approved, reason = excluded.reason, authorBanExpiresAt = excluded.authorBanExpiresAt, updatedAt = excluded.updatedAt, protocolVersion = excluded.protocolVersion,
                signature = excluded.signature, author = excluded.author, replies = excluded.replies, lastChildCid = excluded.lastChildCid,
                lastReplyTimestamp = excluded.lastReplyTimestamp, postUpdatesBucket = excluded.postUpdatesBucket,
                publishedToPostUpdatesMFS = excluded.publishedToPostUpdatesMFS,
                insertedAt = excluded.insertedAt,
                extraProps = excluded.extraProps
        `);

        const defaults = mapToObj(columnNames, (column) => [column, null]);

        // The reply pages a row named before and names now. In the transaction that replaces the row, so a cycle that
        // fails before this point neither queues pages its rows still name nor loses the ones it pinned (issue #671)
        const storedReplies = this._prepareCached(`SELECT replies FROM ${TABLES.COMMENT_UPDATES} WHERE cid = ?`);
        const replyPagesNamedNow = new Set<string>();
        for (const update of updates) for (const cid of pageCidsOfStoredPages(update.replies)) replyPagesNamedNow.add(cid);

        const upsertMany = this._db.transaction((items: CommentUpdatesTableRowInsert[]) => {
            const replyPagesNamedBefore = new Set<string>();
            for (const update of updates) {
                const stored = storedReplies.get(update.cid) as { replies: string | null } | undefined;
                if (stored?.replies) for (const cid of pageCidsOfStoredPages(stored.replies)) replyPagesNamedBefore.add(cid);
            }
            this.queueCidsSupersededBeforePublish([...replyPagesNamedBefore].filter((cid) => !replyPagesNamedNow.has(cid)));
            this.forgetPinsNowReferenced(replyPagesNamedNow);
            for (const update of items) {
                // Create default object with null values for all columns

                // Merge defaults with actual update data
                const completeUpdate = { ...defaults, ...update };
                stmt.run(completeUpdate);
            }
        });

        upsertMany(processedUpdates);
    }

    insertCommentModerations(moderations: CommentModerationsTableRowInsert[]): void {
        this._notePublicationWrite();
        if (moderations.length === 0) return;
        const processedModerations = this._processRecordsForDbBeforeInsert(moderations);

        // Get all column names from the comment_moderations table to create defaults
        const columnNames = this._getColumnNames(TABLES.COMMENT_MODERATIONS) as (keyof CommentModerationTableRow)[];

        const stmt = this._db.prepare(`
            INSERT INTO ${TABLES.COMMENT_MODERATIONS}
            (commentCid, author, signature, modSignerAddress, protocolVersion, communityPublicKey, communityName, timestamp, commentModeration, insertedAt, extraProps, targetAuthorSignerAddress, targetAuthorDomain)
            VALUES (@commentCid, @author, @signature, @modSignerAddress, @protocolVersion, @communityPublicKey, @communityName, @timestamp, @commentModeration, @insertedAt, @extraProps, @targetAuthorSignerAddress, @targetAuthorDomain)
        `);

        const defaults = mapToObj(columnNames, (column) => [column, null]);
        const insertMany = this._db.transaction((items: CommentModerationsTableRowInsert[]) => {
            for (const mod of items) {
                // Create default object with null values for all columns

                // Merge defaults with actual moderation data
                const completeMod = { ...defaults, ...mod };
                stmt.run(completeMod);
            }
        });

        insertMany(processedModerations);
    }

    insertCommentEdits(edits: CommentEditsTableRowInsert[]): void {
        this._notePublicationWrite();
        if (edits.length === 0) return;
        const processedEdits = this._processRecordsForDbBeforeInsert(edits);

        // Get all column names from the comment_edits table to create defaults
        const columnNames = this._getColumnNames(TABLES.COMMENT_EDITS) as (keyof CommentEditsTableRow)[];

        const stmt = this._db.prepare(`
            INSERT INTO ${TABLES.COMMENT_EDITS}
            (commentCid, authorSignerAddress, author, signature, protocolVersion, communityPublicKey, communityName, timestamp, content, reason, deleted, flairs, spoiler, nsfw, isAuthorEdit, insertedAt, extraProps)
            VALUES (@commentCid, @authorSignerAddress, @author, @signature, @protocolVersion, @communityPublicKey, @communityName, @timestamp, @content, @reason, @deleted, @flairs, @spoiler, @nsfw, @isAuthorEdit, @insertedAt, @extraProps)
        `);

        const defaults = mapToObj(columnNames, (column) => [column, null]);
        const insertMany = this._db.transaction((items: CommentEditsTableRowInsert[]) => {
            for (const edit of items) {
                // Create default object with null values for all columns

                // Merge defaults with actual edit data
                const completeEdit = { ...defaults, ...edit };
                stmt.run(completeEdit);
            }
        });

        insertMany(processedEdits);
    }

    queryVote(commentCid: string, authorSignerAddress: string): VotesTableRow | undefined {
        const row = this._db
            .prepare(`SELECT * FROM ${TABLES.VOTES} WHERE commentCid = ? AND authorSignerAddress = ?`)
            .get(commentCid, authorSignerAddress) as VotesTableRow | undefined;
        if (!row) return undefined;
        return this._parseVoteRow(row);
    }

    private _approvedClause(alias: string): string {
        return `(${alias}.approved IS NULL OR ${alias}.approved = 1 OR ${alias}.approved IS TRUE)`;
    }

    private _removedClause(alias: string): string {
        return `(${alias}.removed IS NOT 1 AND ${alias}.removed IS NOT TRUE)`;
    }

    private _deletedFromUpdatesClause(alias: string): string {
        return `(json_extract(${alias}.edit, '$.deleted') IS NULL OR json_extract(${alias}.edit, '$.deleted') != 1)`;
    }

    private _deletedFromLookupClause(alias: string): string {
        return `(${alias}.deleted_flag IS NULL OR ${alias}.deleted_flag != 1)`;
    }

    private _pendingApprovalClause(alias: string): string {
        return `(${alias}.pendingApproval IS NULL OR ${alias}.pendingApproval != 1)`;
    }

    // The community identity rule (issue #401), the SQL twin of createCommunityIdentityRowFilter: the rows that belong in
    // this community's pages, counts and stats, by the community fields the comment's author signed. It is the rule client
    // page verification applies, so the community never hides a row a client would accept. A community with a name admits
    // rows whose communityName is NULL or is exactly that name (issue #636). A community without a name admits rows whose
    // communityPublicKey is its key, which is its address; every row has one (issue #669). Always on, for every query.
    private _communityIdentityClause(alias: string): { clause: string; params: string[] } {
        const address = this._community.address;
        if (isStringDomain(address)) return { clause: `(${alias}.communityName IS NULL OR ${alias}.communityName = ?)`, params: [address] };
        return { clause: `${alias}.communityPublicKey = ?`, params: [address] };
    }

    private _communityIdentityClauseNamed(alias: string, paramPrefix: string): { clause: string; params: Record<string, string> } {
        const address = this._community.address;
        if (isStringDomain(address)) {
            const paramName = `${paramPrefix}CommunityName`;
            return {
                clause: `(${alias}.communityName IS NULL OR ${alias}.communityName = :${paramName})`,
                params: { [paramName]: address }
            };
        }
        const paramName = `${paramPrefix}CommunityKey`;
        return {
            clause: `${alias}.communityPublicKey = :${paramName}`,
            params: { [paramName]: address }
        };
    }

    private _buildPageQueryParts(options: Omit<PageOptions, "pageSize" | "preloadedPage" | "baseTimestamp" | "firstPageSizeBytes">): {
        whereClauses: string[];
        params: any[];
    } {
        const commentsTable = TABLES.COMMENTS;
        const commentUpdatesTable = TABLES.COMMENT_UPDATES;

        const whereClauses: string[] = [`${commentsTable}.parentCid = ?`];
        const params: any[] = [options.parentCid];

        const { clause: identityClause, params: identityParams } = this._communityIdentityClause(commentsTable);
        whereClauses.push(identityClause);
        params.push(...identityParams);
        if (options.excludeCommentPendingApproval) whereClauses.push(this._pendingApprovalClause(commentsTable));
        if (options.excludeRemovedComments) whereClauses.push(this._removedClause(commentUpdatesTable));
        if (options.excludeDeletedComments) whereClauses.push(this._deletedFromUpdatesClause(commentUpdatesTable));
        if (options.excludeCommentWithApprovedFalse) whereClauses.push(this._approvedClause(commentUpdatesTable));

        return { whereClauses, params };
    }

    // The column set of a page entry: every CommentIpfs column plus extraProps, and every CommentUpdate column
    // unless the caller excludes some (a flat page drops `replies`). Compiled mappers are cached per column set.
    private _pageEntryMapper(commentUpdateFieldsToExclude?: (keyof CommentUpdateType)[], existingOnly = false): PositionalCommentRowMapper {
        const commentUpdateCols = [
            ...keys(
                commentUpdateFieldsToExclude ? omit(CommentUpdateSchema.shape, commentUpdateFieldsToExclude) : CommentUpdateSchema.shape
            ),
            "extraProps" // the signed record's unknown keys, spread back by the mapper (comment-update-row.ts)
        ];
        const commentIpfsCols = [...keys(CommentIpfsSchema.shape), "extraProps"];
        return this._positionalMapperFor({
            commentIpfsCols: existingOnly ? this._existingColumns(TABLES.COMMENTS, commentIpfsCols) : commentIpfsCols,
            commentUpdateCols: existingOnly ? this._existingColumns(TABLES.COMMENT_UPDATES, commentUpdateCols) : commentUpdateCols
        });
    }

    private _positionalMapperFor(cols: { commentIpfsCols: string[]; commentUpdateCols: string[] }): PositionalCommentRowMapper {
        const key = `${cols.commentIpfsCols.join(",")}|${cols.commentUpdateCols.join(",")}`;
        let mapper = this._positionalMappers.get(key);
        if (!mapper) {
            mapper = createPositionalCommentRowMapper(cols);
            this._positionalMappers.set(key, mapper);
        }
        return mapper;
    }

    queryPageComments(options: Omit<PageOptions, "firstPageSizeBytes">): PageIpfs["comments"] {
        const mapper = this._pageEntryMapper(options.commentUpdateFieldsToExclude);
        const { whereClauses, params } = this._buildPageQueryParts(options);
        const queryStr = `
            SELECT ${mapper.selectList(
                (col) => `${TABLES.COMMENTS}.${col}`,
                (col) => `${TABLES.COMMENT_UPDATES}.${col}`
            )}
            FROM ${TABLES.COMMENTS} INNER JOIN ${TABLES.COMMENT_UPDATES} ON ${TABLES.COMMENTS}.cid = ${TABLES.COMMENT_UPDATES}.cid
            WHERE ${whereClauses.join(" AND ")}
        `;
        const rows = this._prepareCached(queryStr)
            .raw(true)
            .all(...params) as unknown[][];
        return rows.map(mapper.map);
    }

    // Rebuilds the wire form of CommentUpdates from their DB-format `replies` (CID refs) out of the given page entries.
    // There is one rebuild, used at every level, because a page embeds what its comment signed: any difference from the
    // signed form invalidates that comment's signature and stops the update cycle at the comment embedding it (issue #477).
    // The signed form (wirePagesFromGeneration + _generationResToPages), per sort:
    // - embedded (commentCids): pages[sort], in commentCids order, with nextCid when it overflowed, and never in pageCids
    // - not embedded: pageCids[sort]
    // - an entry of a flat page carries no `replies`, whatever its own CommentUpdate has (queryFlattenedPageReplies)
    // Keys stay sorted (see createPositionalCommentRowMapper): `replies` is re-inserted in order, and `pageCids` sorts
    // before `pages`. A child listed under two preloaded sorts of the same parent comes back twice and is kept once.
    private _assembleReplyTrees(entries: PageIpfs["comments"]) {
        type Entry = PageIpfs["comments"][number];
        const parsedByCid = new Map<string, Entry>();
        for (const entry of entries) {
            const cid = entry.commentUpdate.cid;
            if (!parsedByCid.has(cid)) parsedByCid.set(cid, entry);
        }

        const wireRepliesOf = (dbReplies: Record<string, DbRepliesSortEntry>): CommentUpdateType["replies"] | undefined => {
            const pages: Record<string, PageIpfs> = {};
            const pageCids: Record<string, string> = {};
            for (const sortName of Object.keys(dbReplies).sort()) {
                const sortEntry = dbReplies[sortName];
                if (!sortEntry?.commentCids) {
                    if (sortEntry?.allPageCids?.[0]) pageCids[sortName] = sortEntry.allPageCids[0];
                    continue;
                }
                const comments: Entry[] = [];
                for (const childCid of sortEntry.commentCids) {
                    const child = parsedByCid.get(childCid);
                    if (child)
                        comments.push({
                            comment: child.comment,
                            commentUpdate: sortEntry.flat ? withoutReplies(child.commentUpdate) : withWireReplies(child.commentUpdate)
                        });
                }
                // the legacy nextCid field for old DB rows
                const nextCid = sortEntry.allPageCids?.[0] ?? (sortEntry as { nextCid?: string }).nextCid;
                pages[sortName] = { comments, ...(nextCid ? { nextCid } : {}) };
            }
            const hasPageCids = Object.keys(pageCids).length > 0;
            if (!hasPageCids && Object.keys(pages).length === 0) return undefined;
            return { ...(hasPageCids ? { pageCids } : {}), pages };
        };

        const withoutReplies = (commentUpdate: CommentUpdateType): CommentUpdateType => {
            const { replies: _dbReplies, ...rest } = commentUpdate;
            return rest as CommentUpdateType;
        };

        const withWireReplies = (commentUpdate: CommentUpdateType): CommentUpdateType => {
            const dbReplies = commentUpdate.replies as Record<string, DbRepliesSortEntry> | undefined;
            const replies = dbReplies && wireRepliesOf(dbReplies);
            const rest = withoutReplies(commentUpdate);
            return replies ? (withSortedKeys({ ...rest, replies }) as CommentUpdateType) : rest;
        };

        return { withWireReplies };
    }

    // The page entries under one comment: its direct children that pass the page's exclusions, each carrying the
    // reply pages its own CommentUpdate was signed with (resolveRepliesCidRefsForEntries). The exclusions apply to
    // the children only: what a child embeds was fixed when the child was signed, and a change below it re-flags the
    // child before its parent (stale_replies), so re-filtering the nested tree here could only disagree with the
    // child's signature. The recursive CTE this replaced cost a scan of the board per call (issue #351).
    queryPageCommentsWithResolvedReplies(options: Omit<PageOptions, "firstPageSizeBytes">): PageIpfs["comments"] {
        return this.resolveRepliesCidRefsForEntries(this.queryPageComments(options));
    }

    // Whether a loaded entry's CommentUpdate has replies to embed: its DB-format `replies` names a preloaded page or
    // a page CID (deriveDbReplies never stores an empty object)
    private _entryHasDbReplies(entry: PageIpfs["comments"][number]): boolean {
        const replies = entry.commentUpdate.replies as Record<string, DbRepliesSortEntry> | undefined;
        if (!replies) return false;
        return Object.values(replies).some((sortEntry) => sortEntry?.commentCids || sortEntry?.allPageCids);
    }

    // Run one statement per batch of cids, under the SQLite variable cap, collecting every row
    private _forEachCidBatch<Row>(
        cids: string[],
        queryFor: (placeholders: string) => string,
        onRow: (row: Row) => void,
        raw = false
    ): void {
        for (const { placeholders, params } of this._cidChunks(cids)) {
            const statement = this._prepareCached(queryFor(placeholders));
            if (raw) statement.raw(true);
            for (const row of statement.all(...params) as Row[]) onRow(row);
        }
    }

    // Every reply under the given posts (depth > 0, by postCid, indexed), as page entries with their DB-format reply
    // refs, in one flat read per batch of posts: what the page generator streams through, one batch of posts at a
    // time, to build those posts' nested reply pages (issue #351). Reads a post's whole subtree, listed or not; the
    // assembly keeps what the CID refs list.
    queryRepliesUnderPosts(postCids: string[]): PageIpfs["comments"] {
        const mapper = this._pageEntryMapper(undefined, true);
        const entries: PageIpfs["comments"] = [];
        this._forEachCidBatch<unknown[]>(
            postCids,
            (placeholders) => `
            SELECT ${mapper.selectList(
                (col) => `c.${col}`,
                (col) => `cu.${col}`
            )}
            FROM ${TABLES.COMMENTS} c
            INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
            WHERE c.depth > 0 AND c.postCid IN (${placeholders})
        `,
            (row) => entries.push(mapper.map(row)),
            true
        );
        return entries;
    }

    // Resolve each entry's CID-ref replies into the wire form its CommentUpdate was signed with: one page per preloaded
    // sort in that sort's commentCids order, nested recursively, `pageCids` from allPageCids. Entries without replies
    // come back untouched. Posts are resolved from one flat read of their subtrees (queryRepliesUnderPosts); a set
    // that includes replies walks the listed CID refs level by level. The page generator calls this per bounded
    // batch of posts (issue #351), never for a whole board at once.
    resolveRepliesCidRefsForEntries(entries: PageIpfs["comments"]): PageIpfs["comments"] {
        const withReplies = entries.filter((entry) => this._entryHasDbReplies(entry));
        if (withReplies.length === 0) return entries;
        const trees = withReplies.every((entry) => entry.comment.depth === 0)
            ? this._assembleReplyTrees(this.queryRepliesUnderPosts(withReplies.map((entry) => entry.commentUpdate.cid)))
            : this._assembleReplyTreesFromCidRefs(withReplies);
        return this._rebuildEntriesFromTrees(entries, trees);
    }

    // The listed-subtree resolution for entries that are not all posts (a reply's page, at any depth): walk the CID
    // refs level by level, each level one primary-key read of the cids the level above lists, batched under the
    // SQLite variable cap. Reads exactly the tree the entries embed, so a reply's cost is its own subtree (issue #351).
    private _assembleReplyTreesFromCidRefs(entries: PageIpfs["comments"]): ReturnType<DbHandler["_assembleReplyTrees"]> {
        const mapper = this._pageEntryMapper(undefined, true);
        const listedChildren = (ofEntries: PageIpfs["comments"]): string[] => {
            const cids: string[] = [];
            for (const entry of ofEntries) {
                const replies = entry.commentUpdate.replies as Record<string, DbRepliesSortEntry> | undefined;
                if (!replies) continue;
                for (const sortEntry of Object.values(replies)) if (sortEntry?.commentCids) cids.push(...sortEntry.commentCids);
            }
            return cids;
        };
        const items: PageIpfs["comments"] = [];
        const seen = new Set<string>();
        let frontier = listedChildren(entries);
        while (frontier.length > 0) {
            const level: PageIpfs["comments"] = [];
            this._forEachCidBatch<unknown[]>(
                frontier.filter((cid) => !seen.has(cid)),
                (placeholders) => `
                SELECT ${mapper.selectList(
                    (col) => `c.${col}`,
                    (col) => `cu.${col}`
                )}
                FROM ${TABLES.COMMENTS} c
                INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
                WHERE c.cid IN (${placeholders})
            `,
                (row) => level.push(mapper.map(row)),
                true
            );
            for (const entry of level) {
                seen.add(entry.commentUpdate.cid);
                items.push(entry);
            }
            frontier = listedChildren(level);
        }
        return this._assembleReplyTrees(items);
    }

    // Each entry's pages rebuilt from the assembled trees in its own commentCids order
    private _rebuildEntriesFromTrees(
        entries: PageIpfs["comments"],
        { withWireReplies }: ReturnType<DbHandler["_assembleReplyTrees"]>
    ): PageIpfs["comments"] {
        return entries.map((entry) =>
            this._entryHasDbReplies(entry) ? { ...entry, commentUpdate: withWireReplies(entry.commentUpdate) } : entry
        );
    }

    queryCommentAndCommentUpdateByCids(
        cids: string[],
        opts: { commentUpdateCols: string[]; commentIpfsCols: string[] }
    ): PageIpfs["comments"] {
        if (cids.length === 0) return [];
        const mapper = this._positionalMapperFor({
            commentIpfsCols: this._existingColumns(TABLES.COMMENTS, opts.commentIpfsCols),
            commentUpdateCols: this._existingColumns(TABLES.COMMENT_UPDATES, opts.commentUpdateCols)
        });
        const entries: PageIpfs["comments"] = [];
        this._forEachCidBatch<unknown[]>(
            cids,
            (placeholders) => `
            SELECT ${mapper.selectList(
                (col) => `c.${col}`,
                (col) => `cu.${col}`
            )}
            FROM ${TABLES.COMMENTS} c
            INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
            WHERE c.cid IN (${placeholders})
        `,
            (row) => entries.push(mapper.map(row)),
            true
        );
        return entries;
    }

    queryFlattenedPageReplies(options: Omit<PageOptions, "firstPageSizeBytes"> & { parentCid: string }): PageIpfs["comments"] {
        const mapper = this._pageEntryMapper(options.commentUpdateFieldsToExclude);
        const commentUpdateCols = mapper.commentUpdateCols;

        let baseWhereClausesStr = "";
        let recursiveWhereClausesStr = "";
        const params: any[] = [options.parentCid];
        const baseFilterClauses: string[] = [];
        const recursiveFilterClauses: string[] = [];

        const commentsAlias = "comments";
        const commentUpdatesAlias = "c_updates";
        const deletedLookupAlias = "d";

        const { clause: baseIdentityClause, params: baseIdentityParams } = this._communityIdentityClause(commentsAlias);
        baseFilterClauses.push(baseIdentityClause);
        params.push(...baseIdentityParams);
        const { clause: recursiveIdentityClause, params: recursiveIdentityParams } = this._communityIdentityClause(commentsAlias);
        recursiveFilterClauses.push(recursiveIdentityClause);
        params.push(...recursiveIdentityParams);
        if (options.excludeCommentPendingApproval) {
            const clause = this._pendingApprovalClause(commentsAlias);
            baseFilterClauses.push(clause);
            recursiveFilterClauses.push(clause);
        }
        if (options.excludeRemovedComments) {
            const clause = this._removedClause(commentUpdatesAlias);
            baseFilterClauses.push(clause);
            recursiveFilterClauses.push(clause);
        }
        if (options.excludeDeletedComments) {
            const clause = this._deletedFromLookupClause(deletedLookupAlias);
            baseFilterClauses.push(clause);
            recursiveFilterClauses.push(clause);
        }
        if (options.excludeCommentWithApprovedFalse) {
            const clause = this._approvedClause(commentUpdatesAlias);
            baseFilterClauses.push(clause);
            recursiveFilterClauses.push(clause);
        }
        baseWhereClausesStr = baseFilterClauses.length > 0 ? `AND ${baseFilterClauses.join(" AND ")}` : "";
        recursiveWhereClausesStr = recursiveFilterClauses.length > 0 ? `AND ${recursiveFilterClauses.join(" AND ")}` : "";

        const query = `
            WITH RECURSIVE comment_tree AS (
                SELECT comments.*, ${commentUpdateCols.map((c) => `c_updates.${c} AS c_updates_${c}`).join(", ")}, 0 AS tree_level 
                FROM ${TABLES.COMMENTS} comments
                INNER JOIN ${TABLES.COMMENT_UPDATES} c_updates ON comments.cid = c_updates.cid
                LEFT JOIN (SELECT cid, json_extract(edit, '$.deleted') AS deleted_flag FROM ${TABLES.COMMENT_UPDATES}) AS d ON comments.cid = d.cid
                WHERE comments.parentCid = ? ${baseWhereClausesStr}
                UNION ALL
                SELECT comments.*, ${commentUpdateCols.map((c) => `c_updates.${c} AS c_updates_${c}`).join(", ")}, tree.tree_level + 1
                FROM ${TABLES.COMMENTS} comments
                INNER JOIN ${TABLES.COMMENT_UPDATES} c_updates ON comments.cid = c_updates.cid
                LEFT JOIN (SELECT cid, json_extract(edit, '$.deleted') AS deleted_flag FROM ${TABLES.COMMENT_UPDATES}) AS d ON comments.cid = d.cid
                INNER JOIN comment_tree tree ON comments.parentCid = tree.cid
                WHERE 1=1 ${recursiveWhereClausesStr}
            )
            SELECT ${mapper.selectList(
                (col) => `comments_alias.${col}`,
                (col) => `comments_alias.c_updates_${col}`
            )}
            FROM comment_tree comments_alias
        `;
        const rows = this._prepareCached(query)
            .raw(true)
            .all(...params) as unknown[][];
        return rows.map(mapper.map);
    }

    queryStoredCommentUpdate(comment: Pick<CommentsTableRow, "cid">): CommentUpdatesRow | undefined {
        const row = this._prepareCached(`SELECT * FROM ${TABLES.COMMENT_UPDATES} WHERE cid = ?`).get(comment.cid) as
            | CommentUpdatesRow
            | undefined;
        if (!row) return undefined;
        return this._parseCommentUpdatesRow(row);
    }

    queryCommentUpdateTimestampBucketReplies(opts: {
        cid: string;
    }): Pick<CommentUpdatesRow, "updatedAt" | "postUpdatesBucket" | "replies"> | undefined {
        const row = this._prepareCached(`SELECT updatedAt, postUpdatesBucket, replies FROM ${TABLES.COMMENT_UPDATES} WHERE cid = ?`).get(
            opts.cid
        ) as { updatedAt: number; postUpdatesBucket: number | null; replies: string | null } | undefined;
        if (!row) return undefined;
        return {
            updatedAt: row.updatedAt,
            postUpdatesBucket: row.postUpdatesBucket ?? undefined,
            replies: typeof row.replies === "string" ? JSON.parse(row.replies) : undefined
        } as Pick<CommentUpdatesRow, "updatedAt" | "postUpdatesBucket" | "replies">;
    }

    queryCommentUpdateBucketAndReplies(opts: { cid: string }): Pick<CommentUpdatesRow, "postUpdatesBucket" | "replies"> | undefined {
        const row = this._prepareCached(`SELECT postUpdatesBucket, replies FROM ${TABLES.COMMENT_UPDATES} WHERE cid = ?`).get(opts.cid) as
            | { postUpdatesBucket: number | null; replies: string | null }
            | undefined;
        if (!row) return undefined;
        return {
            postUpdatesBucket: row.postUpdatesBucket ?? undefined,
            replies: typeof row.replies === "string" ? JSON.parse(row.replies) : undefined
        } as Pick<CommentUpdatesRow, "postUpdatesBucket" | "replies">;
    }

    hasCommentWithSignatureEncoded(signatureEncoded: string): boolean {
        const row = this._db
            .prepare(
                `SELECT 1 FROM ${TABLES.COMMENTS}
                 WHERE ${COMMENT_SIGNATURE_SQL} = ?
                    OR originalCommentSignatureEncoded = ?
                 LIMIT 1`
            )
            .get(signatureEncoded, signatureEncoded);
        return row !== undefined;
    }

    queryCommentBySignatureEncoded(signatureEncoded: string): CommentsTableRow | undefined {
        // Keep the first stored match even if an older row matches the second branch of the OR.
        const row = this._prepareCached(
            `SELECT * FROM ${TABLES.COMMENTS}
                 WHERE ${COMMENT_SIGNATURE_SQL} = ?
                    OR originalCommentSignatureEncoded = ?
                 ORDER BY rowid
                 LIMIT 1`
        ).get(signatureEncoded, signatureEncoded) as CommentsTableRow | undefined;
        if (!row) return undefined;
        return this._parseCommentsTableRow(row);
    }

    hasCommentModerationWithSignatureEncoded(signatureEncoded: string): boolean {
        const row = this._db
            .prepare(`SELECT 1 FROM ${TABLES.COMMENT_MODERATIONS} WHERE json_extract(signature, '$.signature') = ? LIMIT 1`)
            .get(signatureEncoded);
        return row !== undefined;
    }

    hasCommentEditWithSignatureEncoded(signatureEncoded: string): boolean {
        const row = this._db
            .prepare(`SELECT 1 FROM ${TABLES.COMMENT_EDITS} WHERE json_extract(signature, '$.signature') = ? LIMIT 1`)
            .get(signatureEncoded);
        return row !== undefined;
    }

    queryParentsCids(rootComment: Pick<CommentsTableRow, "parentCid">): Pick<CommentsTableRow, "cid">[] {
        if (!rootComment.parentCid) throw Error("Root comment has no parent cid");
        const query = `
            WITH RECURSIVE parent_chain AS (
                SELECT cid, parentCid, 0 AS level FROM ${TABLES.COMMENTS} WHERE cid = ?
                UNION ALL
                SELECT c.cid, c.parentCid, pc.level + 1 FROM ${TABLES.COMMENTS} c JOIN parent_chain pc ON c.cid = pc.parentCid
            ) SELECT cid FROM parent_chain ORDER BY level
        `;
        return this._db.prepare(query).all(rootComment.parentCid) as Pick<CommentsTableRow, "cid">[];
    }

    queryCommentsPendingApproval(): CommentsTableRow[] {
        const results = this._prepareCached(
            `SELECT * FROM ${TABLES.COMMENTS} WHERE pendingApproval = 1 ORDER BY rowid DESC`
        ).all() as CommentsTableRow[];
        return results.map((r) => this._parseCommentsTableRow(r));
    }

    // Windowed reply sorts (settings.pages.replies[].options.maxAge) need a time-based trigger that nothing else
    // provides: a page's membership changes when a reply crosses the window boundary even though no row changed.
    // One arm per distinct window flags a parent only when a reply was inside the window at the parent's last
    // generation (cu.updatedAt) and is outside it now, so a quiet thread costs a range scan and nothing else.
    // Flat sorts filter the whole flattened subtree and are generated for posts only, so their arm walks
    // descendants up to the depth-0 ancestor. Pinned replies bypass the filter when pinnedFirst is true. Omitted
    // entirely (empty strings) when no reply sort is windowed, so the default config pays nothing.
    private _buildWindowedReplySortArms(now: number): { ctes: string; selects: string[]; params: Record<string, number> } {
        const windowedSorts = (this._community._pageSorts?.replies ?? []).filter((sort) => typeof sort.maxAgeSeconds === "number");
        if (windowedSorts.length === 0) return { ctes: "", selects: [], params: {} };
        const ctes: string[] = [];
        const selects: string[] = [];
        const params: Record<string, number> = { windowNow: now };
        const seen = new Set<string>();
        for (const sort of windowedSorts) {
            const key = `${sort.maxAgeSeconds}:${sort.flat}:${sort.pinnedFirst}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const i = ctes.length;
            params[`windowMaxAge${i}`] = sort.maxAgeSeconds!;
            const pinnedClause = sort.pinnedFirst ? `AND (rcu.pinned IS NULL OR rcu.pinned != 1)` : "";
            const crossingClause = `r_ts >= cu_anc.updatedAt - :windowMaxAge${i} AND r_ts < :windowNow - :windowMaxAge${i}`;
            if (sort.flat)
                ctes.push(`
            windowed_flat_${i}_ancestors AS (
                SELECT r.cid AS reply_cid, r.timestamp AS r_ts, r.parentCid AS anc_cid FROM ${TABLES.COMMENTS} r WHERE r.parentCid IS NOT NULL
                UNION ALL
                SELECT wa.reply_cid, wa.r_ts, p.parentCid FROM windowed_flat_${i}_ancestors wa
                JOIN ${TABLES.COMMENTS} p ON p.cid = wa.anc_cid WHERE p.parentCid IS NOT NULL
            ),
            windowed_${i} AS (
                SELECT DISTINCT wa.anc_cid AS cid
                FROM windowed_flat_${i}_ancestors wa
                JOIN ${TABLES.COMMENTS} anc ON anc.cid = wa.anc_cid AND anc.depth = 0
                JOIN ${TABLES.COMMENT_UPDATES} cu_anc ON cu_anc.cid = wa.anc_cid
                LEFT JOIN ${TABLES.COMMENT_UPDATES} rcu ON rcu.cid = wa.reply_cid
                WHERE ${crossingClause} ${pinnedClause}
            )`);
            else
                ctes.push(`
            windowed_${i} AS (
                SELECT DISTINCT r.parentCid AS cid
                FROM (SELECT cid, parentCid, timestamp AS r_ts FROM ${TABLES.COMMENTS} WHERE parentCid IS NOT NULL) r
                JOIN ${TABLES.COMMENT_UPDATES} cu_anc ON cu_anc.cid = r.parentCid
                LEFT JOIN ${TABLES.COMMENT_UPDATES} rcu ON rcu.cid = r.cid
                WHERE ${crossingClause} ${pinnedClause}
            )`);
            selects.push(`SELECT c.rowid FROM ${TABLES.COMMENTS} c JOIN windowed_${i} w${i} ON c.cid = w${i}.cid`);
        }
        return { ctes: ctes.join(","), selects, params };
    }

    // The rowids of every comment the update cycle has to recalculate, collected into a temp table (issue #355).
    //
    // The flag set used to be one query: recursive CTEs stacked over `SELECT c.*`, whose every UNION and
    // DISTINCT deduplicated ~900-byte rows on a temp B-tree and whose every level re-copied the board. On a
    // 3.1M-comment board that was 2.7 GB of heap and 5.7 minutes before the first CommentUpdate. Here the set
    // is an integer-keyed temp table, each arm of the old query is one INSERT OR IGNORE into it, and the two
    // cascades (an author's other comments, and the parent chain) read the table they extend. Integer keys are
    // what make it cheap: the same sequence keyed by cid strings took three times as long. Measured on that
    // board: 14.5 s for the whole sequence in the SQLite shell.
    //
    // The arms, in order, and what each stands for:
    //   1. no CommentUpdate row yet, or one not yet published to the postUpdates directory;
    //   2. a vote, edit, moderation or child comment inserted since the row was calculated (issue #209: the
    //      row's insertedAt is the batch's start timestamp, so nothing inserted during a batch is missed);
    //   3. childCount no longer matches the counted children (a child removed, deleted or purged);
    //   4. lastChildCid no longer matches the newest counted child;
    //   5. a child listed in the stored replies pages has a newer CommentUpdate than the parent's;
    //   6. windowed reply sorts, one arm per distinct window (see _buildWindowedReplySortArms);
    //   7. every other comment by an author of a flagged comment (author.community aggregates);
    //   8. every ancestor of a flagged comment (its counts, last reply and reply pages read the child's row).
    // Pending-approval comments are never flagged and stop the parent-chain walk.
    // Make sure the tests in commentsToUpdate.db.community.test.ts are passing after changing any of them.
    private _collectCommentsToBeUpdated(incremental: boolean): void {
        const affected = (column: string) => (incremental ? `${column} IN (SELECT cid FROM temp.${CHANGED_COMMENTS}) AND` : "");
        const windowed = this._buildWindowedReplySortArms(timestamp());
        const notPending = (alias: string) => `(${alias}.pendingApproval IS NULL OR ${alias}.pendingApproval != 1)`;
        const countedChildAddress = this._communityIdentityClauseNamed("c", "countedChild");
        // A child that counts towards its parent's childCount: has a CommentUpdate, passes the community identity rule, not
        // removed, not deleted by its author, not disapproved (the rule _queryReplyCountsByParentCids and
        // _queryLastChildCidsByParentCids apply, or the parent is re-flagged every cycle)
        const countedChild = `
                FROM ${TABLES.COMMENTS} c
                JOIN ${TABLES.COMMENT_UPDATES} cu_child ON c.cid = cu_child.cid
                WHERE ${affected("c.parentCid")} c.parentCid IS NOT NULL
                  AND ${countedChildAddress.clause}
                  AND ${notPending("c")}
                  AND (cu_child.removed IS NOT 1 AND cu_child.removed IS NOT TRUE)
                  AND (json_extract(cu_child.edit, '$.deleted') IS NULL OR json_extract(cu_child.edit, '$.deleted') != 1)
                  AND COALESCE(cu_child.approved, 1) != 0`;
        const insert = `INSERT OR IGNORE INTO ${COMMENTS_TO_UPDATE_TEMP_TABLE}`;
        const arms: string[] = [
            `${insert}
            SELECT c.rowid FROM ${TABLES.COMMENTS} c LEFT JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
            WHERE ${affected("c.cid")} ${notPending("c")}
            AND (cu.cid IS NULL OR (cu.publishedToPostUpdatesMFS = 0 OR cu.publishedToPostUpdatesMFS IS FALSE))`,
            `${insert}
            SELECT c.rowid FROM ${TABLES.COMMENTS} c JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
            WHERE ${affected("c.cid")} ${notPending("c")}
            AND (
                EXISTS (SELECT 1 FROM ${TABLES.VOTES} v WHERE v.commentCid = c.cid AND v.insertedAt >= cu.insertedAt)
                OR EXISTS (SELECT 1 FROM ${TABLES.COMMENT_EDITS} ce WHERE ce.commentCid = c.cid AND ce.insertedAt >= cu.insertedAt)
                OR EXISTS (SELECT 1 FROM ${TABLES.COMMENT_MODERATIONS} cm WHERE cm.commentCid = c.cid AND cm.insertedAt >= cu.insertedAt)
                OR EXISTS (SELECT 1 FROM ${TABLES.COMMENTS} cc WHERE cc.parentCid = c.cid AND cc.insertedAt >= cu.insertedAt)
            )`,
            `${insert}
            WITH child_counts AS (
                SELECT c.parentCid AS cid, COUNT(*) AS actual_child_count
                ${countedChild}
                GROUP BY c.parentCid
            )
            SELECT parent.rowid
            FROM ${TABLES.COMMENT_UPDATES} cu_parent
            JOIN ${TABLES.COMMENTS} parent ON parent.cid = cu_parent.cid
            LEFT JOIN child_counts cc ON cc.cid = cu_parent.cid
            WHERE ${affected("parent.cid")} ${notPending("parent")}
              AND COALESCE(cc.actual_child_count, 0) != COALESCE(cu_parent.childCount, 0)`,
            `${insert}
            WITH last_child_rowids AS (
                SELECT c.parentCid AS cid, MAX(c.rowid) AS last_child_rowid
                ${countedChild}
                GROUP BY c.parentCid
            )
            SELECT parent.rowid
            FROM ${TABLES.COMMENT_UPDATES} cu_parent
            JOIN ${TABLES.COMMENTS} parent ON parent.cid = cu_parent.cid
            LEFT JOIN last_child_rowids lc ON lc.cid = cu_parent.cid
            LEFT JOIN ${TABLES.COMMENTS} last_child ON last_child.rowid = lc.last_child_rowid
            WHERE ${affected("parent.cid")} ${notPending("parent")}
              AND COALESCE(last_child.cid, '') != COALESCE(cu_parent.lastChildCid, '')`,
            `${insert}
            SELECT DISTINCT parent.rowid
            FROM ${TABLES.COMMENT_UPDATES} cu_parent
            JOIN ${TABLES.COMMENTS} parent ON parent.cid = cu_parent.cid
            CROSS JOIN json_each(cu_parent.replies) sort_entry
            CROSS JOIN json_each(json_extract(sort_entry.value, '$.commentCids')) child_ref
            JOIN ${TABLES.COMMENT_UPDATES} cu_child ON cu_child.cid = child_ref.value
            WHERE ${affected("parent.cid")} cu_parent.replies IS NOT NULL
              AND json_type(sort_entry.value, '$.commentCids') = 'array'
              -- Compare against the parent's updatedAt, not its insertedAt (issue #230). insertedAt is
              -- the batch's start timestamp, shared by every row the batch writes (issue #209/#211),
              -- while updatedAt is stamped when that row is actually calculated. A batch walks a post
              -- tree deepest-depth-first, so a child is always calculated before its parent and its
              -- updatedAt lands after the batch's start: comparing against insertedAt re-flagged every
              -- parent of any batch spanning >= 1 second, which produced another such batch, and the
              -- update loop never converged. updatedAt is when the parent's replies page was actually
              -- generated, which is the point the child's data could have gone stale relative to.
              AND cu_child.updatedAt > cu_parent.updatedAt`,
            ...windowed.selects.map((select) => `${insert} WITH RECURSIVE ${windowed.ctes} ${select}`),
            `${insert}
            SELECT c.rowid FROM ${TABLES.COMMENTS} c
            WHERE ${notPending("c")}
              AND c.authorSignerAddress IN (
                SELECT flagged.authorSignerAddress FROM ${COMMENTS_TO_UPDATE_TEMP_TABLE} t
                JOIN ${TABLES.COMMENTS} flagged ON flagged.rowid = t.id
              )`,
            `${insert}
            WITH RECURSIVE parent_chain(id, parentCid) AS (
                SELECT p.rowid, p.parentCid FROM ${COMMENTS_TO_UPDATE_TEMP_TABLE} t
                JOIN ${TABLES.COMMENTS} c ON c.rowid = t.id
                JOIN ${TABLES.COMMENTS} p ON p.cid = c.parentCid
                WHERE ${notPending("p")}
                UNION
                SELECT p.rowid, p.parentCid FROM parent_chain pc JOIN ${TABLES.COMMENTS} p ON p.cid = pc.parentCid
                WHERE ${notPending("p")}
            )
            SELECT id FROM parent_chain`
        ];
        const allParams = { ...windowed.params, ...countedChildAddress.params };
        for (const arm of arms) {
            // Each statement is bound only to the named parameters it mentions (the windowed arms' window bounds, the
            // counted-child address)
            const params = Object.fromEntries(Object.entries(allParams).filter(([name]) => arm.includes(`:${name}`)));
            // These run once per scan. Keeping both full and incremental variants of every check
            // would grow the statement cache of each started community after the first cycle.
            this._db.prepare(arm).run(params);
        }
    }

    // A cycle checkpoints the rows it found, a probe just asks about work left for the next cycle
    // (#643), and the full query is independent of the journal. Never checkpoint a caller's transaction:
    // its changes (including the journal entries) can still be rolled back.
    private _withCommentsToBeUpdated<Result>(mode: "cycle" | "probe" | "full", read: () => Result): Result {
        const db = this._db;
        const track = mode !== "full" && !db.inTransaction;
        const previous = this._lastFlagScan;
        const address = this._community.address;
        let checkpoint: typeof this._lastFlagScan;
        let dataVersion: number;
        const result = db.transaction(() => {
            // Other connections bypass our TEMP triggers. Read data_version and every arm in one
            // main DB snapshot so a concurrent commit is either visible here or detected next time.
            dataVersion = db.pragma("main.data_version", { simple: true }) as number;
            let incremental = track && previous?.connection === db && previous.address === address && previous.dataVersion === dataVersion;
            if (incremental) {
                // Counts, lastChildCid and stored replies (including flat pages) depend on descendants.
                // Keep one row past the cap to signal overflow, even for a very deep thread.
                db.exec(`WITH RECURSIVE affected(cid) AS (
                    SELECT cid FROM temp.${CHANGED_COMMENTS}
                    UNION
                    SELECT c.parentCid FROM affected a JOIN ${TABLES.COMMENTS} c ON c.cid = a.cid WHERE c.parentCid IS NOT NULL
                    LIMIT ${CHANGE_JOURNAL_LIMIT + 1}
                ) INSERT OR IGNORE INTO temp.${CHANGED_COMMENTS} SELECT cid FROM affected`);
                incremental = !db.prepare(`SELECT ${JOURNAL_OVERFLOW}`).pluck().get();
            }
            db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${COMMENTS_TO_UPDATE_TEMP_TABLE} (id INTEGER PRIMARY KEY)`);
            this._collectCommentsToBeUpdated(incremental);
            const rows = read();
            if (track && mode === "cycle") {
                // Recheck every flagged row even if publishing fails. Prefer a full scan next time
                // over retaining a second board-sized set for a large rebuild.
                const count = db.prepare(`SELECT COUNT(*) FROM ${COMMENTS_TO_UPDATE_TEMP_TABLE}`).pluck().get() as number;
                // Empty boards have no history to rescan. Defer the TEMP table and its triggers
                // until the first post, including when the first scan finds only up-to-date posts.
                const hasHistory = incremental || count > 0 || db.prepare(`SELECT 1 FROM ${TABLES.COMMENTS} LIMIT 1`).get();
                if (hasHistory && count <= CHANGE_JOURNAL_LIMIT) {
                    if (!incremental) this._trackChangedComments();
                    db.exec(`DELETE FROM temp.${CHANGED_COMMENTS};
                        INSERT INTO temp.${CHANGED_COMMENTS}
                        SELECT c.cid FROM ${COMMENTS_TO_UPDATE_TEMP_TABLE} t JOIN ${TABLES.COMMENTS} c ON c.rowid = t.id`);
                    checkpoint = { connection: db, address, dataVersion };
                }
            }
            db.exec(`DELETE FROM ${COMMENTS_TO_UPDATE_TEMP_TABLE}`);
            return rows;
        })();
        // Only advance after commit. On error SQLite rolls back both temp tables with the scan.
        // A different connection cannot wake this publish loop. If it committed during the
        // scan, retry once on a fresh full snapshot rather than parking until the next republish.
        if (track && db.pragma("main.data_version", { simple: true }) !== dataVersion!) {
            this._lastFlagScan = undefined;
            return this._withCommentsToBeUpdated("full", read);
        }
        if (track && mode === "cycle") this._lastFlagScan = checkpoint;
        return result;
    }

    // Cached, so every caller sets raw() itself: the mode sticks to the statement object
    private _selectCommentsToBeUpdated(): Statement {
        return this._prepareCached(`
            SELECT c.cid, c.depth FROM ${COMMENTS_TO_UPDATE_TEMP_TABLE} t JOIN ${TABLES.COMMENTS} c ON c.rowid = t.id
            WHERE (c.pendingApproval IS NULL OR c.pendingApproval != 1)
            ORDER BY t.id
        `);
    }

    // Which comments the update cycle has to recalculate, as cid and depth only, in rowid order. Each slice of the
    // cycle loads its own rows through queryCommentsByCids. See _collectCommentsToBeUpdated for what flags a comment.
    queryCommentsToBeUpdated(): Pick<CommentsTableRow, "cid" | "depth">[] {
        return this._withCommentsToBeUpdated(
            "full",
            () => this._selectCommentsToBeUpdated().raw(false).all() as Pick<CommentsTableRow, "cid" | "depth">[]
        );
    }

    // Whether any comment is flagged for an update, by the rules of _collectCommentsToBeUpdated. What the publish loop
    // asks after a cycle: a publication stored while the cycle ran, or a post the cycle marked to be written again,
    // is flagged here and nothing else says so (issue #643).
    queryHasCommentsToBeUpdated(): boolean {
        return this._withCommentsToBeUpdated("probe", () => this._selectCommentsToBeUpdated().raw(true).get() !== undefined);
    }

    // Keep track of inputs to the first five checks between publish cycles. TEMP triggers follow this
    // connection's transactions, including savepoint rollbacks and writes during an asynchronous publish.
    // A deleted or reparented reply can no longer lead us to its old parent, so remember that parent too.
    private _trackChangedComments() {
        this._db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${CHANGED_COMMENTS} (cid TEXT NOT NULL PRIMARY KEY)`);
        for (const table of [TABLES.COMMENTS, TABLES.COMMENT_UPDATES, TABLES.VOTES, TABLES.COMMENT_EDITS, TABLES.COMMENT_MODERATIONS]) {
            const key = table === TABLES.COMMENTS || table === TABLES.COMMENT_UPDATES ? "cid" : "commentCid";
            for (const event of ["INSERT", "UPDATE", "DELETE"]) {
                const columns = [];
                if (event !== "DELETE") columns.push(`NEW.${key}`);
                if (event !== "INSERT") {
                    columns.push(`OLD.${key}`);
                    if (table === TABLES.COMMENTS) columns.push("OLD.parentCid");
                }
                const writes = columns.map(
                    (column) => `INSERT INTO ${CHANGED_COMMENTS} SELECT ${column} WHERE ${column} IS NOT NULL ON CONFLICT DO NOTHING;`
                );
                this._db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS track_${table}_${event} AFTER ${event} ON main.${table}
                    WHEN NOT ${JOURNAL_OVERFLOW}
                    BEGIN ${writes.join(" ")} END`);
            }
        }
    }

    // The same set as queryCommentsToBeUpdated, grouped by depth as plain arrays of cids in rowid order: what the update
    // cycle holds for the whole board is then one string per comment to update (3.1M comments: 250 MB against 750 MB
    // of {cid, depth} objects, and 2.7 GB of full rows before issue #355).
    queryCidsToBeUpdatedByDepth(): Map<number, string[]> {
        return this._withCommentsToBeUpdated("cycle", () => {
            const cidsByDepth = new Map<number, string[]>();
            for (const [cid, depth] of this._selectCommentsToBeUpdated().raw(true).iterate() as IterableIterator<[string, number]>) {
                const cids = cidsByDepth.get(depth);
                if (cids) cids.push(cid);
                else cidsByDepth.set(depth, [cid]);
            }
            return cidsByDepth;
        });
    }

    // The comment rows behind a list of cids, parsed, in the order the cids were given (a cid with no row is
    // skipped). What each slice of the update cycle loads for itself, since queryCommentsToBeUpdated no longer
    // materializes the rows for the whole board (issue #355).
    queryCommentsByCids(cids: string[]): CommentsTableRow[] {
        const byCid = new Map<string, CommentsTableRow>();
        this._forEachCidBatch<CommentsTableRow>(
            cids,
            (placeholders) => `SELECT * FROM ${TABLES.COMMENTS} WHERE cid IN (${placeholders})`,
            (row) => byCid.set(row.cid, this._parseCommentsTableRow(row))
        );
        const rows: CommentsTableRow[] = [];
        for (const cid of cids) {
            const row = byCid.get(cid);
            if (row) rows.push(row);
        }
        return rows;
    }

    queryCommunityStats(): CommunityStats {
        // if you change this logic, make sure to run stats.community.test.js
        const now = timestamp(); // All timestamps are in seconds
        const { clause: commentAddrClause, params: commentAddrParams } = this._communityIdentityClauseNamed("comments", "statsComments");
        const { clause: votesAddrClause, params: votesAddrParams } = this._communityIdentityClauseNamed("comments_for_votes", "statsVotes");
        // The hidden set is normally tiny. Scan only removed or edited updates instead of probing
        // every comment's update twice. cid is NOT NULL, and a comment with no update stays visible.
        // A removed comment is hidden regardless of its edit. Pending comments cannot contribute
        // directly, but votes on them still count unless the edit deletes the comment. As in the
        // original joins, only parse edits that could affect this community's counts.
        const pendingCommentsClause = this._pendingApprovalClause("comments");
        const hidden = `SELECT cu.cid FROM ${TABLES.COMMENT_UPDATES} cu
            CROSS JOIN ${TABLES.COMMENTS} comments ON comments.cid = cu.cid
            WHERE (cu.removed IS TRUE OR cu.edit IS NOT NULL)
              AND CASE
                  WHEN cu.removed IS TRUE THEN 1
                  WHEN ${commentAddrClause} AND (${pendingCommentsClause}
                      OR EXISTS (SELECT 1 FROM ${TABLES.VOTES} v WHERE v.commentCid = cu.cid))
                  THEN json_extract(cu.edit, '$.deleted') = 1
              END`;
        type PostAndReplyCounts = Pick<
            CommunityStats,
            | "hourPostCount"
            | "dayPostCount"
            | "weekPostCount"
            | "monthPostCount"
            | "yearPostCount"
            | "allPostCount"
            | "hourReplyCount"
            | "dayReplyCount"
            | "weekReplyCount"
            | "monthReplyCount"
            | "yearReplyCount"
            | "allReplyCount"
        >;
        const postAndReplyCountsQuery = `
            SELECT
                COUNT(*) FILTER (WHERE comments.depth = 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.HOUR}) AS hourPostCount,
                COUNT(*) FILTER (WHERE comments.depth = 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.DAY}) AS dayPostCount,
                COUNT(*) FILTER (WHERE comments.depth = 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.WEEK}) AS weekPostCount,
                COUNT(*) FILTER (WHERE comments.depth = 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.MONTH}) AS monthPostCount,
                COUNT(*) FILTER (WHERE comments.depth = 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.YEAR}) AS yearPostCount,
                COUNT(*) FILTER (WHERE comments.depth = 0) AS allPostCount,
                COUNT(*) FILTER (WHERE comments.depth > 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.HOUR}) AS hourReplyCount,
                COUNT(*) FILTER (WHERE comments.depth > 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.DAY}) AS dayReplyCount,
                COUNT(*) FILTER (WHERE comments.depth > 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.WEEK}) AS weekReplyCount,
                COUNT(*) FILTER (WHERE comments.depth > 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.MONTH}) AS monthReplyCount,
                COUNT(*) FILTER (WHERE comments.depth > 0 AND comments.timestamp >= ${now - TIMEFRAMES_TO_SECONDS.YEAR}) AS yearReplyCount,
                COUNT(*) FILTER (WHERE comments.depth > 0) AS allReplyCount
            FROM ${TABLES.COMMENTS} AS comments
            WHERE ${commentAddrClause}
              AND comments.cid NOT IN (${hidden})
              AND ${pendingCommentsClause}
        `;
        const postAndReplyCounts = this._db.prepare(postAndReplyCountsQuery).get(commentAddrParams) as PostAndReplyCounts;

        type ActiveIdentityRow = {
            authorSignerAddress: string;
            hourActive: number;
            dayActive: number;
            weekActive: number;
            monthActive: number;
            yearActive: number;
        };
        // An author is active in a window if their latest eligible comment or vote is inside it.
        const activeIdentityRowsQuery = `
            SELECT
                activity.authorSignerAddress AS authorSignerAddress,
                MAX(activity.timestamp) >= ${now - TIMEFRAMES_TO_SECONDS.HOUR} AS hourActive,
                MAX(activity.timestamp) >= ${now - TIMEFRAMES_TO_SECONDS.DAY} AS dayActive,
                MAX(activity.timestamp) >= ${now - TIMEFRAMES_TO_SECONDS.WEEK} AS weekActive,
                MAX(activity.timestamp) >= ${now - TIMEFRAMES_TO_SECONDS.MONTH} AS monthActive,
                MAX(activity.timestamp) >= ${now - TIMEFRAMES_TO_SECONDS.YEAR} AS yearActive
            FROM (
                SELECT
                    comments.authorSignerAddress,
                    comments.timestamp
                FROM ${TABLES.COMMENTS} AS comments
                WHERE ${commentAddrClause}
                  AND comments.cid NOT IN (${hidden})
                  AND ${pendingCommentsClause}
                UNION ALL
                SELECT
                    votes.authorSignerAddress,
                    votes.timestamp
                FROM ${TABLES.VOTES} AS votes
                INNER JOIN ${TABLES.COMMENTS} AS comments_for_votes ON comments_for_votes.cid = votes.commentCid
                WHERE ${votesAddrClause}
                  AND votes.commentCid NOT IN (${hidden})
            ) AS activity
            GROUP BY activity.authorSignerAddress
        `;
        const activeIdentityRows = this._db
            .prepare(activeIdentityRowsQuery)
            .all({ ...commentAddrParams, ...votesAddrParams }) as ActiveIdentityRow[];

        type CanonicalActivity = Omit<ActiveIdentityRow, "authorSignerAddress">;
        const canonicalAddressesByAlias = new Map<string, string>();
        if (activeIdentityRows.length > 0) {
            // Already grouped by address. Bind one array even when a large board has more active
            // signers than SQLite permits parameters in one statement.
            const activeAddresses = activeIdentityRows.map((row) => row.authorSignerAddress);
            const aliasesQuery = `
                SELECT DISTINCT
                    comments.authorSignerAddress AS aliasSignerAddress,
                    alias.originalAuthorPublicKey AS originalAuthorPublicKey
                FROM ${TABLES.PSEUDONYMITY_ALIASES} AS alias
                CROSS JOIN ${TABLES.COMMENTS} AS comments ON comments.cid = alias.commentCid
                WHERE comments.authorSignerAddress IN (SELECT value FROM json_each(?))
            `;
            const aliasRows = this._db.prepare(aliasesQuery).all(JSON.stringify(activeAddresses)) as {
                aliasSignerAddress: string;
                originalAuthorPublicKey: string;
            }[];
            for (const aliasRow of aliasRows) {
                let originalAuthorAddress: string;
                try {
                    originalAuthorAddress = getPKCAddressFromPublicKeySync(aliasRow.originalAuthorPublicKey);
                } catch {
                    throw new Error(`Failed to resolve original author address for alias signer address ${aliasRow.aliasSignerAddress}`);
                }
                const existingCanonicalAddress = canonicalAddressesByAlias.get(aliasRow.aliasSignerAddress);
                if (existingCanonicalAddress && existingCanonicalAddress !== originalAuthorAddress) {
                    throw new Error(`Inconsistent pseudonymity alias mappings for signer address ${aliasRow.aliasSignerAddress}`);
                }
                canonicalAddressesByAlias.set(aliasRow.aliasSignerAddress, originalAuthorAddress);
            }
        }

        const canonicalActivityByAddress = new Map<string, CanonicalActivity>();
        for (const activeIdentityRow of activeIdentityRows) {
            const canonicalAddress =
                canonicalAddressesByAlias.get(activeIdentityRow.authorSignerAddress) || activeIdentityRow.authorSignerAddress;
            const existing = canonicalActivityByAddress.get(canonicalAddress);
            if (!existing) {
                canonicalActivityByAddress.set(canonicalAddress, {
                    hourActive: activeIdentityRow.hourActive,
                    dayActive: activeIdentityRow.dayActive,
                    weekActive: activeIdentityRow.weekActive,
                    monthActive: activeIdentityRow.monthActive,
                    yearActive: activeIdentityRow.yearActive
                });
                continue;
            }
            existing.hourActive = Math.max(existing.hourActive, activeIdentityRow.hourActive);
            existing.dayActive = Math.max(existing.dayActive, activeIdentityRow.dayActive);
            existing.weekActive = Math.max(existing.weekActive, activeIdentityRow.weekActive);
            existing.monthActive = Math.max(existing.monthActive, activeIdentityRow.monthActive);
            existing.yearActive = Math.max(existing.yearActive, activeIdentityRow.yearActive);
        }

        const activeUserCounts: Pick<
            CommunityStats,
            | "hourActiveUserCount"
            | "dayActiveUserCount"
            | "weekActiveUserCount"
            | "monthActiveUserCount"
            | "yearActiveUserCount"
            | "allActiveUserCount"
        > = {
            hourActiveUserCount: 0,
            dayActiveUserCount: 0,
            weekActiveUserCount: 0,
            monthActiveUserCount: 0,
            yearActiveUserCount: 0,
            allActiveUserCount: canonicalActivityByAddress.size
        };
        for (const canonicalActivity of canonicalActivityByAddress.values()) {
            if (canonicalActivity.hourActive > 0) activeUserCounts.hourActiveUserCount++;
            if (canonicalActivity.dayActive > 0) activeUserCounts.dayActiveUserCount++;
            if (canonicalActivity.weekActive > 0) activeUserCounts.weekActiveUserCount++;
            if (canonicalActivity.monthActive > 0) activeUserCounts.monthActiveUserCount++;
            if (canonicalActivity.yearActive > 0) activeUserCounts.yearActiveUserCount++;
        }

        return {
            ...activeUserCounts,
            ...postAndReplyCounts
        };
    }

    queryCommentsUnderComment(parentCid: string | null): CommentsTableRow[] {
        const results = this._db.prepare(`SELECT * FROM ${TABLES.COMMENTS} WHERE parentCid = ?`).all(parentCid) as CommentsTableRow[];
        return results.map((r) => this._parseCommentsTableRow(r));
    }

    queryFirstCommentWithDepth(commentDepth: number): CommentsTableRow | undefined {
        if (!Number.isInteger(commentDepth) || commentDepth < 0) throw new Error("commentDepth must be a non-negative integer");
        const { clause: addrClause, params: addrParams } = this._communityIdentityClauseNamed("c", "firstComment");
        const exactDepthRow = this._db
            .prepare(
                `SELECT c.* FROM ${TABLES.COMMENTS} c
                 LEFT JOIN ${TABLES.COMMENT_UPDATES} cu ON cu.cid = c.cid
                 WHERE ${addrClause}
                   AND c.depth = @commentDepth
                 ORDER BY COALESCE(cu.replyCount, 0) DESC
                 LIMIT 1`
            )
            .get({ ...addrParams, commentDepth }) as CommentsTableRow | undefined;
        if (exactDepthRow) return this._parseCommentsTableRow(exactDepthRow);

        const lowerDepthRow = this._db
            .prepare(
                `SELECT c.* FROM ${TABLES.COMMENTS} c
                 LEFT JOIN ${TABLES.COMMENT_UPDATES} cu ON cu.cid = c.cid
                 WHERE ${addrClause}
                   AND c.depth < @commentDepth
                 ORDER BY c.depth DESC, COALESCE(cu.replyCount, 0) DESC
                 LIMIT 1`
            )
            .get({ ...addrParams, commentDepth }) as CommentsTableRow | undefined;
        if (!lowerDepthRow) return undefined;
        return this._parseCommentsTableRow(lowerDepthRow);
    }

    queryCombinedHashOfPendingComments(): string {
        const rows = this._db.prepare(`SELECT cid FROM ${TABLES.COMMENTS} WHERE pendingApproval = 1 ORDER BY rowid ASC`).all() as {
            cid: string;
        }[];

        const concatenated = rows.map((r) => r.cid).join("");
        const hash = sha256(concatenated);
        return hash;
    }

    queryComment(cid: string): CommentsTableRow | undefined {
        const row = this._prepareCached(`SELECT * FROM ${TABLES.COMMENTS} WHERE cid = ?`).get(cid) as CommentsTableRow | undefined;
        if (!row) return undefined;
        return this._parseCommentsTableRow(row);
    }

    commentExistsInDb(cid: string): boolean {
        return this._prepareCached(`SELECT 1 FROM ${TABLES.COMMENTS} WHERE cid = ? LIMIT 1`).get(cid) !== undefined;
    }

    queryPseudonymityAliasByCommentCid(commentCid: string): PseudonymityAliasRow | undefined {
        const row = this._prepareCached(
            `SELECT commentCid, aliasPrivateKey, originalAuthorPublicKey, originalAuthorName, mode, insertedAt FROM ${TABLES.PSEUDONYMITY_ALIASES} WHERE commentCid = ?`
        ).get(commentCid) as PseudonymityAliasRow | undefined;
        return row;
    }

    queryPseudonymityAliasForPost(originalAuthorPublicKey: string, postCid: string): PseudonymityAliasRow | undefined {
        const row = this._db
            .prepare(
                `
            SELECT alias.commentCid, alias.aliasPrivateKey, alias.originalAuthorPublicKey, alias.originalAuthorName, alias.mode, alias.insertedAt
            FROM ${TABLES.PSEUDONYMITY_ALIASES} AS alias
            INNER JOIN ${TABLES.COMMENTS} AS comments ON comments.cid = alias.commentCid
            WHERE alias.mode = 'per-post' AND alias.originalAuthorPublicKey = ? AND comments.postCid = ?
            ORDER BY alias.insertedAt ASC
            LIMIT 1
        `
            )
            .get(originalAuthorPublicKey, postCid) as PseudonymityAliasRow | undefined;
        return row;
    }

    queryPseudonymityAliasForAuthor(originalAuthorPublicKey: string): PseudonymityAliasRow | undefined {
        const row = this._db
            .prepare(
                `
            SELECT commentCid, aliasPrivateKey, originalAuthorPublicKey, originalAuthorName, mode, insertedAt
            FROM ${TABLES.PSEUDONYMITY_ALIASES}
            WHERE mode = 'per-author' AND originalAuthorPublicKey = ?
            ORDER BY insertedAt ASC
            LIMIT 1
        `
            )
            .get(originalAuthorPublicKey) as PseudonymityAliasRow | undefined;
        return row;
    }

    private _queryCommentAuthorAndParentWithoutParsing(cid: string):
        | {
              authorSignerAddress?: string;
              parentCid?: string | null;
          }
        | undefined {
        const row = this._db.prepare(`SELECT authorSignerAddress, parentCid FROM ${TABLES.COMMENTS} WHERE cid = ?`).get(cid) as
            | { authorSignerAddress?: unknown; parentCid?: unknown }
            | undefined;
        if (!row) return undefined;

        const authorSignerAddress = typeof row.authorSignerAddress === "string" ? row.authorSignerAddress : undefined;
        const parentCid = typeof row.parentCid === "string" ? row.parentCid : row.parentCid === null ? null : undefined;

        return { authorSignerAddress, parentCid };
    }

    queryPostsWithOutdatedBuckets(buckets: number[]): { cid: string; timestamp: number; currentBucket: number; newBucket: number }[] {
        const currentTimestampSeconds = timestamp(); // timestamp is in seconds
        const maxBucket = Math.max(...buckets);
        // The time is bound, not written into the SQL: _prepareCached keys statements by SQL text, so a
        // timestamp in the text compiled and kept a new statement on every sync cycle (#488)
        const caseClauses = buckets
            .sort((a, b) => a - b)
            .map((bucket) => `WHEN (? - c.timestamp) <= ${bucket} THEN ${bucket}`)
            .join(" ");
        const { clause: addrClause, params: addrParams } = this._communityIdentityClause("c");
        const query = `
            WITH post_data AS (
                SELECT c.cid, c.timestamp, cu.postUpdatesBucket AS current_bucket,
                    CASE ${caseClauses} ELSE ${maxBucket} END AS new_bucket
                -- Start with the partial index of bucketed posts. Looking up the bucket of every
                -- comment instead probes all replies, which never have a bucket.
                FROM ${TABLES.COMMENT_UPDATES} AS cu CROSS JOIN ${TABLES.COMMENTS} AS c ON c.cid = cu.cid
                WHERE ${addrClause}
                  AND (c.pendingApproval IS NULL OR c.pendingApproval != 1)
                  AND cu.postUpdatesBucket IS NOT NULL AND cu.postUpdatesBucket != ?
            ) SELECT cid, timestamp, current_bucket AS currentBucket, new_bucket AS newBucket
            FROM post_data WHERE current_bucket != new_bucket
        `;
        // CASE comes before WHERE in the SQL, so its parameters bind first
        return this._prepareCached(query).all(...buckets.map(() => currentTimestampSeconds), ...addrParams, maxBucket) as {
            cid: string;
            timestamp: number;
            currentBucket: number;
            newBucket: number;
        }[];
    }

    // ---- When the steps of a cycle that depend on time next have work (issue #643) ----
    //
    // A started community runs no cycle until a write asks for a record or one of its steps is due. These three steps
    // find work because time passed, with no write to announce it, so each has a query here that gives the second
    // (Unix time) at which its own query starts returning rows, or undefined when no amount of time gives it work. Each
    // must stay the mirror of the query of its step: time-driven-steps.db.community.test.ts holds the two together.
    // A second in the past means the step has work now.

    // purgeDisapprovedCommentsOlderThan: the earliest disapproval, plus the retention
    queryNextDisapprovedCommentPurgeAt(retentionSeconds: number): number | undefined {
        if (!Number.isFinite(retentionSeconds) || retentionSeconds <= 0) return undefined;
        const row = this._prepareCached(
            `
            WITH first_disapproved AS (
                SELECT commentCid AS cid,
                       MIN(timestamp) AS first_disapproved_at
                FROM ${TABLES.COMMENT_MODERATIONS}
                WHERE json_type(commentModeration, '$.approved') = 'false'
                GROUP BY commentCid
            )
            SELECT MIN(COALESCE(fd.first_disapproved_at, cu.updatedAt)) AS firstDisapprovedAt
            FROM ${TABLES.COMMENT_UPDATES} cu
            INNER JOIN ${TABLES.COMMENTS} c ON c.cid = cu.cid
            LEFT JOIN first_disapproved fd ON fd.cid = cu.cid
            WHERE (cu.approved = 0 OR cu.approved = 'false')
        `
        ).get() as { firstDisapprovedAt: number | null } | undefined;
        return typeof row?.firstDisapprovedAt === "number" ? row.firstDisapprovedAt + retentionSeconds : undefined;
    }

    // queryPostsWithOutdatedBuckets: a post leaves its bucket one second after it is as old as the bucket. A post in
    // the last bucket stays there
    queryNextPostUpdatesBucketChangeAt(buckets: number[]): number | undefined {
        const maxBucket = Math.max(...buckets);
        const { clause: addrClause, params: addrParams } = this._communityIdentityClause("c");
        const row = this._prepareCached(
            `
            SELECT MIN(c.timestamp + cu.postUpdatesBucket) AS lastSecondInBucket
            FROM ${TABLES.COMMENT_UPDATES} AS cu CROSS JOIN ${TABLES.COMMENTS} AS c ON c.cid = cu.cid
            WHERE ${addrClause}
              AND (c.pendingApproval IS NULL OR c.pendingApproval != 1)
              AND cu.postUpdatesBucket IS NOT NULL AND cu.postUpdatesBucket != ?
        `
        ).get(...addrParams, maxBucket) as { lastSecondInBucket: number | null } | undefined;
        return typeof row?.lastSecondInBucket === "number" ? row.lastSecondInBucket + 1 : undefined;
    }

    // The windowed arms of _collectCommentsToBeUpdated (see _buildWindowedReplySortArms): a reply that was inside a
    // window when the CommentUpdate of its parent (of its post, for a flat sort) was generated leaves it one second
    // after it is as old as the window. The earliest such second over every window the community has
    queryNextWindowedReplySortChangeAt(): number | undefined {
        const windowedSorts = (this._community._pageSorts?.replies ?? []).filter((sort) => typeof sort.maxAgeSeconds === "number");
        let earliest: number | undefined;
        const seen = new Set<string>();
        for (const sort of windowedSorts) {
            const key = `${sort.maxAgeSeconds}:${sort.flat}:${sort.pinnedFirst}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const pinnedClause = sort.pinnedFirst ? `AND (rcu.pinned IS NULL OR rcu.pinned != 1)` : "";
            const query = sort.flat
                ? `
            WITH RECURSIVE windowed_flat_ancestors AS (
                SELECT r.cid AS reply_cid, r.timestamp AS r_ts, r.parentCid AS anc_cid FROM ${TABLES.COMMENTS} r WHERE r.parentCid IS NOT NULL
                UNION ALL
                SELECT wa.reply_cid, wa.r_ts, p.parentCid FROM windowed_flat_ancestors wa
                JOIN ${TABLES.COMMENTS} p ON p.cid = wa.anc_cid WHERE p.parentCid IS NOT NULL
            )
            SELECT MIN(wa.r_ts) AS earliestReplyTimestamp
            FROM windowed_flat_ancestors wa
            JOIN ${TABLES.COMMENTS} anc ON anc.cid = wa.anc_cid AND anc.depth = 0
            JOIN ${TABLES.COMMENT_UPDATES} cu_anc ON cu_anc.cid = wa.anc_cid
            LEFT JOIN ${TABLES.COMMENT_UPDATES} rcu ON rcu.cid = wa.reply_cid
            WHERE wa.r_ts >= cu_anc.updatedAt - :windowMaxAge ${pinnedClause}`
                : `
            SELECT MIN(r.timestamp) AS earliestReplyTimestamp
            FROM ${TABLES.COMMENTS} r
            JOIN ${TABLES.COMMENT_UPDATES} cu_anc ON cu_anc.cid = r.parentCid
            LEFT JOIN ${TABLES.COMMENT_UPDATES} rcu ON rcu.cid = r.cid
            WHERE r.parentCid IS NOT NULL AND r.timestamp >= cu_anc.updatedAt - :windowMaxAge ${pinnedClause}`;
            const row = this._prepareCached(query).get({ windowMaxAge: sort.maxAgeSeconds! }) as
                | { earliestReplyTimestamp: number | null }
                | undefined;
            if (typeof row?.earliestReplyTimestamp !== "number") continue;
            const leavesWindowAt = row.earliestReplyTimestamp + sort.maxAgeSeconds! + 1;
            if (earliest === undefined || leavesWindowAt < earliest) earliest = leavesWindowAt;
        }
        return earliest;
    }

    queryLatestAuthorEdit(cid: string, authorSignerAddress: string): CommentEditPubsubMessagePublication | undefined {
        const row = this._db
            .prepare(
                `
            SELECT * FROM ${TABLES.COMMENT_EDITS}
            WHERE commentCid = ? AND authorSignerAddress = ? AND (isAuthorEdit = 1)
            ORDER BY rowid DESC LIMIT 1
        `
            )
            .get(cid, authorSignerAddress) as CommentEditsTableRow | undefined;
        if (!row) return undefined;

        const parsed = this._spreadExtraProps(this._parseCommentEditsRow(row));

        const signedKeys = parsed.signature.signedPropertyNames as CommentEditSignature["signedPropertyNames"];

        const commentEditFields = keys(CommentEditPubsubMessagePublicationSchema.shape);

        return pick(parsed, ["signature", ...signedKeys, ...commentEditFields]) as CommentEditPubsubMessagePublication;
    }

    removeCommentFromPendingApproval(comment: Pick<CommentsTableRow, "cid">): void {
        this._notePublicationWrite();
        const log = this._log;
        const stmt = this._db.prepare(`UPDATE ${TABLES.COMMENTS} SET pendingApproval = 0 WHERE cid = ?`);
        const res = stmt.run(comment.cid);
        log.trace(`removeCommentFromPendingApproval: Removed pendingApproval for cid=${comment.cid}, changes=${res.changes}`);
    }

    approvePendingComment(comment: Pick<CommentsTableRow, "cid">): { number?: number; postNumber?: number } {
        const log = this._log;
        const assignNumbers = this._db.transaction((commentCid: string) => {
            this._db.prepare(`UPDATE ${TABLES.COMMENTS} SET pendingApproval = 0 WHERE cid = ?`).run(commentCid);
            return this._assignNumbersForComment(commentCid);
        });
        const numbers = assignNumbers(comment.cid);
        log.trace(`approvePendingComment: Approved pending comment cid=${comment.cid}`, numbers);
        return numbers;
    }

    getNextCommentNumbers(depth: number): { number: number; postNumber?: number } {
        const pendingClause = this._pendingApprovalClause("c");
        const maxNumberRow = this._db
            .prepare(`SELECT COALESCE(MAX(number), 0) AS maxNumber FROM ${TABLES.COMMENTS} c WHERE number IS NOT NULL AND ${pendingClause}`)
            .get() as { maxNumber: number } | undefined;
        const number = (maxNumberRow?.maxNumber || 0) + 1;

        if (depth !== 0) return { number };

        const maxPostNumberRow = this._db
            .prepare(
                `SELECT COALESCE(MAX(postNumber), 0) AS maxPostNumber FROM ${TABLES.COMMENTS} c WHERE postNumber IS NOT NULL AND depth = 0 AND ${pendingClause}`
            )
            .get() as { maxPostNumber: number } | undefined;
        const postNumber = (maxPostNumberRow?.maxPostNumber || 0) + 1;

        return { number, postNumber };
    }

    _assignNumbersForComment(commentCid: string): { number?: number; postNumber?: number } {
        const commentRow = this._db
            .prepare(`SELECT depth, pendingApproval, number, postNumber FROM ${TABLES.COMMENTS} WHERE cid = ? LIMIT 1`)
            .get(commentCid) as
            | { depth: number; pendingApproval: number | null; number: number | null; postNumber: number | null }
            | undefined;

        if (!commentRow) throw Error(`Failed to query comment row for ${commentCid}`);
        if (commentRow.pendingApproval === 1) return {};
        if (typeof commentRow.number === "number" && commentRow.number > 0) {
            return {
                number: commentRow.number,
                ...(typeof commentRow.postNumber === "number" && commentRow.postNumber > 0 ? { postNumber: commentRow.postNumber } : {})
            };
        }

        const pendingClause = this._pendingApprovalClause("c");
        const maxNumberRow = this._db
            .prepare(`SELECT COALESCE(MAX(number), 0) AS maxNumber FROM ${TABLES.COMMENTS} c WHERE number IS NOT NULL AND ${pendingClause}`)
            .get() as { maxNumber: number } | undefined;
        const number = (maxNumberRow?.maxNumber || 0) + 1;

        let postNumber: number | undefined;
        if (commentRow.depth === 0) {
            const maxPostNumberRow = this._db
                .prepare(
                    `SELECT COALESCE(MAX(postNumber), 0) AS maxPostNumber FROM ${TABLES.COMMENTS} c WHERE postNumber IS NOT NULL AND depth = 0 AND ${pendingClause}`
                )
                .get() as { maxPostNumber: number } | undefined;
            postNumber = (maxPostNumberRow?.maxPostNumber || 0) + 1;
        }

        this._db
            .prepare(`UPDATE ${TABLES.COMMENTS} SET number = ?, postNumber = ? WHERE cid = ?`)
            .run(number, postNumber ?? null, commentCid);

        return { number, ...(postNumber !== undefined ? { postNumber } : {}) };
    }

    // Remove oldest comments pending approval when exceeding the configured limit
    removeOldestPendingCommentIfWeHitMaxPendingCount(maxPendingApprovalCount: number): void {
        const log = this._log;

        // Assume maxPendingApprovalCount is a valid integer > 0
        try {
            const { cnt } = this._db.prepare(`SELECT COUNT(1) as cnt FROM ${TABLES.COMMENTS} WHERE pendingApproval = 1`).get() as {
                cnt: number;
            };

            if (cnt <= maxPendingApprovalCount) return;

            const toRemove = cnt - maxPendingApprovalCount;
            const oldest = this._db
                .prepare(`SELECT cid FROM ${TABLES.COMMENTS} WHERE pendingApproval = 1 ORDER BY rowid ASC LIMIT ?`)
                .all(toRemove) as { cid: string }[];

            if (oldest.length === 0) return;

            log(
                `removeOldestPendingCommentIfWeHitMaxPendingCount: Evicting ${oldest.length} oldest pending comments (count=${cnt}, limit=${maxPendingApprovalCount})`
            );

            this.createTransaction();
            try {
                for (const { cid } of oldest) this.purgeComment(cid);
                this.commitTransaction();
            } catch (e) {
                this.rollbackTransaction();
                throw e;
            }
        } catch (e) {
            log.error("removeOldestPendingCommentIfWeHitMaxPendingCount: Failed to enforce maxPendingApprovalCount", e);
        }
    }

    purgeDisapprovedCommentsOlderThan(
        retentionSeconds: number
    ): { cid: string; parentCid?: string | null; postUpdatesBucket?: number; purgedTableRows: PurgedCommentTableRows[] }[] | undefined {
        const log = this._log;
        if (!Number.isFinite(retentionSeconds) || retentionSeconds <= 0) return;

        const now = timestamp();
        const cutoffTimestamp = now - retentionSeconds;

        const rows = this._db
            .prepare(
                `
            WITH first_disapproved AS (
                SELECT commentCid AS cid,
                       MIN(timestamp) AS first_disapproved_at
                FROM ${TABLES.COMMENT_MODERATIONS}
                WHERE json_type(commentModeration, '$.approved') = 'false'
                GROUP BY commentCid
            )
            SELECT c.cid AS cid,
                   c.parentCid AS parentCid,
                   COALESCE(fd.first_disapproved_at, cu.updatedAt) AS firstDisapprovedAt,
                   cu.postUpdatesBucket AS postUpdatesBucket
            FROM ${TABLES.COMMENT_UPDATES} cu
            INNER JOIN ${TABLES.COMMENTS} c ON c.cid = cu.cid
            LEFT JOIN first_disapproved fd ON fd.cid = cu.cid
            WHERE (cu.approved = 0 OR cu.approved = 'false')
              AND COALESCE(fd.first_disapproved_at, cu.updatedAt) <= ?
        `
            )
            .all(cutoffTimestamp) as { cid: string; parentCid?: string | null; postUpdatesBucket: number | null }[];

        if (rows.length === 0) return;

        log(
            `purgeDisapprovedCommentsOlderThan: Purging ${rows.length} disapproved comments older than ${retentionSeconds} seconds (cutoff ${cutoffTimestamp}).`
        );

        const purgedDetails: {
            cid: string;
            parentCid?: string | null;
            postUpdatesBucket?: number;
            purgedTableRows: PurgedCommentTableRows[];
        }[] = [];
        for (const row of rows) {
            const purgedTableRows = this.purgeComment(row.cid);
            purgedDetails.push({
                cid: row.cid,
                parentCid: row.parentCid,
                postUpdatesBucket: row.postUpdatesBucket || undefined,
                purgedTableRows
            });
        }
        return purgedDetails;
    }

    queryCommentFlagsSetByMod(cid: string): Pick<CommentUpdateType, "spoiler" | "pinned" | "locked" | "archived" | "removed" | "nsfw"> {
        const query = `
            WITH flags_with_rank AS (
                SELECT commentCid,
                    json_extract(commentModeration, '$.spoiler') AS spoiler, json_extract(commentModeration, '$.pinned') AS pinned,
                    json_extract(commentModeration, '$.locked') AS locked, json_extract(commentModeration, '$.archived') AS archived,
                    json_extract(commentModeration, '$.removed') AS removed,
                    json_extract(commentModeration, '$.nsfw') AS nsfw,
                    ROW_NUMBER() OVER (PARTITION BY commentCid, CASE WHEN json_extract(commentModeration, '$.spoiler') IS NOT NULL THEN 'spoiler' ELSE NULL END ORDER BY rowid DESC) AS spoiler_rank,
                    ROW_NUMBER() OVER (PARTITION BY commentCid, CASE WHEN json_extract(commentModeration, '$.pinned') IS NOT NULL THEN 'pinned' ELSE NULL END ORDER BY rowid DESC) AS pinned_rank,
                    ROW_NUMBER() OVER (PARTITION BY commentCid, CASE WHEN json_extract(commentModeration, '$.locked') IS NOT NULL THEN 'locked' ELSE NULL END ORDER BY rowid DESC) AS locked_rank,
                    ROW_NUMBER() OVER (PARTITION BY commentCid, CASE WHEN json_extract(commentModeration, '$.archived') IS NOT NULL THEN 'archived' ELSE NULL END ORDER BY rowid DESC) AS archived_rank,
                    ROW_NUMBER() OVER (PARTITION BY commentCid, CASE WHEN json_extract(commentModeration, '$.removed') IS NOT NULL THEN 'removed' ELSE NULL END ORDER BY rowid DESC) AS removed_rank,
                    ROW_NUMBER() OVER (PARTITION BY commentCid, CASE WHEN json_extract(commentModeration, '$.nsfw') IS NOT NULL THEN 'nsfw' ELSE NULL END ORDER BY rowid DESC) AS nsfw_rank
                FROM ${TABLES.COMMENT_MODERATIONS} WHERE commentCid = ?
            )
            SELECT
                MAX(CASE WHEN spoiler IS NOT NULL AND spoiler_rank = 1 THEN spoiler ELSE NULL END) AS spoiler,
                MAX(CASE WHEN pinned IS NOT NULL AND pinned_rank = 1 THEN pinned ELSE NULL END) AS pinned,
                MAX(CASE WHEN locked IS NOT NULL AND locked_rank = 1 THEN locked ELSE NULL END) AS locked,
                MAX(CASE WHEN archived IS NOT NULL AND archived_rank = 1 THEN archived ELSE NULL END) AS archived,
                MAX(CASE WHEN removed IS NOT NULL AND removed_rank = 1 THEN removed ELSE NULL END) AS removed,
                MAX(CASE WHEN nsfw IS NOT NULL AND nsfw_rank = 1 THEN nsfw ELSE NULL END) AS nsfw
            FROM flags_with_rank
        `;
        const flags = this._prepareCached(query).get(cid) as
            | Record<keyof Pick<CommentUpdateType, "spoiler" | "pinned" | "locked" | "archived" | "removed" | "nsfw">, 0 | 1 | null>
            | undefined;
        if (!flags) return {};

        return mapValues(removeNullUndefinedValues(flags), Boolean);
    }

    queryAuthorEditDeleted(cid: string): Pick<CommentEditsTableRow, "deleted"> | undefined {
        const result = this._db
            .prepare(
                `
            SELECT deleted FROM ${TABLES.COMMENT_EDITS}
            WHERE commentCid = ? AND (isAuthorEdit = 1 OR isAuthorEdit = TRUE) AND deleted IS NOT NULL ORDER BY rowid DESC LIMIT 1
        `
            )
            .get(cid) as { deleted: 0 | 1 | null } | undefined;
        return result && result.deleted !== null ? { deleted: Boolean(result.deleted) } : undefined;
    }

    _queryIsCommentApproved(
        comment: Pick<CommentsTableRow, "cid" | "authorSignerAddress" | "timestamp">
    ): { approved: boolean } | undefined {
        const result = this._prepareCached(
            `
            SELECT json_extract(commentModeration, '$.approved') AS approved FROM ${TABLES.COMMENT_MODERATIONS}
            WHERE commentCid = ? AND json_extract(commentModeration, '$.approved') IS NOT NULL ORDER BY rowid DESC LIMIT 1
        `
        ).get(comment.cid) as { approved: 0 | 1 | boolean | null } | undefined;
        if (!result || result.approved === null) return undefined;
        return { approved: Boolean(result.approved) };
    }

    queryCalculatedCommentUpdate(opts: { comment: CommentUpdateCalculationInput; authorDomain?: string }): CalculatedCommentUpdate {
        // The batch of one: the per-comment API is the batched calculation over a single entry (issue #352)
        return this._calculateCommentUpdates([{ comment: opts.comment, authorDomain: opts.authorDomain }], createCommunityAuthorMemo()).get(
            opts.comment.cid
        )!;
    }

    // The CommentUpdate fields of every given comment in one pass (issue #352): each field group is one statement per
    // chunk of comments instead of nine statements per comment, and the author aggregates are computed once per
    // distinct author (address set + domain) and kept in `authorMemo`, which the update cycle shares across its
    // depth batches so an author with a thousand comments is aggregated once per cycle, or once per publication
    // write (a memo filled before a vote landed would pair that vote's fresh counts with a stale score). Same result as
    // queryCalculatedCommentUpdate for every comment (the per-comment API is this over one entry).
    queryCalculatedCommentUpdates(opts: {
        comments: (CommentUpdateCalculationInput & Pick<CommentsTableRow, "author">)[];
        authorMemo?: CommunityAuthorMemo;
    }): Map<string, CalculatedCommentUpdate> {
        return this._calculateCommentUpdates(
            opts.comments.map((comment) => ({ comment, authorDomain: getAuthorNameFromWire(comment.author) })),
            opts.authorMemo ?? createCommunityAuthorMemo()
        );
    }

    private _calculateCommentUpdates(
        entries: { comment: CommentUpdateCalculationInput; authorDomain?: string }[],
        authorMemo: CommunityAuthorMemo
    ): Map<string, CalculatedCommentUpdate> {
        const result = new Map<string, CalculatedCommentUpdate>();
        if (entries.length === 0) return result;
        const cids = entries.map((entry) => entry.comment.cid);
        const authorByCid = this._queryCommunityAuthorsForCommentUpdates(entries, authorMemo);
        const votes = this._queryVoteCountsByCids(cids);
        const counts = this._queryReplyCountsByParentCids(cids);
        const lastReplyTimestamps = this._queryLastReplyTimestampsByParentCids(cids);
        const lastChildCids = this._queryLastChildCidsByParentCids(cids);
        const moderations = this._queryModerationSummariesByCids(cids);
        const authorEdits = this._queryLatestAuthorEditsByCids(entries.map((entry) => entry.comment));
        const numbers = this._queryCommentNumbersByCids(cids);

        for (const { comment } of entries) {
            const authorCommunity = authorByCid.get(comment.cid);
            if (!authorCommunity) throw Error("Failed to query author.community in queryCalculatedCommentUpdate");
            const moderation = moderations.get(comment.cid);
            const authorEdit = authorEdits.get(comment.cid);
            const isThisCommentApproved = moderation?.approved !== undefined ? { approved: moderation.approved } : undefined;
            const removedFromApproved = isThisCommentApproved?.approved === false ? { removed: true } : undefined; // automatically add removed:true if approved=false. Will be overridden if there's commentFlags.removed
            const { number: commentNumber, postNumber } = numbers.get(comment.cid) ?? {};
            const voteCounts = votes.get(comment.cid) ?? { upvoteCount: 0, downvoteCount: 0 };
            const replyCounts = counts.get(comment.cid) ?? { replyCount: 0, childCount: 0 };

            // Seed with challenge-supplied commentUpdate (lowest priority, per-field). Mod queries below
            // overwrite individual keys (reason, flairs, flags, approved, ...) when the mod has actually
            // published a moderation that set that key — challenge keys the mod never touched persist.
            // Same logic applies one level deeper for author.community: challenge-supplied
            // commentUpdate.author.community.<newKey> (e.g. countryCode) seeds underneath the computed
            // authorCommunity, so community-computed keys (postScore, replyScore, ...) and mod-settable
            // keys (flairs, banExpiresAt) always win. The validator forbids challenges from setting any
            // schema-defined key on author.community, so the spread here only carries novel extras.
            const challengeAuthorCommunity = (comment.challengeCommentUpdate?.author as { community?: Record<string, unknown> } | undefined)
                ?.community;
            result.set(comment.cid, {
                ...(comment.challengeCommentUpdate ?? {}),
                ...(removedFromApproved ? removedFromApproved : undefined),
                cid: comment.cid,
                ...(commentNumber !== undefined ? { number: commentNumber } : undefined),
                ...(postNumber !== undefined ? { postNumber } : undefined),
                upvoteCount: voteCounts.upvoteCount,
                downvoteCount: voteCounts.downvoteCount,
                replyCount: replyCounts.replyCount,
                childCount: replyCounts.childCount,
                flairs: moderation?.flairs || authorEdit?.flairs || (comment.challengeCommentUpdate?.flairs as CommentUpdateType["flairs"]),
                ...moderation?.flags,
                // moderatorReason wins when present, else fall back to the challenge-supplied reason (if any).
                reason: moderation?.reason ?? (comment.challengeCommentUpdate?.reason as string | undefined),
                // 0 is the mod's revoke: it is the newest ban value on this comment, and it means no mark
                authorBanExpiresAt: moderation?.authorBanExpiresAt || undefined,
                author: { community: { ...(challengeAuthorCommunity ?? {}), ...authorCommunity } },
                lastChildCid: lastChildCids.get(comment.cid),
                lastReplyTimestamp: lastReplyTimestamps.get(comment.cid),
                ...(authorEdit ? { edit: authorEdit } : undefined),
                ...(isThisCommentApproved ? { approved: isThisCommentApproved.approved } : undefined)
            });
        }
        return result;
    }

    // Chunks of a cid list under the SQLite variable cap, each padded with NULLs to a power of two so a query has at
    // most 13 prepared variants instead of one per batch size (`x IN (..., NULL)` never matches the padding).
    private _cidChunks(cids: string[], variablesBesidesCids = 0): { placeholders: string; params: (string | null)[] }[] {
        const max = 4096 - variablesBesidesCids;
        const chunks: { placeholders: string; params: (string | null)[] }[] = [];
        for (let start = 0; start < cids.length; start += max) {
            const chunk = cids.slice(start, start + max);
            let size = 1;
            while (size < chunk.length) size *= 2;
            size = Math.min(size, max);
            chunks.push({
                placeholders: new Array(size).fill("?").join(","),
                params: [...chunk, ...new Array(size - chunk.length).fill(null)]
            });
        }
        return chunks;
    }

    private _queryVoteCountsByCids(cids: string[]): Map<string, { upvoteCount: number; downvoteCount: number }> {
        const result = new Map<string, { upvoteCount: number; downvoteCount: number }>();
        for (const { placeholders, params } of this._cidChunks(cids)) {
            const rows = this._prepareCached(
                `SELECT commentCid,
                        SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END) AS upvoteCount,
                        SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END) AS downvoteCount
                 FROM ${TABLES.VOTES} WHERE commentCid IN (${placeholders}) GROUP BY commentCid`
            ).all(...params) as { commentCid: string; upvoteCount: number; downvoteCount: number }[];
            for (const row of rows) result.set(row.commentCid, { upvoteCount: row.upvoteCount, downvoteCount: row.downvoteCount });
        }
        return result;
    }

    // Whether a comment in a reply walk is present (neither removed, deleted nor disapproved), over the cu and d aliases
    // the walks join. A comment that is not present is skipped by the counts but still walked through: reply pages keep
    // it as a tombstone, so the present replies under it are still part of the thread (#405). A disapproved comment
    // never has replies under it, since publishing under a pending or disapproved comment is rejected.
    private _replyWalkPresentExpression(): string {
        return `CASE WHEN (cu.removed IS NOT 1 AND cu.removed IS NOT TRUE) AND (d.deleted_flag IS NULL OR d.deleted_flag != 1) AND COALESCE(cu.approved, 1) != 0 THEN 1 ELSE 0 END`;
    }

    // replyCount and childCount of every parent in one recursive walk anchored on all of them: the walk follows every
    // descendant whose path from the parent has a CommentUpdate and this community's address, and a descendant counts
    // when it is also present (neither removed, deleted nor disapproved); childCount is the level-1 part of the same count.
    private _queryReplyCountsByParentCids(parentCids: string[]): Map<string, { replyCount: number; childCount: number }> {
        const result = new Map<string, { replyCount: number; childCount: number }>();
        const { clause: addrClause, params: addrParams } = this._communityIdentityClause("c");
        const present = this._replyWalkPresentExpression();
        const deletedLookup = `(SELECT cid, json_extract(edit, '$.deleted') AS deleted_flag FROM ${TABLES.COMMENT_UPDATES})`;
        for (const { placeholders, params } of this._cidChunks(parentCids, addrParams.length * 2)) {
            const rows = this._prepareCached(
                `WITH RECURSIVE descendants(root, cid, level, present) AS (
                    SELECT c.parentCid, c.cid, 1, ${present} FROM ${TABLES.COMMENTS} c
                    INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
                    LEFT JOIN ${deletedLookup} AS d ON c.cid = d.cid
                    WHERE c.parentCid IN (${placeholders}) AND ${addrClause}
                    UNION ALL
                    SELECT desc_nodes.root, c.cid, desc_nodes.level + 1, ${present} FROM ${TABLES.COMMENTS} c
                    INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
                    LEFT JOIN ${deletedLookup} AS d ON c.cid = d.cid
                    JOIN descendants desc_nodes ON c.parentCid = desc_nodes.cid
                    WHERE ${addrClause}
                )
                SELECT root, SUM(present) AS replyCount, SUM(CASE WHEN level = 1 THEN present ELSE 0 END) AS childCount
                FROM descendants GROUP BY root`
            ).all(...params, ...addrParams, ...addrParams) as { root: string; replyCount: number; childCount: number }[];
            for (const row of rows) result.set(row.root, { replyCount: row.replyCount, childCount: row.childCount });
        }
        return result;
    }

    // lastReplyTimestamp of every parent: the newest timestamp among the replies replyCount counts, with the walk further
    // narrowed to comments that are not pending. A removed, deleted or disapproved reply does not bump its thread (#403),
    // but the present replies under it do (#405).
    private _queryLastReplyTimestampsByParentCids(parentCids: string[]): Map<string, number> {
        const result = new Map<string, number>();
        const { clause: addrClause, params: addrParams } = this._communityIdentityClause("c");
        const walked = `${addrClause} AND (c.pendingApproval IS NULL OR c.pendingApproval != 1)`;
        const present = this._replyWalkPresentExpression();
        const deletedLookup = `(SELECT cid, json_extract(edit, '$.deleted') AS deleted_flag FROM ${TABLES.COMMENT_UPDATES})`;
        for (const { placeholders, params } of this._cidChunks(parentCids, addrParams.length * 2)) {
            const rows = this._prepareCached(
                `WITH RECURSIVE descendants(root, cid, timestamp, present) AS (
                    SELECT c.parentCid, c.cid, c.timestamp, ${present} FROM ${TABLES.COMMENTS} c
                    INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
                    LEFT JOIN ${deletedLookup} AS d ON c.cid = d.cid
                    WHERE c.parentCid IN (${placeholders}) AND ${walked}
                    UNION ALL
                    SELECT desc_nodes.root, c.cid, c.timestamp, ${present} FROM ${TABLES.COMMENTS} c
                    INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
                    LEFT JOIN ${deletedLookup} AS d ON c.cid = d.cid
                    JOIN descendants desc_nodes ON c.parentCid = desc_nodes.cid
                    WHERE ${walked}
                )
                SELECT root, MAX(CASE WHEN present = 1 THEN timestamp END) AS maxTimestamp FROM descendants GROUP BY root`
            ).all(...params, ...addrParams, ...addrParams) as { root: string; maxTimestamp: number | null }[];
            for (const row of rows) if (row.maxTimestamp !== null) result.set(row.root, row.maxTimestamp);
        }
        return result;
    }

    // lastChildCid of every parent: its newest direct reply that has a CommentUpdate and this community's address and is
    // not pending, disapproved, removed or deleted (MAX(rowid) with the bare cid column: SQLite returns the cid of that row).
    private _queryLastChildCidsByParentCids(parentCids: string[]): Map<string, string> {
        const result = new Map<string, string>();
        const { clause: addrClause, params: addrParams } = this._communityIdentityClause("c");
        for (const { placeholders, params } of this._cidChunks(parentCids, addrParams.length)) {
            const rows = this._prepareCached(
                `SELECT c.parentCid AS parentCid, c.cid AS cid, MAX(c.rowid) AS lastRowid FROM ${TABLES.COMMENTS} c
                 INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON cu.cid = c.cid
                 LEFT JOIN (
                     SELECT cid, json_extract(edit, '$.deleted') AS deleted_flag FROM ${TABLES.COMMENT_UPDATES}
                 ) deleted_lookup ON deleted_lookup.cid = c.cid
                 WHERE c.parentCid IN (${placeholders})
                   AND ${addrClause}
                   AND (c.pendingApproval IS NULL OR c.pendingApproval != 1)
                   AND COALESCE(cu.approved, 1) != 0
                   AND (cu.removed IS NOT 1 AND cu.removed IS NOT TRUE)
                   AND (deleted_lookup.deleted_flag IS NULL OR deleted_lookup.deleted_flag != 1)
                 GROUP BY c.parentCid`
            ).all(...params, ...addrParams) as { parentCid: string; cid: string }[];
            for (const row of rows) result.set(row.parentCid, row.cid);
        }
        return result;
    }

    // What the moderations of each comment say, newest first, one read for the batch: the latest non-null value per
    // field (reason, flairs, approved and the six flags), the same precedence as the per-field statements this replaces.
    // authorBanExpiresAt is the newest author.banExpiresAt published on the comment itself, 0 included: a 0 removes the
    // mark. author.community.banExpiresAt is the newest across all of the author's comments and skips 0 rows
    // (isAuthorBanRow), so removing a mark never touches the ban.
    private _queryModerationSummariesByCids(cids: string[]): Map<
        string,
        {
            reason?: string;
            authorBanExpiresAt?: number;
            flairs?: CommentModerationTableRow["commentModeration"]["flairs"];
            approved?: boolean;
            flags: Partial<Pick<CommentUpdateType, "spoiler" | "pinned" | "locked" | "archived" | "removed" | "nsfw">>;
        }
    > {
        type Summary = {
            reason?: string;
            authorBanExpiresAt?: number;
            flairs?: CommentModerationTableRow["commentModeration"]["flairs"];
            approved?: boolean;
            flags: Partial<Pick<CommentUpdateType, "spoiler" | "pinned" | "locked" | "archived" | "removed" | "nsfw">>;
        };
        const FLAG_NAMES = ["spoiler", "pinned", "locked", "archived", "removed", "nsfw"] as const;
        const result = new Map<string, Summary>();
        for (const { placeholders, params } of this._cidChunks(cids)) {
            const rows = this._prepareCached(
                `SELECT commentCid, commentModeration FROM ${TABLES.COMMENT_MODERATIONS} WHERE commentCid IN (${placeholders}) ORDER BY rowid DESC`
            ).all(...params) as { commentCid: string; commentModeration: string }[];
            for (const row of rows) {
                const moderation = JSON.parse(row.commentModeration) as Record<string, unknown>;
                let summary = result.get(row.commentCid);
                if (!summary) {
                    summary = { flags: {} };
                    result.set(row.commentCid, summary);
                }
                if (summary.reason === undefined && typeof moderation.reason === "string") summary.reason = moderation.reason;
                const banExpiresAt = (moderation.author as { banExpiresAt?: unknown } | null | undefined)?.banExpiresAt;
                if (summary.authorBanExpiresAt === undefined && typeof banExpiresAt === "number") summary.authorBanExpiresAt = banExpiresAt;
                if (summary.flairs === undefined && moderation.flairs !== null && moderation.flairs !== undefined)
                    summary.flairs = moderation.flairs as Summary["flairs"];
                if (summary.approved === undefined && moderation.approved !== null && moderation.approved !== undefined)
                    summary.approved = Boolean(moderation.approved);
                for (const flag of FLAG_NAMES)
                    if (summary.flags[flag] === undefined && moderation[flag] !== null && moderation[flag] !== undefined)
                        summary.flags[flag] = Boolean(moderation[flag]);
            }
        }
        return result;
    }

    // The latest edit each comment's own author published, one read for the batch
    private _queryLatestAuthorEditsByCids(
        comments: Pick<CommentsTableRow, "cid" | "authorSignerAddress">[]
    ): Map<string, NonNullable<CommentUpdateType["edit"]>> {
        const result = new Map<string, NonNullable<CommentUpdateType["edit"]>>();
        const latestEditSeen = new Set<string>();
        const authorOf = new Map(comments.map((comment) => [comment.cid, comment.authorSignerAddress]));
        const commentEditFields = keys(CommentEditPubsubMessagePublicationSchema.shape);
        for (const { placeholders, params } of this._cidChunks(comments.map((comment) => comment.cid))) {
            const rows = this._prepareCached(
                `SELECT * FROM ${TABLES.COMMENT_EDITS} WHERE commentCid IN (${placeholders}) AND isAuthorEdit = 1 ORDER BY rowid DESC`
            ).all(...params) as CommentEditsTableRow[];
            for (const row of rows) {
                if (latestEditSeen.has(row.commentCid) || authorOf.get(row.commentCid) !== row.authorSignerAddress) continue;
                latestEditSeen.add(row.commentCid);
                const parsed = this._spreadExtraProps(this._parseCommentEditsRow(row));
                const signedKeys = parsed.signature.signedPropertyNames as CommentEditSignature["signedPropertyNames"];
                const edit = pick(parsed, ["signature", ...signedKeys, ...commentEditFields]) as CommentEditPubsubMessagePublication;
                // Every client rejects a CommentUpdate whose edit has no communityPublicKey (issue #689), so attaching such an
                // edit would make the comment's update invalid. The store refuses one, so only a row written before that
                // can lack it; leave its edit out (and do not fall back to an older one) rather than freeze the comment
                if (typeof edit.communityPublicKey !== "string") {
                    this._log.error(
                        `Leaving the latest author edit of comment ${row.commentCid} out of its CommentUpdate: the stored edit has no communityPublicKey`
                    );
                    continue;
                }
                result.set(row.commentCid, { ...edit, communityPublicKey: edit.communityPublicKey });
            }
        }
        return result;
    }

    // number / postNumber of each comment: the comments row's, else the numbers an earlier CommentUpdate carried
    private _queryCommentNumbersByCids(cids: string[]): Map<string, { number?: number; postNumber?: number }> {
        type Meta = { cid: string; depth: number; pendingApproval: number | null; number: number | null; postNumber: number | null };
        const metaByCid = new Map<string, Meta>();
        for (const { placeholders, params } of this._cidChunks(cids)) {
            const rows = this._prepareCached(
                `SELECT cid, depth, pendingApproval, number, postNumber FROM ${TABLES.COMMENTS} WHERE cid IN (${placeholders})`
            ).all(...params) as Meta[];
            for (const row of rows) metaByCid.set(row.cid, row);
        }
        const result = new Map<string, { number?: number; postNumber?: number }>();
        const needStored: string[] = [];
        for (const cid of cids) {
            const meta = metaByCid.get(cid);
            if (!meta) throw Error(`Failed to query row metadata for comment ${cid}`);
            if (meta.pendingApproval === 1) {
                result.set(cid, {});
                continue;
            }
            const number = typeof meta.number === "number" && meta.number > 0 ? meta.number : undefined;
            const postNumber = typeof meta.postNumber === "number" && meta.postNumber > 0 ? meta.postNumber : undefined;
            result.set(cid, {
                ...(number !== undefined ? { number } : undefined),
                ...(postNumber !== undefined ? { postNumber } : undefined)
            });
            if (number === undefined || (meta.depth === 0 && postNumber === undefined)) needStored.push(cid);
        }
        for (const { placeholders, params } of this._cidChunks(needStored)) {
            const rows = this._prepareCached(
                `SELECT cid, number, postNumber FROM ${TABLES.COMMENT_UPDATES} WHERE cid IN (${placeholders})`
            ).all(...params) as { cid: string; number: number | null; postNumber: number | null }[];
            for (const row of rows) {
                const meta = metaByCid.get(row.cid)!;
                const numbers = result.get(row.cid)!;
                if (numbers.number === undefined && typeof row.number === "number" && row.number > 0) numbers.number = row.number;
                if (meta.depth === 0 && numbers.postNumber === undefined && typeof row.postNumber === "number" && row.postNumber > 0)
                    numbers.postNumber = row.postNumber;
            }
        }
        return result;
    }

    // author.community of every comment: the karma of the address set the comment's author is (an alias comment
    // counts the alias alone, a plain one every alias of the author too) plus the mod edits (bans, flairs) targeting
    // any of them or the domain. Aggregated once per distinct (karma set, mod-edit set, domain) and memoised for the
    // cycle, as long as nothing was written to the publication tables since the memo was filled; the aggregates
    // themselves are one GROUP BY per chunk of addresses.
    private _queryCommunityAuthorsForCommentUpdates(
        entries: { comment: CommentUpdateCalculationInput; authorDomain?: string }[],
        memo: CommunityAuthorMemo
    ): Map<string, CommunityAuthor | undefined> {
        type Need = { karma: string[]; modEdit: string[]; domain?: string; key: string };
        if (memo.writeGeneration !== this._publicationWriteGeneration) {
            memo.authors.clear();
            memo.expandedAddresses.clear();
            memo.writeGeneration = this._publicationWriteGeneration;
        }
        const aliasByCid = this._queryPseudonymityAliasesByCommentCids(entries.map((entry) => entry.comment.cid));
        const plainAddresses = [
            ...new Set(entries.filter((entry) => !aliasByCid.has(entry.comment.cid)).map((entry) => entry.comment.authorSignerAddress))
        ];
        const addressesToExpand = plainAddresses.filter((address) => !memo.expandedAddresses.has(address));
        if (addressesToExpand.length > 0)
            for (const [address, addressSet] of this._queryAliasExpandedAddressSets(addressesToExpand))
                memo.expandedAddresses.set(address, addressSet);
        const expanded = new Map<string, Set<string>>();
        for (const address of plainAddresses) {
            const addressSet = memo.expandedAddresses.get(address);
            if (!addressSet) throw Error(`Alias expansion of author ${address} missing from the cycle's memo`);
            expanded.set(address, addressSet);
        }
        const keyOf = (karma: string[], modEdit: string[], domain?: string) =>
            `${[...karma].sort().join(",")}|${[...modEdit].sort().join(",")}|${domain ?? ""}`;
        const needByCid = new Map<string, Need>();
        for (const { comment, authorDomain } of entries) {
            const alias = aliasByCid.get(comment.cid);
            if (alias) {
                // Karma for just this alias, but mod edits (bans/flairs) from both the alias and the original author
                const modEdit = [comment.authorSignerAddress];
                try {
                    const originalAddress = getPKCAddressFromPublicKeySync(alias.originalAuthorPublicKey);
                    if (originalAddress !== comment.authorSignerAddress) modEdit.push(originalAddress);
                } catch {
                    // ignore malformed keys
                }
                const domain = alias.originalAuthorName || authorDomain;
                needByCid.set(comment.cid, {
                    karma: [comment.authorSignerAddress],
                    modEdit,
                    domain,
                    key: keyOf([comment.authorSignerAddress], modEdit, domain)
                });
            } else {
                const set = [...(expanded.get(comment.authorSignerAddress) ?? new Set([comment.authorSignerAddress]))];
                needByCid.set(comment.cid, { karma: set, modEdit: set, domain: authorDomain, key: keyOf(set, set, authorDomain) });
            }
        }
        const uncached = new Map<string, Need>();
        for (const need of needByCid.values()) if (!memo.authors.has(need.key)) uncached.set(need.key, need);
        if (uncached.size > 0) {
            const addresses = new Set<string>();
            const domains = new Set<string>();
            for (const need of uncached.values()) {
                for (const address of need.karma) addresses.add(address);
                for (const address of need.modEdit) addresses.add(address);
                if (need.domain) domains.add(need.domain);
            }
            const aggregates = this._queryAuthorAggregatesByAddresses([...addresses]);
            const modEditRows = this._queryAuthorModEditRows([...addresses], [...domains]);
            for (const need of uncached.values()) {
                const modEditSet = new Set(need.modEdit);
                const modAuthorEdits = modEditRows
                    .filter(
                        (row) =>
                            (row.targetAuthorSignerAddress !== null && modEditSet.has(row.targetAuthorSignerAddress)) ||
                            (need.domain !== undefined && row.targetAuthorDomain === need.domain)
                    )
                    .map((row) => row.author);
                const banAuthor = modAuthorEdits.find(isAuthorBanRow);
                const authorFlairsByMod = modAuthorEdits.find((modEdit) => modEdit?.flairs);
                const modEdits: Pick<CommunityAuthor, "banExpiresAt" | "flairs"> = {};
                if (banAuthor?.banExpiresAt) modEdits.banExpiresAt = banAuthor.banExpiresAt;
                if (authorFlairsByMod?.flairs) modEdits.flairs = authorFlairsByMod.flairs;

                const karma = need.karma.map((address) => aggregates.get(address)).filter((aggregate) => aggregate !== undefined);
                if (karma.length === 0) {
                    memo.authors.set(need.key, Object.keys(modEdits).length > 0 ? (modEdits as CommunityAuthor) : undefined);
                    continue;
                }
                const last = firstBy(karma, [(aggregate) => aggregate.lastRowid, "desc"])!;
                const first = firstBy(karma, (aggregate) => aggregate.firstRowid)!;
                memo.authors.set(need.key, {
                    postScore: sumBy(karma, (aggregate) => aggregate.postScore),
                    replyScore: sumBy(karma, (aggregate) => aggregate.replyScore),
                    lastCommentCid: last.lastCommentCid,
                    ...modEdits,
                    firstCommentTimestamp: first.firstCommentTimestamp
                });
            }
        }
        const result = new Map<string, CommunityAuthor | undefined>();
        for (const [cid, need] of needByCid) result.set(cid, memo.authors.get(need.key));
        return result;
    }

    private _queryPseudonymityAliasesByCommentCids(cids: string[]): Map<string, PseudonymityAliasRow> {
        const result = new Map<string, PseudonymityAliasRow>();
        for (const { placeholders, params } of this._cidChunks(cids)) {
            const rows = this._prepareCached(
                `SELECT commentCid, aliasPrivateKey, originalAuthorPublicKey, originalAuthorName, mode, insertedAt FROM ${TABLES.PSEUDONYMITY_ALIASES} WHERE commentCid IN (${placeholders})`
            ).all(...params) as PseudonymityAliasRow[];
            for (const row of rows) result.set(row.commentCid, row);
        }
        return result;
    }

    // What queryCommunityAuthor sums for a plain address: the address itself, every alias address of that original
    // author, and the original author of that alias address, batched over a chunk of addresses.
    private _queryAliasExpandedAddressSets(addresses: string[]): Map<string, Set<string>> {
        const result = new Map<string, Set<string>>(addresses.map((address) => [address, new Set([address])]));
        for (const { placeholders, params } of this._cidChunks(addresses)) {
            const aliasRows = this._prepareCached(
                `SELECT alias.originalAuthorSignerAddress AS original, comments.authorSignerAddress AS aliasAddress
                 FROM ${TABLES.PSEUDONYMITY_ALIASES} AS alias
                 INNER JOIN ${TABLES.COMMENTS} AS comments ON comments.cid = alias.commentCid
                 WHERE alias.originalAuthorSignerAddress IN (${placeholders})`
            ).all(...params) as { original: string; aliasAddress: string | null }[];
            for (const row of aliasRows) if (row.aliasAddress) result.get(row.original)?.add(row.aliasAddress);
            const originalRows = this._prepareCached(
                `SELECT comments.authorSignerAddress AS aliasAddress, alias.originalAuthorPublicKey AS originalAuthorPublicKey
                 FROM ${TABLES.PSEUDONYMITY_ALIASES} AS alias
                 INNER JOIN ${TABLES.COMMENTS} AS comments ON comments.cid = alias.commentCid
                 WHERE comments.authorSignerAddress IN (${placeholders})`
            ).all(...params) as { aliasAddress: string; originalAuthorPublicKey: string }[];
            for (const row of originalRows)
                try {
                    result.get(row.aliasAddress)?.add(getPKCAddressFromPublicKeySync(row.originalAuthorPublicKey));
                } catch {
                    // ignore malformed keys
                }
        }
        return result;
    }

    // Per address: post and reply karma (votes on the author's comments) and the rowids of the author's first and
    // last comments, one GROUP BY per chunk of addresses
    private _queryAuthorAggregatesByAddresses(addresses: string[]): Map<
        string,
        {
            postScore: number;
            replyScore: number;
            lastRowid: number;
            lastCommentCid: string;
            firstRowid: number;
            firstCommentTimestamp: number;
        }
    > {
        type Aggregate = {
            postScore: number;
            replyScore: number;
            lastRowid: number;
            lastCommentCid: string;
            firstRowid: number;
            firstCommentTimestamp: number;
        };
        const partial = new Map<string, Omit<Aggregate, "lastCommentCid" | "firstCommentTimestamp">>();
        for (const { placeholders, params } of this._cidChunks(addresses)) {
            const rows = this._prepareCached(
                `SELECT c.authorSignerAddress AS address,
                        COALESCE(SUM(CASE WHEN c.depth = 0 AND v.vote = 1 THEN 1 WHEN c.depth = 0 AND v.vote = -1 THEN -1 ELSE 0 END), 0) AS postScore,
                        COALESCE(SUM(CASE WHEN c.depth > 0 AND v.vote = 1 THEN 1 WHEN c.depth > 0 AND v.vote = -1 THEN -1 ELSE 0 END), 0) AS replyScore,
                        MAX(c.rowid) AS lastRowid, MIN(c.rowid) AS firstRowid
                 FROM ${TABLES.COMMENTS} c LEFT JOIN ${TABLES.VOTES} v ON c.cid = v.commentCid
                 WHERE c.authorSignerAddress IN (${placeholders}) GROUP BY c.authorSignerAddress`
            ).all(...params) as { address: string; postScore: number; replyScore: number; lastRowid: number; firstRowid: number }[];
            for (const row of rows) partial.set(row.address, row);
        }
        const rowids = [...new Set([...partial.values()].flatMap((aggregate) => [aggregate.lastRowid, aggregate.firstRowid]))];
        const byRowid = new Map<number, { cid: string; timestamp: number }>();
        for (const { placeholders, params } of this._cidChunks(rowids.map(String))) {
            const rows = this._prepareCached(`SELECT rowid, cid, timestamp FROM ${TABLES.COMMENTS} WHERE rowid IN (${placeholders})`).all(
                ...params
            ) as { rowid: number; cid: string; timestamp: number }[];
            for (const row of rows) byRowid.set(row.rowid, row);
        }
        const result = new Map<string, Aggregate>();
        for (const [address, aggregate] of partial) {
            const last = byRowid.get(aggregate.lastRowid);
            const first = byRowid.get(aggregate.firstRowid);
            if (!last) throw Error("Failed to query communityAuthor.lastCommentCid");
            if (!first) throw Error("Failed to query communityAuthor.firstCommentTimestamp");
            result.set(address, { ...aggregate, lastCommentCid: last.cid, firstCommentTimestamp: first.timestamp });
        }
        return result;
    }

    // Every mod edit of an author (bans, flairs) targeting any of the addresses or domains, newest first, with its
    // target so a caller keeps the ones aimed at one author. Read by target, so a ban survives a purged comment.
    private _queryAuthorModEditRows(
        addresses: string[],
        domains: string[]
    ): {
        rowid: number;
        targetAuthorSignerAddress: string | null;
        targetAuthorDomain: string | null;
        author: CommentModerationTableRow["commentModeration"]["author"];
    }[] {
        type Row = {
            rowid: number;
            targetAuthorSignerAddress: string | null;
            targetAuthorDomain: string | null;
            commentAuthorJson: string;
        };
        const rows: Row[] = [];
        const select = `SELECT rowid, targetAuthorSignerAddress, targetAuthorDomain, json_extract(commentModeration, '$.author') AS commentAuthorJson
                        FROM ${TABLES.COMMENT_MODERATIONS} WHERE json_extract(commentModeration, '$.author') IS NOT NULL AND`;
        for (const { placeholders, params } of this._cidChunks(addresses))
            rows.push(...(this._prepareCached(`${select} targetAuthorSignerAddress IN (${placeholders})`).all(...params) as Row[]));
        for (const { placeholders, params } of this._cidChunks(domains))
            rows.push(...(this._prepareCached(`${select} targetAuthorDomain IN (${placeholders})`).all(...params) as Row[]));
        const unique = uniqueBy(rows, (row) => row.rowid).sort((a, b) => b.rowid - a.rowid);
        return unique.map((row) => ({
            rowid: row.rowid,
            targetAuthorSignerAddress: row.targetAuthorSignerAddress,
            targetAuthorDomain: row.targetAuthorDomain,
            author: JSON.parse(row.commentAuthorJson) as CommentModerationTableRow["commentModeration"]["author"]
        }));
    }

    // The stored updatedAt / postUpdatesBucket / replies of a batch of comments, what calculateNewCommentUpdate reads
    // before writing the next CommentUpdate (issue #352)
    queryCommentUpdateTimestampBucketRepliesByCids(
        cids: string[]
    ): Map<string, Pick<CommentUpdatesRow, "updatedAt" | "postUpdatesBucket" | "replies">> {
        const result = new Map<string, Pick<CommentUpdatesRow, "updatedAt" | "postUpdatesBucket" | "replies">>();
        for (const { placeholders, params } of this._cidChunks(cids)) {
            const rows = this._prepareCached(
                `SELECT cid, updatedAt, postUpdatesBucket, replies FROM ${TABLES.COMMENT_UPDATES} WHERE cid IN (${placeholders})`
            ).all(...params) as { cid: string; updatedAt: number; postUpdatesBucket: number | null; replies: string | null }[];
            for (const row of rows)
                result.set(row.cid, {
                    updatedAt: row.updatedAt,
                    postUpdatesBucket: row.postUpdatesBucket ?? undefined,
                    replies: typeof row.replies === "string" ? JSON.parse(row.replies) : undefined
                } as Pick<CommentUpdatesRow, "updatedAt" | "postUpdatesBucket" | "replies">);
        }
        return result;
    }

    queryLatestPostCid(): Pick<CommentsTableRow, "cid"> | undefined {
        return this._prepareCached(
            `SELECT c.cid FROM ${TABLES.COMMENTS} c
                 LEFT JOIN ${TABLES.COMMENT_UPDATES} cu ON cu.cid = c.cid
                 WHERE c.depth = 0
                   AND c.pendingApproval IS NOT 1
                   AND COALESCE(cu.approved, 1) != 0
                 ORDER BY c.rowid DESC
                 LIMIT 1`
        ).get() as Pick<CommentsTableRow, "cid"> | undefined;
    }

    queryLatestCommentCid(): Pick<CommentsTableRow, "cid"> | undefined {
        return this._prepareCached(
            `SELECT c.cid FROM ${TABLES.COMMENTS} c
                 LEFT JOIN ${TABLES.COMMENT_UPDATES} cu ON cu.cid = c.cid
                 WHERE c.pendingApproval IS NOT 1
                   AND COALESCE(cu.approved, 1) != 0
                 ORDER BY c.rowid DESC
                 LIMIT 1`
        ).get() as Pick<CommentsTableRow, "cid"> | undefined;
    }

    // Every comment row in rowid order, one batch at a time, so a caller that walks the whole board holds a
    // batch instead of the board. Reading them all at once (what the repin on start used to do) was 2.7 GB of
    // rows on a 3.1M-comment board, an OOM before the publish loop had started (issue #359).
    //
    // Keyset paging on rowid rather than one held-open cursor: the caller awaits IPFS between batches, and an
    // open better-sqlite3 iterator would block every other statement on this connection for that whole time.
    // The rowid selected alongside the row is the cursor only: it is not part of the comments schema, so the
    // row parser drops it.
    *iterateAllCommentsOrderedByIdAsc(batchSize: number): Generator<CommentsTableRow[], void> {
        assert(Number.isInteger(batchSize) && batchSize > 0, `iterateAllCommentsOrderedByIdAsc needs a positive batch size`);
        let lastRowid = 0;
        while (true) {
            const rows = this._prepareCached(`SELECT rowid, * FROM ${TABLES.COMMENTS} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`).all(
                lastRowid,
                batchSize
            ) as { rowid: number }[];
            if (rows.length === 0) return;
            lastRowid = rows[rows.length - 1].rowid;
            yield rows.map((row) => this._parseCommentsTableRow(row));
        }
    }

    queryAuthorModEdits(opts: {
        authorSignerAddresses: string[];
        authorDomain?: string;
    }): Pick<CommunityAuthor, "banExpiresAt" | "flairs"> {
        const { authorSignerAddresses, authorDomain } = opts;
        if (authorSignerAddresses.length === 0 && !authorDomain) return {};

        const conditions: string[] = [];
        const params: string[] = [];

        if (authorSignerAddresses.length > 0) {
            const placeholders = authorSignerAddresses.map(() => "?").join(",");
            conditions.push(`targetAuthorSignerAddress IN (${placeholders})`);
            params.push(...authorSignerAddresses);
        }

        if (authorDomain) {
            conditions.push(`targetAuthorDomain = ?`);
            params.push(authorDomain);
        }

        // Query directly by targetAuthorSignerAddress or targetAuthorDomain to find bans/flairs even for purged comments
        const modAuthorEditsRaw = this._prepareCached(
            `
            SELECT json_extract(commentModeration, '$.author') AS commentAuthorJson FROM ${TABLES.COMMENT_MODERATIONS}
            WHERE (${conditions.join(" OR ")}) AND json_extract(commentModeration, '$.author') IS NOT NULL ORDER BY rowid DESC
        `
        ).all(...params) as { commentAuthorJson: string }[];

        const modAuthorEdits = modAuthorEditsRaw.map(
            (r) => JSON.parse(r.commentAuthorJson) as CommentModerationTableRow["commentModeration"]["author"]
        );
        const banAuthor = modAuthorEdits.find(isAuthorBanRow);
        const authorFlairsByMod = modAuthorEdits.find((modEdit) => modEdit?.flairs);
        const aggregateAuthor: Pick<CommunityAuthor, "banExpiresAt" | "flairs"> = {};
        if (banAuthor?.banExpiresAt) aggregateAuthor.banExpiresAt = banAuthor.banExpiresAt;
        if (authorFlairsByMod?.flairs) aggregateAuthor.flairs = authorFlairsByMod.flairs;
        return aggregateAuthor;
    }

    queryAllCommentModerations(opts?: ExportCommunityModLogsOptions): CommentModerationTableRow[] {
        const conditions: string[] = [];
        const params: (string | number)[] = [];
        if (opts?.startTimestamp !== undefined) {
            conditions.push(`timestamp >= ?`);
            params.push(opts.startTimestamp);
        }
        if (opts?.endTimestamp !== undefined) {
            conditions.push(`timestamp <= ?`);
            params.push(opts.endTimestamp);
        }
        if (opts?.commentCid !== undefined) {
            conditions.push(`commentCid = ?`);
            params.push(opts.commentCid);
        }
        const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
        const direction = opts?.order === "ASC" ? "ASC" : "DESC"; // explicit map so only ASC/DESC reach the SQL
        let sql = `SELECT * FROM ${TABLES.COMMENT_MODERATIONS} ${whereClause} ORDER BY timestamp ${direction}, rowid ${direction}`;
        if (opts?.limit !== undefined) {
            sql += ` LIMIT ?`;
            params.push(opts.limit);
        }
        const results = this._db.prepare(sql).all(...params) as Record<string, unknown>[];
        return results.map((r) => this._parseCommentModerationRow(r));
    }

    queryAuthorPublicationCounts(authorSignerAddress: string): { postCount: number; replyCount: number } {
        const pendingClause = this._pendingApprovalClause(TABLES.COMMENTS);
        const result = this._db
            .prepare(
                `
            SELECT
                COALESCE(SUM(CASE WHEN depth = 0 THEN 1 ELSE 0 END), 0) as postCount,
                COALESCE(SUM(CASE WHEN depth > 0 THEN 1 ELSE 0 END), 0) as replyCount
            FROM ${TABLES.COMMENTS}
            WHERE authorSignerAddress = ? AND ${pendingClause}
        `
            )
            .get(authorSignerAddress) as { postCount: number; replyCount: number };
        return result;
    }

    queryCommunityAuthor(authorSignerAddress: string, authorDomain?: string): CommunityAuthor | undefined {
        const authorSignerAddresses = new Set<string>([authorSignerAddress]);

        // If the provided address is the original signer, include all alias signer addresses for that author
        // (originalAuthorSignerAddress is derived from the original public key at insert and indexed, issue #351).
        const aliasSignerRows = this._prepareCached(
            `
            SELECT comments.authorSignerAddress
            FROM ${TABLES.PSEUDONYMITY_ALIASES} AS alias
            INNER JOIN ${TABLES.COMMENTS} AS comments ON comments.cid = alias.commentCid
            WHERE alias.originalAuthorSignerAddress = ?
        `
        ).all(authorSignerAddress) as { authorSignerAddress: string | null }[];
        for (const row of aliasSignerRows) if (row.authorSignerAddress) authorSignerAddresses.add(row.authorSignerAddress);

        // If the provided address is an alias, include the original signer address for that alias.
        const aliasRowsForAliasAddress = this._prepareCached(
            `
            SELECT alias.originalAuthorPublicKey
            FROM ${TABLES.PSEUDONYMITY_ALIASES} AS alias
            INNER JOIN ${TABLES.COMMENTS} AS comments ON comments.cid = alias.commentCid
            WHERE comments.authorSignerAddress = ?
        `
        ).all(authorSignerAddress) as Pick<PseudonymityAliasRow, "originalAuthorPublicKey">[];
        for (const aliasRow of aliasRowsForAliasAddress) {
            try {
                const originalAddress = getPKCAddressFromPublicKeySync(aliasRow.originalAuthorPublicKey);
                authorSignerAddresses.add(originalAddress);
            } catch {
                // ignore malformed keys
            }
        }

        return this._queryCommunityAuthorByAddresses([...authorSignerAddresses], undefined, authorDomain);
    }

    /** Shared helper: query karma for a set of addresses, with optional separate addresses for mod edits */
    private _queryCommunityAuthorByAddresses(
        karmaAddresses: string[],
        modEditAddresses: string[] = karmaAddresses,
        authorDomain?: string
    ): CommunityAuthor | undefined {
        if (karmaAddresses.length === 0) return undefined;
        const placeholders = karmaAddresses.map(() => "?").join(", ");

        const modAuthorEdits = this.queryAuthorModEdits({ authorSignerAddresses: modEditAddresses, authorDomain });

        const authorCommentsData = this._prepareCached(
            `
            SELECT c.depth, c.rowid, c.timestamp, c.cid,
                   COALESCE(SUM(CASE WHEN v.vote = 1 THEN 1 ELSE 0 END), 0) as upvoteCount,
                   COALESCE(SUM(CASE WHEN v.vote = -1 THEN 1 ELSE 0 END), 0) as downvoteCount
            FROM ${TABLES.COMMENTS} c LEFT JOIN ${TABLES.VOTES} v ON c.cid = v.commentCid
            WHERE c.authorSignerAddress IN (${placeholders}) GROUP BY c.cid
        `
        ).all(...karmaAddresses) as (Pick<CommentsTableRow, "depth" | "timestamp" | "cid"> & {
            rowid: number;
            upvoteCount: number;
            downvoteCount: number;
        })[];

        if (authorCommentsData.length === 0) {
            if (Object.keys(modAuthorEdits).length > 0) {
                return modAuthorEdits as CommunityAuthor;
            }
            return undefined;
        }

        const authorPosts = authorCommentsData.filter((c) => c.depth === 0);
        const authorReplies = authorCommentsData.filter((c) => c.depth > 0);
        const postScore = sumBy(authorPosts, (p) => p.upvoteCount) - sumBy(authorPosts, (p) => p.downvoteCount);
        const replyScore = sumBy(authorReplies, (r) => r.upvoteCount) - sumBy(authorReplies, (r) => r.downvoteCount);
        const lastCommentCid = firstBy(authorCommentsData, [(c) => c.rowid, "desc"])?.cid;
        if (!lastCommentCid) throw Error("Failed to query communityAuthor.lastCommentCid");
        const firstCommentTimestamp = firstBy(authorCommentsData, (c) => c.rowid)?.timestamp;
        if (typeof firstCommentTimestamp !== "number") throw Error("Failed to query communityAuthor.firstCommentTimestamp");
        return { postScore, replyScore, lastCommentCid, ...modAuthorEdits, firstCommentTimestamp };
    }

    /**
     * Returns author.community for CommentUpdates, respecting pseudonymity mode boundaries.
     *
     * The alias address already encodes the isolation boundary:
     * - per-reply: Each reply has a unique alias, so querying by alias = that one comment's karma
     * - per-post: All comments in a thread share an alias, so querying by alias = thread karma
     * - per-author: One alias for all comments, so querying by alias = total karma
     *
     * We query karma for ONLY the alias address (no lookup to other aliases like queryCommunityAuthor does),
     * but include mod edits from both alias and original author.
     */
    private _getAllDescendantCids(cid: string): string[] {
        const allCids: string[] = [cid];
        const directChildren = this._db.prepare(`SELECT cid FROM ${TABLES.COMMENTS} WHERE parentCid = ?`).all(cid) as { cid: string }[];

        for (const child of directChildren) {
            allCids.push(...this._getAllDescendantCids(child.cid));
        }

        return allCids;
    }

    purgeComment(cid: string, isNestedCall: boolean = false): PurgedCommentTableRows[] {
        this._notePublicationWrite();
        const log = this._log;
        const purgedRecords: PurgedCommentTableRows[] = [];
        const detachedPageCids: string[] = [];
        if (!isNestedCall) this.createTransaction();

        try {
            // Get all CIDs that will be purged (including descendants) and their authors
            const allCidsToBeDeleted = this._getAllDescendantCids(cid);
            const allAffectedAuthors = new Set<string>();
            const commentsToForceUpdate = new Set<string>();

            // Collect all unique authorSignerAddresses from comments that will be purged
            if (!isNestedCall) {
                for (const cidToDelete of allCidsToBeDeleted) {
                    const commentToDelete = this._queryCommentAuthorAndParentWithoutParsing(cidToDelete);
                    if (!commentToDelete) {
                        throw new Error(`Comment with cid ${cidToDelete} not found when attempting to purge`);
                    }
                    if (!commentToDelete.authorSignerAddress) {
                        throw new Error(`Comment with cid ${cidToDelete} has no authorSignerAddress`);
                    }
                    allAffectedAuthors.add(commentToDelete.authorSignerAddress);

                    // Collect comments that received votes FROM this purged comment
                    const votesFromPurgedComment = this._db
                        .prepare(`SELECT commentCid FROM ${TABLES.VOTES} WHERE authorSignerAddress = ?`)
                        .all(commentToDelete.authorSignerAddress) as { commentCid: string }[];
                    votesFromPurgedComment.forEach((vote) => commentsToForceUpdate.add(vote.commentCid));

                    // Collect comments that received edits FROM this purged comment
                    const editsFromPurgedComment = this._db
                        .prepare(`SELECT commentCid FROM ${TABLES.COMMENT_EDITS} WHERE authorSignerAddress = ?`)
                        .all(commentToDelete.authorSignerAddress) as { commentCid: string }[];
                    editsFromPurgedComment.forEach((edit) => commentsToForceUpdate.add(edit.commentCid));

                    // Collect parent comments of purged comments (for reply count updates)
                    if (commentToDelete.parentCid) {
                        const allAncestors = this.queryParentsCids({ parentCid: commentToDelete.parentCid });
                        allAncestors.forEach((ancestor) => commentsToForceUpdate.add(ancestor.cid));
                    }
                }
            }

            const directChildren = this._db.prepare(`SELECT cid FROM ${TABLES.COMMENTS} WHERE parentCid = ?`).all(cid) as { cid: string }[];
            for (const child of directChildren) purgedRecords.push(...this.purgeComment(child.cid, true));

            const commentTableRow = this.queryComment(cid);
            this._db.prepare(`DELETE FROM ${TABLES.VOTES} WHERE commentCid = ?`).run(cid);
            this._db.prepare(`DELETE FROM ${TABLES.COMMENT_EDITS} WHERE commentCid = ?`).run(cid);
            this._db.prepare(`DELETE FROM ${TABLES.PSEUDONYMITY_ALIASES} WHERE commentCid = ?`).run(cid);

            const commentUpdate = this.queryCommentUpdateBucketAndReplies({ cid });
            if (commentUpdate) {
                this._db.prepare(`DELETE FROM ${TABLES.COMMENT_UPDATES} WHERE cid = ?`).run(cid);
            }
            const deleteResult = this._db.prepare(`DELETE FROM ${TABLES.COMMENTS} WHERE cid = ?`).run(cid);
            if (deleteResult.changes > 0) {
                if (!commentTableRow) throw new Error(`Comment with cid ${cid} not found when attempting to purge`);
                purgedRecords.push({
                    commentTableRow,
                    commentUpdateTableRow: commentUpdate
                });
            }

            // Force update on all comments by all affected authors since their statistics have changed
            if (!isNestedCall && (allAffectedAuthors.size > 0 || commentsToForceUpdate.size > 0)) {
                const allAffectedAuthorCids: string[] = [];

                for (const authorSignerAddress of allAffectedAuthors) {
                    const authorCommentCids = this._db
                        .prepare(`SELECT cid FROM ${TABLES.COMMENTS} WHERE authorSignerAddress = ?`)
                        .all(authorSignerAddress) as { cid: string }[];

                    allAffectedAuthorCids.push(...authorCommentCids.map((c) => c.cid));
                }

                // Combine author comments and comments that received votes/edits/replies from purged comments
                const allCommentsToUpdate = [...allAffectedAuthorCids, ...Array.from(commentsToForceUpdate)];

                // Force update on a random comment to ensure IPNS update triggers even if no other comments need updating
                // Make sure we don't select a comment that's being purged
                // The purged set as one JSON parameter: a purged post can have more descendants than a statement may bind
                const randomComment = this._db
                    .prepare(
                        `SELECT cid FROM ${TABLES.COMMENTS} WHERE cid NOT IN (SELECT value FROM json_each(?)) ORDER BY RANDOM() LIMIT 1`
                    )
                    .get(JSON.stringify(allCidsToBeDeleted)) as { cid: string } | undefined;
                if (randomComment) {
                    allCommentsToUpdate.push(randomComment.cid);
                    log(`purgeComment: Forcing update on random comment ${randomComment.cid} to ensure IPNS update after purge`);
                } else {
                    log(`purgeComment: No comments left to force update after purge - IPNS will update to show empty community`);
                }

                if (allCommentsToUpdate.length > 0) {
                    this.forceUpdateOnAllCommentsWithCid(allCommentsToUpdate);
                }
            }

            if (!isNestedCall) this.commitTransaction();
            const uniquePurgedRecords = uniqueBy(purgedRecords, (record) => record.commentTableRow.cid);
            return uniquePurgedRecords;
        } catch (error) {
            log.error(`purgeComment: Error during comment purge for ${cid}: ${error}`);
            if (!isNestedCall) this.rollbackTransaction();
            throw error;
        }
    }

    async changeDbFilename(oldDbName: string, newDbName: string) {
        const log = this._log;
        if (this._db || this._keyv) await this.destoryConnection();

        this._transactionDepth = 0;

        const dataPath = this._community._pkc.dataPath!;
        const oldPathString = path.join(dataPath, "communities", oldDbName);
        const newPathString = path.join(dataPath, "communities", newDbName);
        await fs.promises.mkdir(path.dirname(oldPathString), { recursive: true });
        await fs.promises.mkdir(path.dirname(newPathString), { recursive: true });

        // An export recorded in the old file after it was copied would be lost with it
        const exportsMove = await exportsStateOf(this._community)?.beginMove();
        let hasMoved = false;
        // The copy at the new path is not a community until it is complete: the caller lists it then
        const doneWritingNewDbFile = markCommunityDbAsBeingWritten({ dataPath, communityAddress: newDbName });
        try {
            // Check if oldDb exists before attempting to open for backup
            if (!fs.existsSync(oldPathString)) {
                log(`changeDbFilename: Old DB file ${oldPathString} does not exist. Cannot backup/rename.`);
                // If old doesn't exist, maybe we just want to set up the new path?
                // For now, this will mean the operation can't proceed as intended.
            } else {
                const sourceDb = new Database(oldPathString, { fileMustExist: true });
                await sourceDb.backup(newPathString); // backup is synchronous in better-sqlite3 v8+
                sourceDb.close();
                // The live DB is at the new path now. Before the old file is removed, so a failure here leaves it intact
                await forgetCommunityThatFailedToBeDeleted({ communityAddress: newDbName, pkc: this._community._pkc, log: this._log });
                if (os.type() === "Windows_NT") await deleteOldCommunityInWindows(oldPathString, this._community._pkc);
                else await fs.promises.rm(oldPathString, { force: true });
            }
            hasMoved = true;
        } catch (error) {
            log.error(`changeDbFilename: Failed to backup/rename database from ${oldPathString} to ${newPathString}: `, error);
            throw error;
        } finally {
            doneWritingNewDbFile();
            exportsMove?.end(hasMoved ? newDbName : oldDbName);
        }
        this._dbConfig = { ...this._dbConfig, filename: newPathString };
        log(`changeDbFilename: Changed db path from (${oldPathString}) to (${newPathString})`);
    }

    // Claims the community for this PKC instance in the communities registry (see communities-registry.ts), which holds
    // it until unlockCommunityStart(). An instance that dies holds nothing: its lock is the kernel's, and a claim whose
    // instance is gone is taken over. Throws if a live instance has the community started.
    async lockCommunityStart() {
        const log = this._log;
        const communityAddress = this._community.address;
        const dataPath = this._community._pkc.dataPath!;
        await this.initDbIfNeeded();
        // a community is started on the connection it writes with
        if (this._db.readonly) throw Error("The start of a community can't be claimed on a read-only connection to its DB");
        const registry = getCommunitiesRegistry(this._community._pkc);
        if (!registry.claimStart(communityAddress)) throw new PKCError("ERR_COMMUNITY_ALREADY_STARTED", { communityAddress });
        // The connection was opened some awaits ago. Another process that deleted or renamed the community since has
        // moved its DB away, and the claim just made is for a community with no DB at its path: it would run, publish
        // and write to a file nothing reads again. Given back at once (no await since the claim was made).
        if (!fs.existsSync(path.join(dataPath, "communities", communityAddress))) {
            registry.unregisterCommunity(communityAddress);
            throw new PKCError("CAN_NOT_LOAD_LOCAL_COMMUNITY_IF_DB_DOES_NOT_EXIST", { communityAddress, dataPath });
        }
        this._startLockAddress = communityAddress;
        log(`start: Locked the start of community (${communityAddress}) successfully`);
    }

    // Whether this handler has claimed the community's start, i.e. this instance is starting or started
    holdsStartLock(): boolean {
        return this._startLockAddress !== undefined;
    }

    async unlockCommunityStart() {
        const log = this._log;
        const communityAddress = this._startLockAddress;
        if (communityAddress === undefined) return;
        this._startLockAddress = undefined;
        getCommunitiesRegistry(this._community._pkc).releaseStart(communityAddress);
        log(`start: Unlocked start of community (${communityAddress})`);
    }

    async isCommunityStartLocked(communityAddress = this._community.address): Promise<boolean> {
        return getCommunitiesRegistry(this._community._pkc).isStarted(communityAddress);
    }

    // For the community this handler has started: whether it is still this PKC instance's (see confirmStart)
    confirmCommunityStartIsStillOurs(): StartOwnership {
        if (this._startLockAddress === undefined) return "owned";
        return getCommunitiesRegistry(this._community._pkc).confirmStart(this._startLockAddress);
    }

    // Runs `write` as one write transaction on the community DB: SQLite lets one connection write at a time, across
    // processes too, and the lock is the kernel's, so a killed writer leaves nothing behind. `write` must be synchronous
    // (issue #417). A transaction that is already open on this connection is joined. Used for a read-modify-write of
    // the community's internal state, which a lock file guarded before (issue #561).
    runInWriteTransaction<T>(write: () => T): T {
        if (this._db.inTransaction) return write();
        try {
            this._db.exec("BEGIN IMMEDIATE");
        } catch (e) {
            // another connection kept writing for longer than this connection's busy timeout
            if (typeof (e as { code?: unknown }).code === "string" && (e as { code: string }).code.startsWith("SQLITE_BUSY"))
                throw new PKCError("ERR_COMMUNITY_STATE_LOCKED", { communityAddress: this._community.address, error: e });
            throw e;
        }
        try {
            const result = write();
            this._db.exec("COMMIT");
            return result;
        } catch (e) {
            if (this._db.inTransaction) this._db.exec("ROLLBACK");
            throw e;
        }
    }

    communityDbExists() {
        const communityDbPath = path.join(this._community._pkc.dataPath!, "communities", this._community.address);
        return fs.existsSync(communityDbPath);
    }

    // Batched under the SQLite variable cap: a cycle that updates every comment (after a migration, or a
    // settings.pages edit) passes more cids than one statement may bind (issue #351)
    markCommentsAsPublishedToPostUpdates(commentCids: string[]): void {
        if (commentCids.length === 0) return;
        this._runForEachCidBatch(
            commentCids,
            (placeholders) => `UPDATE ${TABLES.COMMENT_UPDATES} SET publishedToPostUpdatesMFS = 1 WHERE cid IN (${placeholders})`
        );
    }

    // The posts whose CommentUpdate file was written to this postUpdates bucket and acknowledged.
    // Used to audit a bucket when MFS may have lost entries.
    queryPublishedPostCidsOfBucket(bucket: number): string[] {
        return this._db
            .prepare(`SELECT cid FROM ${TABLES.COMMENT_UPDATES} WHERE postUpdatesBucket = ? AND publishedToPostUpdatesMFS = 1`)
            .pluck()
            .all(bucket) as string[];
    }

    forceUpdateOnAllComments(): void {
        this._db.prepare(`UPDATE ${TABLES.COMMENT_UPDATES} SET publishedToPostUpdatesMFS = 0`).run();
    }

    forceUpdateOnAllCommentsWithCid(commentCids: string[]): void {
        if (commentCids.length === 0) return;
        this._runForEachCidBatch(
            commentCids,
            (placeholders) => `UPDATE ${TABLES.COMMENT_UPDATES} SET publishedToPostUpdatesMFS = 0 WHERE cid IN (${placeholders})`
        );
    }

    // The write form of _forEachCidBatch: one statement per batch, in one transaction
    private _runForEachCidBatch(cids: string[], queryFor: (placeholders: string) => string): void {
        const BATCH = 4096;
        const run = this._db.transaction(() => {
            for (let start = 0; start < cids.length; start += BATCH) {
                const batch = cids.slice(start, start + BATCH);
                this._prepareCached(queryFor(new Array(batch.length).fill("?").join(","))).run(...batch);
            }
        });
        run();
    }

    // Every comment's cid and the cids of its reply pages, in rowid slices: what delete() unpins. One slice is
    // held at a time, so deleting a board of a million comments costs a slice of memory, not the board
    // (issue #389: the all-at-once array and Set ran a 4 GB heap out at 1M).
    *iterateCommentCidsAndTheirPageCids(sliceSize: number): Generator<{ cid: string; allPageCids: string[] }[]> {
        const log = this._log;
        const statement = this._db.prepare(
            `SELECT c.rowid AS rowid, c.cid AS cid, cu.replies AS replies
             FROM ${TABLES.COMMENTS} c
             LEFT JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
             WHERE c.rowid > ?
             ORDER BY c.rowid ASC
             LIMIT ?`
        );
        let afterRowid = 0;
        while (true) {
            const rows = statement.all(afterRowid, sliceSize) as { rowid: number; cid: string; replies?: string | null }[];
            if (rows.length === 0) return;
            afterRowid = rows[rows.length - 1].rowid;
            yield rows.map((row) => {
                const allPageCids: string[] = [];
                if (typeof row.replies === "string" && row.replies.length > 0) {
                    try {
                        const parsed = JSON.parse(row.replies) as Record<string, DbRepliesSortEntry>;
                        for (const sortEntry of Object.values(parsed)) {
                            if (sortEntry?.allPageCids) allPageCids.push(...sortEntry.allPageCids);
                        }
                    } catch (e) {
                        log.error(
                            `iterateCommentCidsAndTheirPageCids: Failed to parse replies JSON for comment ${row.cid} when collecting cids`,
                            e
                        );
                    }
                }
                return { cid: row.cid, allPageCids };
            });
        }
    }

    // Every post (depth 0) that survives the exclusion options, with its DB-format replies (CID refs) still attached;
    // callers resolve those with resolveRepliesCidRefsForEntries. Scoring is the page sort's job (issue #73).
    queryPosts(
        pageOptions: Omit<PageOptions, "pageSize" | "preloadedPage" | "baseTimestamp" | "firstPageSizeBytes">
    ): PageIpfs["comments"] {
        const mapper = this._pageEntryMapper(pageOptions.commentUpdateFieldsToExclude);

        const params: Record<string, string> = {};
        const postsWhereClauses = ["c.depth = 0"];
        const { clause: identityClause, params: identityParams } = this._communityIdentityClauseNamed("c", "asPosts");
        postsWhereClauses.push(identityClause);
        Object.assign(params, identityParams);
        if (pageOptions.excludeRemovedComments) postsWhereClauses.push(this._removedClause("cu"));
        if (pageOptions.excludeDeletedComments) postsWhereClauses.push(this._deletedFromUpdatesClause("cu"));
        if (pageOptions.excludeCommentPendingApproval) postsWhereClauses.push(this._pendingApprovalClause("c"));
        if (pageOptions.excludeCommentWithApprovedFalse) postsWhereClauses.push(this._approvedClause("cu"));

        const postsQueryStr = `
            SELECT ${mapper.selectList(
                (col) => `c.${col}`,
                (col) => `cu.${col}`
            )}
            FROM ${TABLES.COMMENTS} c INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
            WHERE ${postsWhereClauses.join(" AND ")}
        `;
        const rows = this._prepareCached(postsQueryStr).raw(true).all(params) as unknown[][];
        return rows.map(mapper.map);
    }

    // queryPosts plus the built-in active score: the bump time the CommentUpdate carries (max of the post's own
    // timestamp and lastReplyTimestamp), the same number the active page sort file and a client compute. Kept as one
    // entry point for "posts with their bump score" for the migration tests.
    queryPostsWithActiveScore(
        pageOptions: Omit<PageOptions, "pageSize" | "preloadedPage" | "baseTimestamp" | "firstPageSizeBytes">
    ): (PageIpfs["comments"][0] & { activeScore: number })[] {
        return this.queryPosts(pageOptions).map((post) => ({
            ...post,
            activeScore: Math.max(post.comment.timestamp, post.commentUpdate.lastReplyTimestamp ?? 0)
        }));
    }

    // Every reply (depth > 0) with a CommentUpdate in the community, or under one post, with no exclusions applied:
    // the one reply set a generation loads for its requireReplies sorts. Only foreign replies are then dropped
    // (filterRepliesForPageSort); removed, deleted, pending and disapproved replies all reach the file, which applies
    // the sort's exclusions itself (issue #407). Each comment's subtree is sliced from it (createDescendantsLookup). Lean on purpose (PageSortReplyEntry): a fixed column list mapped by hand, no
    // signature, no nested pages, no schema row parser, since a board can hold a million replies and this runs per
    // generation. A pending-approval reply is marked on its CommentUpdate the way the mod queue marks one, so a file
    // can see it; the list never reaches a page.
    queryAllRepliesForPageSort(opts: { postCid?: string; postCids?: string[] } = {}): PageSortReplyEntry[] {
        // A list of posts streams in batches under the SQLite variable cap: what a post sort with requireReplies
        // scores over, one batch of posts' subtrees at a time (issue #351)
        if (opts.postCids) {
            const entries: PageSortReplyEntry[] = [];
            const BATCH = 4096;
            for (let start = 0; start < opts.postCids.length; start += BATCH) {
                const batch = opts.postCids.slice(start, start + BATCH);
                entries.push(...this._queryRepliesForPageSort(`c.postCid IN (${batch.map(() => "?").join(",")})`, batch));
            }
            return entries;
        }
        if (opts.postCid) return this._queryRepliesForPageSort("c.postCid = ?", [opts.postCid]);
        return this._queryRepliesForPageSort("1 = 1", []);
    }

    private _queryRepliesForPageSort(scopeClause: string, params: unknown[]): PageSortReplyEntry[] {
        const whereClauses = ["c.depth > 0", scopeClause];
        const query = `
            SELECT c.cid, c.parentCid, c.postCid, c.depth, c.timestamp, c.content, c.title, c.link, c.author, c.communityPublicKey,
                c.communityName, c.nsfw, c.spoiler, c.flairs, c.pendingApproval,
                cu.upvoteCount, cu.downvoteCount, cu.replyCount, cu.childCount, cu.updatedAt, cu.lastReplyTimestamp, cu.pinned,
                cu.locked, cu.removed, cu.approved, cu.nsfw AS cuNsfw, cu.spoiler AS cuSpoiler, cu.flairs AS cuFlairs,
                json_extract(cu.edit, '$.deleted') AS editDeleted
            FROM ${TABLES.COMMENTS} c INNER JOIN ${TABLES.COMMENT_UPDATES} cu ON c.cid = cu.cid
            WHERE ${whereClauses.join(" AND ")}
        `;
        // Raw rows: better-sqlite3 building an object per row is the dominant cost at a million rows (about 4x the
        // array form on the benchmark in test/benchmarks), and the entry shape is fixed anyway.
        type Row = [
            cid: string,
            parentCid: string,
            postCid: string,
            depth: number,
            timestamp: number,
            content: string | null,
            title: string | null,
            link: string | null,
            author: string,
            communityPublicKey: string, // every stored comment has one since v52 (issue #669)
            communityName: string | null,
            nsfw: number | null,
            spoiler: number | null,
            flairs: string | null,
            pendingApproval: number | null,
            upvoteCount: number,
            downvoteCount: number,
            replyCount: number,
            childCount: number,
            updatedAt: number,
            lastReplyTimestamp: number | null,
            pinned: number | null,
            locked: number | null,
            removed: number | null,
            approved: number | null,
            cuNsfw: number | null,
            cuSpoiler: number | null,
            cuFlairs: string | null,
            editDeleted: number | null
        ];
        const rows = this._prepareCached(query)
            .raw(true)
            .all(...params) as Row[];
        const entries: PageSortReplyEntry[] = new Array(rows.length);
        for (let i = 0; i < rows.length; i++) {
            const [
                cid,
                parentCid,
                postCid,
                depth,
                timestamp,
                content,
                title,
                link,
                author,
                communityPublicKey,
                communityName,
                nsfw,
                spoiler,
                flairs,
                pendingApproval,
                upvoteCount,
                downvoteCount,
                replyCount,
                childCount,
                updatedAt,
                lastReplyTimestamp,
                pinned,
                locked,
                removed,
                approved,
                cuNsfw,
                cuSpoiler,
                cuFlairs,
                editDeleted
            ] = rows[i];
            const comment: PageSortReplyEntry["comment"] = {
                parentCid,
                postCid,
                depth,
                timestamp,
                author: JSON.parse(author),
                communityPublicKey
            };
            if (content !== null) comment.content = content;
            if (title !== null) comment.title = title;
            if (link !== null) comment.link = link;
            if (communityName !== null) comment.communityName = communityName;
            if (nsfw !== null) comment.nsfw = Boolean(nsfw);
            if (spoiler !== null) comment.spoiler = Boolean(spoiler);
            if (flairs !== null) comment.flairs = JSON.parse(flairs);
            const commentUpdate: PageSortReplyEntry["commentUpdate"] = {
                cid,
                upvoteCount,
                downvoteCount,
                replyCount,
                childCount,
                updatedAt
            };
            if (lastReplyTimestamp !== null) commentUpdate.lastReplyTimestamp = lastReplyTimestamp;
            if (pinned !== null) commentUpdate.pinned = Boolean(pinned);
            if (locked !== null) commentUpdate.locked = Boolean(locked);
            if (removed !== null) commentUpdate.removed = Boolean(removed);
            if (approved !== null) commentUpdate.approved = Boolean(approved);
            if (cuNsfw !== null) commentUpdate.nsfw = Boolean(cuNsfw);
            if (cuSpoiler !== null) commentUpdate.spoiler = Boolean(cuSpoiler);
            if (cuFlairs !== null) commentUpdate.flairs = JSON.parse(cuFlairs);
            if (editDeleted) commentUpdate.edit = { deleted: true };
            if (pendingApproval) commentUpdate.pendingApproval = true;
            entries[i] = { comment, commentUpdate };
        }
        return entries;
    }

    private _processRecordsForDbBeforeInsert<T extends Record<string, any>>(records: T[]): T[] {
        return records.map((record) => {
            const processed = { ...record };
            for (const [key, value] of remedaEntries(processed)) {
                if (isPlainObject(value) || Array.isArray(value)) (processed as any)[key] = JSON.stringify(value);
                else if (typeof value === "boolean") (processed as any)[key] = value ? 1 : 0;
            }
            return processed;
        });
    }

    private _spreadExtraProps<T extends Record<string, any>>(record: T): T {
        const extraPropsNames = ["extraProps", "commentIpfs_extraProps", "commentUpdate_extaProps"];
        extraPropsNames.forEach((extraPropName) => {
            record = { ...record, ...record[extraPropName] };
            delete record[extraPropName];
        });
        return record;
    }
}
