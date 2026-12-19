import { afterEach, beforeEach, expect, it } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";

// The SQLite connection and its query plans are local to the host and unavailable over RPC.
describeSkipIfRpc("community publication lookups", () => {
    let handler: DbHandler;
    let selects: string[];
    beforeEach(async () => {
        selects = [];
        handler = new DbHandler({
            address: "12D3KooPublicationIndexes",
            _pkc: { noData: true },
            _log: Logger({ namespace: "pkc-js:test:publication-indexes" })
        } as unknown as LocalCommunity);
        await handler.initDbIfNeeded({
            filename: ":memory:",
            fileMustExist: false,
            verbose: (sql: unknown) => {
                if (typeof sql === "string" && /^\s*SELECT/i.test(sql)) selects.push(sql);
            }
        });
        await handler.createOrMigrateTablesIfNeeded();
        selects.length = 0;
    });
    afterEach(() => handler.destoryConnection());

    it("uses indexes for both signature forms, numbering, the pending queue and both moderation targets", () => {
        // Plan the expanded SQL SQLite actually ran. A changed expression or partial-index predicate can
        // silently turn an indexed lookup into a full scan even when the index is still present.
        const planFor = (run: () => unknown, expectedQueries = 1) => {
            selects.length = 0;
            run();
            expect(selects).toHaveLength(expectedQueries);
            return selects
                .flatMap((sql) =>
                    handler._db
                        .prepare<[], { detail: string }>("EXPLAIN QUERY PLAN " + sql)
                        .all()
                        .map(({ detail }) => detail)
                )
                .join(" ");
        };
        for (const lookup of [
            () => handler.hasCommentWithSignatureEncoded("missing"),
            () => handler.queryCommentBySignatureEncoded("missing")
        ]) {
            const plan = planFor(lookup);
            expect(plan).toContain("idx_comments_signature");
            expect(plan).toContain("idx_comments_originalCommentSignatureEncoded");
        }
        const numbering = planFor(() => handler.getNextCommentNumbers(0), 2);
        expect(numbering).toContain("idx_comments_number");
        expect(numbering).toContain("idx_comments_postNumber");
        expect(planFor(() => handler.removeOldestPendingCommentIfWeHitMaxPendingCount(500))).toContain("idx_comments_pendingApproval");
        const moderation = planFor(() => handler.queryAuthorModEdits({ authorSignerAddresses: ["author"], authorDomain: "example.bso" }));
        expect(moderation).toContain("idx_commentModerations_targetAuthorSignerAddress");
        expect(moderation).toContain("idx_commentModerations_targetAuthorDomain");
    });

    it("adds the indexes to an existing database and keeps the earliest duplicate across signature forms", async () => {
        const db = handler._db;
        const version = handler.getDbVersion();
        db.exec(`
            DROP INDEX idx_comments_signature;
            DROP INDEX idx_comments_originalCommentSignatureEncoded;
            INSERT INTO comments (cid, postCid, authorSignerAddress, timestamp, signature, originalCommentSignatureEncoded,
                                  depth, protocolVersion, insertedAt) VALUES
            ('old', 'old', 'author', 1, '{"signature":"alias"}', 'shared', 0, '1.0.0', 1),
            ('later', 'later', 'author', 2, '{"signature":"shared"}', NULL, 0, '1.0.0', 2),
            ('broken', 'broken', 'author', 3, '{bad json', NULL, 0, '1.0.0', 3)
        `);
        // Run the same open-time path on the populated database without bumping its schema version.
        await handler._createOrMigrateTablesIfNeeded();
        expect(handler.getDbVersion()).toBe(version);
        const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'comments'").pluck().all();
        expect(indexes).toContain("idx_comments_signature");
        expect(indexes).toContain("idx_comments_originalCommentSignatureEncoded");
        expect(handler.queryCommentBySignatureEncoded("shared")?.cid).toBe("old");
        expect(handler.hasCommentWithSignatureEncoded("missing")).toBe(false);
        expect(db.pragma("quick_check", { simple: true })).toBe("ok");
    });

    it("finds either signature, ignores pending numbers and assigns numbers on approval", () => {
        const db = handler._db;
        db.exec(`
            INSERT INTO comments (cid, postCid, authorSignerAddress, timestamp, signature, originalCommentSignatureEncoded,
                                  depth, pendingApproval, number, postNumber, protocolVersion, insertedAt) VALUES
            ('post', 'post', 'author', 1, '{"signature":"alias"}', 'original', 0, NULL, 5, 3, '1.0.0', 1),
            ('reply', 'post', 'author', 2, '{"signature":"reply"}', NULL, 1, 0, 6, NULL, '1.0.0', 2),
            ('pending', 'pending', 'author', 3, '{"signature":"pending"}', NULL, 0, 1, 99, 88, '1.0.0', 3),
            ('new', 'new', 'author', 4, '{"signature":"new"}', NULL, 0, 1, NULL, NULL, '1.0.0', 4)
        `);
        for (const signature of ["alias", "original"]) {
            expect(handler.hasCommentWithSignatureEncoded(signature)).toBe(true);
            expect(handler.queryCommentBySignatureEncoded(signature)?.cid).toBe("post");
        }
        expect(handler.hasCommentWithSignatureEncoded("absent")).toBe(false);
        expect(handler.getNextCommentNumbers(1)).toEqual({ number: 7 });
        expect(handler.approvePendingComment({ cid: "new" })).toEqual({ number: 7, postNumber: 4 });
        expect(handler.getNextCommentNumbers(0)).toEqual({ number: 8, postNumber: 5 });
    });
});
