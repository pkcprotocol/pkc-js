import { it, beforeEach, afterEach } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { JsonSignature } from "../../../dist/node/signer/types.js";
import type { CommentsTableRowInsert } from "../../../dist/node/publications/comment/types.js";
import type { CommentEditsTableRowInsert } from "../../../dist/node/publications/comment-edit/types.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";

// Issue #652: every DB_VERSION bump runs the duplicate-signature sweep. It used a correlated subquery over an
// unindexed json_extract, so its cost grew with the square of the table: a 56,892-comment community took 986 s for the
// comments table alone, with the whole process (every other community, the RPC server) frozen meanwhile.
// A single pass over N rows takes well under a second, so the bound below is generous and still far below what the
// quadratic query needs at this size.

const testLog = Logger({ namespace: "pkc-js:test:duplicate-signature-sweep-scale" });

const ROW_COUNT = 50_000;
const SWEEP_TIME_LIMIT_MS = 10_000;

// DbHandler only touches these members of the community in this test; a purged comment's cid is queued for unpin in the database
function createFakeCommunity(address: string) {
    return {
        address,
        _pkc: { noData: true },
        _log: testLog,
        _clientsManager: {},
        _blocksToRm: [] as string[],
        _mfsPathsToRemove: new Set<string>(),
        _calculateLocalMfsPathForCommentUpdate: () => "",
        async _addOldPageCidsToCidsToUnpin() {}
    };
}

const makeSignature = (signatureValue: string): JsonSignature => ({
    type: "ed25519",
    signature: signatureValue,
    publicKey: `pk-${signatureValue}`,
    signedPropertyNames: []
});

// Skipped under RPC: the suite builds a DbHandler on an in-memory SQLite database and calls its private migration
// sweep directly; the RPC client has no DbHandler, so there is nothing to exercise over RPC
describeSkipIfRpc("db-handler duplicate signature purge at scale (issue #652)", function () {
    let dbHandler: DbHandler | undefined;
    let communityAddress: string;
    let community: ReturnType<typeof createFakeCommunity>;

    beforeEach(async () => {
        communityAddress = `test-sub-${Date.now()}-${Math.random()}`;
        community = createFakeCommunity(communityAddress);
        dbHandler = new DbHandler(community as unknown as LocalCommunity);
        Object.assign(community, { _dbHandler: dbHandler }); // the unpin queue is a table of the community's database
        await dbHandler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
        await dbHandler.createOrMigrateTablesIfNeeded();
    });

    afterEach(() => {
        dbHandler?.destoryConnection();
        dbHandler = undefined;
    });

    const commentRow = (index: number, signatureValue: string): CommentsTableRowInsert => {
        const cid = `QmScale${index.toString().padStart(8, "0")}`;
        const authorSignerAddress = `12D3KooAuthor${index}`;
        const timestamp = 1_700_000_000 + index;
        return {
            cid,
            authorSignerAddress,
            author: { displayName: authorSignerAddress },
            link: null,
            linkWidth: null,
            linkHeight: null,
            thumbnailUrl: null,
            thumbnailUrlWidth: null,
            thumbnailUrlHeight: null,
            parentCid: null,
            postCid: cid,
            previousCid: null,
            communityPublicKey: communityAddress,
            content: `content-${index}`,
            timestamp,
            signature: makeSignature(signatureValue),
            title: `title-${index}`,
            depth: 0,
            linkHtmlTagName: null,
            flairs: null,
            spoiler: false,
            pendingApproval: false,
            nsfw: false,
            extraProps: null,
            protocolVersion: "1.0.0",
            insertedAt: timestamp
        };
    };

    const editRow = (commentCid: string, index: number, signatureValue: string): CommentEditsTableRowInsert => {
        const timestamp = 1_700_000_000 + index;
        return {
            commentCid,
            authorSignerAddress: `12D3KooEdit${index}`,
            author: {},
            signature: makeSignature(signatureValue),
            protocolVersion: "1.0.0",
            communityPublicKey: communityAddress,
            timestamp,
            content: `edit-${index}`,
            reason: null,
            deleted: false,
            flairs: null,
            spoiler: false,
            nsfw: false,
            isAuthorEdit: true,
            insertedAt: timestamp,
            extraProps: null
        };
    };

    const countRows = (tableName: string): number => {
        const db = (dbHandler as unknown as { _db: { prepare: (sql: string) => { get: () => { n: number } } } })._db;
        return db.prepare(`SELECT COUNT(*) AS n FROM ${tableName}`).get().n;
    };

    const editContentsThatRemain = (contents: string[]): string[] => {
        const db = (dbHandler as unknown as { _db: { prepare: (sql: string) => { all: (...params: string[]) => { content: string }[] } } })
            ._db;
        const placeholders = contents.map(() => "?").join(", ");
        return db
            .prepare(`SELECT content FROM commentEdits WHERE content IN (${placeholders})`)
            .all(...contents)
            .map((row) => row.content);
    };

    it(`sweeps ${ROW_COUNT} comments and ${ROW_COUNT} comment edits in under ${SWEEP_TIME_LIMIT_MS / 1000}s, keeping the lowest rowid of each signature`, async () => {
        // Distinct signatures, except three later rows that repeat an earlier one: the first row, one in the middle,
        // and the last row's own predecessor. The duplicates must go and their originals must stay
        const duplicateOf = new Map<number, number>([
            [ROW_COUNT - 1, 0],
            [ROW_COUNT / 2 + 1, ROW_COUNT / 2],
            [ROW_COUNT - 2, ROW_COUNT - 3]
        ]);
        const signatureFor = (index: number) => `sig-${duplicateOf.get(index) ?? index}`;

        const comments = Array.from({ length: ROW_COUNT }, (_, index) => commentRow(index, signatureFor(index)));
        dbHandler!.insertComments(comments);
        // All edits target comment 1, which no purge touches, so only the edits' own duplicates leave that table
        dbHandler!.insertCommentEdits(comments.map((_, index) => editRow(comments[1].cid, index, `edit-${signatureFor(index)}`)));
        expect(countRows("comments")).to.equal(ROW_COUNT);
        expect(countRows("commentEdits")).to.equal(ROW_COUNT);

        const purge = (dbHandler as unknown as { _purgePublicationTablesWithDuplicateSignatures: () => Promise<void> })
            ._purgePublicationTablesWithDuplicateSignatures;
        const startedAt = performance.now();
        await purge.call(dbHandler);
        const elapsedMs = performance.now() - startedAt;

        const duplicateCids = [...duplicateOf.keys()].map((index) => comments[index].cid);
        expect(dbHandler!.queryCidsQueuedForUnpin()).to.have.members(duplicateCids);
        expect(countRows("comments")).to.equal(ROW_COUNT - duplicateOf.size);
        expect(countRows("commentEdits")).to.equal(ROW_COUNT - duplicateOf.size);
        // Each edit's content names its row, so this tells the original of each duplicate pair from its later copy
        const originalEditContents = [...duplicateOf.values()].map((index) => `edit-${index}`);
        const duplicateEditContents = [...duplicateOf.keys()].map((index) => `edit-${index}`);
        expect(editContentsThatRemain(originalEditContents)).to.have.members(originalEditContents);
        expect(editContentsThatRemain(duplicateEditContents)).to.deep.equal([]);
        expect(elapsedMs, `duplicate-signature sweep took ${Math.round(elapsedMs)} ms`).to.be.below(SWEEP_TIME_LIMIT_MS);
    });
});
