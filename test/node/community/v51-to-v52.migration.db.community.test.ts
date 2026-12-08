import { it, describe, beforeAll, afterAll, expect } from "vitest";
import { calculateIpfsCid as calculateIpfsHash } from "../../../dist/node/ipfs-cid.js";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import env from "../../../dist/node/version.js";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { mockRemotePKC, generateMockPost } from "../../../dist/node/test/test-util.js";
import { getPKCAddressFromPublicKeySync } from "../../../dist/node/signer/util.js";
import { _signJson } from "../../../dist/node/signer/signatures.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import { resignVerbatim } from "../../helpers/resign-verbatim.js";
import type { WirePublication } from "../../helpers/resign-verbatim.js";
import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { Comment } from "../../../dist/node/publications/comment/comment.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { CommentsTableRowInsert } from "../../../dist/node/publications/comment/types.js";
import type { CommentEditsTableRowInsert } from "../../../dist/node/publications/comment-edit/types.js";
import type { VotesTableRowInsert } from "../../../dist/node/publications/vote/types.js";
import type { CommentModerationsTableRowInsert } from "../../../dist/node/publications/comment-moderation/types.js";
import type { JsonSignature, SignerType } from "../../../dist/node/signer/types.js";
import type Database from "better-sqlite3";
import Logger from "@pkcprotocol/pkc-logger";

// DbHandler and the community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:v51-to-v52" });

// v51 -> v52 (issue #669). Some communities still held records in the format from before the community rename: a
// publication signed with a single `subplebbitAddress` instead of `communityPublicKey` / `communityName`, and with a
// signed `author.address` instead of `author.name`. Nothing reads that format any more, so a client rejects every
// page that carries such a comment, and nobody but its author could sign it again. This one migration purges them:
// every comment in the old format with everything under it, and the comment edits and comment moderations in the
// old format. It also deletes, once, every moderation whose comment is no longer stored, except the ones that act
// on the author (a ban or a flair), which outlive the comment they were issued on.
//
// The old rows are shaped like the ones found in production databases: the `subplebbitAddress` wire field is kept in
// extraProps and a domain one left no `communityPublicKey` (see docs/protocol/db-community-address-migration.md).
// Real signed records: the migration also re-verifies every stored comment and edit, and a row that fails is purged.
// Uses DbHandler directly (Node-only), cannot run under RPC.

const COMMUNITY_KEY = "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR";
type Bag = Record<string, unknown>;
// How the comment names its community on the wire
type SignedFor =
    | { legacyAddress: string } // `subplebbitAddress`: signed before the communityPublicKey/communityName fields
    | { name?: string; key?: string }; // `communityName` and/or `communityPublicKey`

// The columns a row signed that way has. The v37 migration put a legacy `subplebbitAddress` in `communityName` when it
// was a domain and in `communityPublicKey` when it was a key (see _copyTable)
const communityColumnsOf = (signedFor: SignedFor): { communityPublicKey?: string; communityName?: string } =>
    "legacyAddress" in signedFor
        ? signedFor.legacyAddress.includes(".")
            ? { communityName: signedFor.legacyAddress }
            : { communityPublicKey: signedFor.legacyAddress }
        : { communityPublicKey: signedFor.key, communityName: signedFor.name };

interface DbHandlerPrivate {
    _db: Database.Database;
    _createdTables: boolean;
}

const fakeCommunityFor = (address: string, anyComment: Comment) => ({
    address,
    _log: testLog,
    _pkc: { noData: true },
    _blocksToRm: <string[]>[],
    _mfsPathsToRemove: new Set<string>(),
    _clientsManager: anyComment._clientsManager,
    _calculateLocalMfsPathForCommentUpdate: () => "",
    _addOldPageCidsToCidsToUnpin: async () => {},
    _addAllCidsUnderPurgedCommentToBeRemoved: () => {}
});

// One community DB on the current schema, filled by the caller, then stamped as `fromVersion` and opened again: the
// start after the upgrade
const createMigratedDb = async ({
    pkc,
    address,
    fromVersion,
    fill
}: {
    pkc: PKC;
    address: string;
    fromVersion: number;
    fill: (store: Store) => Promise<void>;
}) => {
    const anyComment = <Comment>await generateMockPost({ communityAddress: COMMUNITY_KEY, pkc });
    const community = fakeCommunityFor(address, anyComment);
    const dbHandler = new DbHandler(<LocalCommunity>(<unknown>community));
    Object.assign(community, { _dbHandler: dbHandler }); // the unpin queue is a table of the community's database
    await dbHandler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
    await dbHandler.createOrMigrateTablesIfNeeded();
    const cids: Record<string, string> = {};
    const commentIpfsOf: Record<string, Bag> = {}; // the stored CommentIpfs of each comment, for a crosspost to embed
    const signers: Record<string, SignerType> = {};
    let counter = 0;

    const comment: Store["comment"] = async (label, signedFor, parentLabel, opts) => {
        const post = <Comment>await generateMockPost({ communityAddress: COMMUNITY_KEY, pkc, postProps: undefined });
        if (!post.raw.pubsubMessageToPublish) {
            await post._initCommunity();
            await post._signPublicationWithCommunityFields();
        }
        const wire = <Bag>JSON.parse(JSON.stringify(post.raw.pubsubMessageToPublish));
        delete wire.communityPublicKey;
        delete wire.communityName;
        if ("legacyAddress" in signedFor) wire.subplebbitAddress = signedFor.legacyAddress;
        else {
            if (signedFor.key) wire.communityPublicKey = signedFor.key;
            if (signedFor.name) wire.communityName = signedFor.name;
        }
        // the other mark of the old format: the author's address signed inside `author`
        if (opts?.signedAuthorAddress) wire.author = { ...(<Bag | undefined>wire.author), address: post.signer!.address };
        if (opts?.crosspostOf) wire.crosspost = { cid: cids[opts.crosspostOf], comment: commentIpfsOf[opts.crosspostOf] };
        if (opts?.extraProps) Object.assign(wire, opts.extraProps); // signed keys the schema does not know
        const parentCid = parentLabel ? cids[parentLabel] : undefined;
        const parent = parentCid ? dbHandler.queryComment(parentCid) : undefined;
        if (parentLabel && !parent) throw Error(`the parent ${parentLabel} is not stored`);
        const depth = parent ? parent.depth + 1 : 0;
        if (parent) {
            delete wire.title;
            wire.parentCid = parent.cid;
            wire.postCid = parent.postCid;
        }
        // signed over exactly these keys
        (<WirePublication>(<unknown>wire)).signature.signedPropertyNames = [];
        await resignVerbatim(<WirePublication>(<unknown>wire), post.signer!);
        const cid = await calculateIpfsHash(deterministicStringify({ ...wire, depth })!);
        cids[label] = cid;
        commentIpfsOf[label] = { ...wire, depth };
        signers[label] = post.signer!;
        const numbers = dbHandler.getNextCommentNumbers(depth);
        dbHandler.insertComments([<CommentsTableRowInsert>(<unknown>{
                cid,
                authorSignerAddress: getPKCAddressFromPublicKeySync((<{ publicKey: string }>wire.signature).publicKey),
                author: wire.author,
                content: wire.content,
                title: wire.title,
                ...communityColumnsOf(signedFor),
                timestamp: wire.timestamp,
                depth,
                postCid: parent ? parent.postCid : cid,
                parentCid: parent?.cid,
                signature: wire.signature,
                protocolVersion: wire.protocolVersion,
                ...(wire.crosspost ? { crosspost: wire.crosspost } : {}),
                ...numbers,
                insertedAt: Math.floor(Date.now() / 1000) + counter++,
                ...("legacyAddress" in signedFor || opts?.extraProps
                    ? {
                          extraProps: {
                              ...opts?.extraProps,
                              ...("legacyAddress" in signedFor ? { subplebbitAddress: signedFor.legacyAddress } : {})
                          }
                      }
                    : {})
            })]);
    };

    // An edit of the comment by its own author, signed for a community the same two ways a comment is
    const edit: Store["edit"] = async (commentLabel, signedFor) => {
        const signer = signers[commentLabel];
        const wire: Bag = {
            commentCid: cids[commentLabel],
            content: `edited ${counter}`,
            timestamp: Math.floor(Date.now() / 1000),
            protocolVersion: env.PROTOCOL_VERSION,
            ...("legacyAddress" in signedFor
                ? { subplebbitAddress: signedFor.legacyAddress }
                : {
                      ...(signedFor.key ? { communityPublicKey: signedFor.key } : {}),
                      ...(signedFor.name ? { communityName: signedFor.name } : {})
                  })
        };
        const signature = await _signJson(<JsonSignature["signedPropertyNames"]>Object.keys(wire), wire, signer, testLog);
        dbHandler.insertCommentEdits([<CommentEditsTableRowInsert>(<unknown>{
                commentCid: wire.commentCid,
                authorSignerAddress: getPKCAddressFromPublicKeySync(signer.publicKey!),
                signature,
                protocolVersion: wire.protocolVersion,
                ...communityColumnsOf(signedFor),
                timestamp: wire.timestamp,
                content: wire.content,
                isAuthorEdit: true,
                insertedAt: Math.floor(Date.now() / 1000) + counter++,
                ...("legacyAddress" in signedFor ? { extraProps: { subplebbitAddress: signedFor.legacyAddress } } : {})
            })]);
    };

    const vote: Store["vote"] = (commentLabel) => {
        dbHandler.insertVotes([<VotesTableRowInsert>(<unknown>{
                commentCid: cids[commentLabel],
                authorSignerAddress: `12D3KooWVoter${counter++}`,
                timestamp: Math.floor(Date.now() / 1000),
                vote: 1,
                protocolVersion: env.PROTOCOL_VERSION,
                insertedAt: Math.floor(Date.now() / 1000)
            })]);
    };

    // A moderation. Stored as a moderator's publication is; the migration does not verify its signature
    const insertModeration = (
        target: { commentCid: string; targetAuthorSignerAddress?: string },
        signedFor: SignedFor,
        commentModeration: Record<string, unknown>,
        author?: Bag
    ) => {
        dbHandler.insertCommentModerations([<CommentModerationsTableRowInsert>(<unknown>{
                ...target,
                author,
                signature: {
                    type: "ed25519",
                    signature: `mod-sig-${counter}`,
                    publicKey: "mod-pk",
                    signedPropertyNames: ["commentModeration"]
                },
                modSignerAddress: "12D3KooWModerator",
                protocolVersion: env.PROTOCOL_VERSION,
                ...communityColumnsOf(signedFor),
                timestamp: Math.floor(Date.now() / 1000),
                commentModeration,
                insertedAt: Math.floor(Date.now() / 1000) + counter++,
                ...("legacyAddress" in signedFor ? { extraProps: { subplebbitAddress: signedFor.legacyAddress } } : {})
            })]);
    };
    const moderate: Store["moderate"] = (commentLabel, signedFor, commentModeration, opts) => {
        const row = dbHandler.queryComment(cids[commentLabel]);
        if (!row) throw Error(`the comment ${commentLabel} is not stored`);
        insertModeration(
            { commentCid: row.cid, targetAuthorSignerAddress: row.authorSignerAddress },
            signedFor,
            commentModeration,
            opts?.signedAuthorAddress ? { address: "12D3KooWModerator" } : undefined
        );
    };
    // A moderation of a comment that is no longer stored: a purge moderation, or one issued on a comment purged later.
    // `authorOfLabel` is the author it was issued against, who has another comment that is still stored
    const moderateMissingComment: Store["moderateMissingComment"] = (missingCid, signedFor, commentModeration, authorOfLabel) => {
        const authorRow = authorOfLabel ? dbHandler.queryComment(cids[authorOfLabel]) : undefined;
        if (authorOfLabel && !authorRow) throw Error(`the comment ${authorOfLabel} is not stored`);
        insertModeration(
            { commentCid: missingCid, targetAuthorSignerAddress: authorRow?.authorSignerAddress },
            signedFor,
            commentModeration
        );
    };

    // What the community had published for the comment before the upgrade: for a post, its CommentUpdate file in a
    // postUpdates bucket, and the further pages of its replies. Every migration drops this table before anything else
    const published: Store["published"] = (commentLabel, { postUpdatesBucket, replyPageCids }) => {
        const now = Math.floor(Date.now() / 1000);
        (<DbHandlerPrivate>(<unknown>dbHandler))._db
            .prepare(
                `INSERT INTO commentUpdates (cid, upvoteCount, downvoteCount, replyCount, childCount, updatedAt, protocolVersion, signature,
                    publishedToPostUpdatesMFS, insertedAt, postUpdatesBucket, replies) VALUES (?, 0, 0, 0, 0, ?, ?, ?, 1, ?, ?, ?)`
            )
            .run(
                cids[commentLabel],
                now,
                env.PROTOCOL_VERSION,
                JSON.stringify({ type: "ed25519", signature: `cu-sig-${counter++}`, publicKey: "cu-pk", signedPropertyNames: [] }),
                now,
                postUpdatesBucket ?? null,
                replyPageCids ? JSON.stringify({ best: { commentCids: [], allPageCids: replyPageCids } }) : null
            );
    };

    await fill({ comment, edit, vote, moderate, moderateMissingComment, published });

    const priv = <DbHandlerPrivate>(<unknown>dbHandler);
    const migrate = async (version: number) => {
        priv._db.pragma(`user_version = ${version}`);
        priv._createdTables = false; // the earlier call marked the tables as created; this is the start after the upgrade
        await dbHandler.createOrMigrateTablesIfNeeded();
    };
    await migrate(fromVersion);

    const count = (table: string, where = "1 = 1", ...params: string[]) =>
        (<{ n: number }>priv._db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params)).n;
    return {
        dbHandler,
        community,
        cids,
        migrate,
        exists: (label: string) => dbHandler.queryComment(cids[label]) !== undefined,
        editsOf: (label: string) => count("commentEdits", "commentCid = ?", cids[label]),
        votesOf: (label: string) => count("votes", "commentCid = ?", cids[label]),
        moderationsOf: (label: string) => count("commentModerations", "commentCid = ?", cids[label]),
        moderationsOfCid: (cid: string) => count("commentModerations", "commentCid = ?", cid),
        banOf: (label: string) =>
            dbHandler.queryCalculatedCommentUpdate({ comment: dbHandler.queryComment(cids[label])! }).author?.community?.banExpiresAt,
        count,
        version: () => <number>priv._db.pragma("user_version", { simple: true })
    };
};

type Store = {
    comment: (
        label: string,
        signedFor: SignedFor,
        parentLabel?: string,
        opts?: { signedAuthorAddress?: boolean; crosspostOf?: string; extraProps?: Bag }
    ) => Promise<void>;
    edit: (commentLabel: string, signedFor: SignedFor) => Promise<void>;
    vote: (commentLabel: string) => void;
    moderate: (
        commentLabel: string,
        signedFor: SignedFor,
        commentModeration: Record<string, unknown>,
        opts?: { signedAuthorAddress?: boolean }
    ) => void;
    moderateMissingComment: (
        missingCid: string,
        signedFor: SignedFor,
        commentModeration: Record<string, unknown>,
        authorOfLabel?: string
    ) => void;
    published: (commentLabel: string, what: { postUpdatesBucket?: number; replyPageCids?: string[] }) => void;
};
type MigratedDb = Awaited<ReturnType<typeof createMigratedDb>>;

const NEW = { name: "board.bso", key: COMMUNITY_KEY };
const OLD = { legacyAddress: "board.bso" };
// How a row is told to be in the old format
const OLD_FORMAT = `(json_extract(extraProps, '$.subplebbitAddress') IS NOT NULL OR json_extract(author, '$.address') IS NOT NULL)`;

describeSkipIfRpc("v51 → v52 DB migration (records in the format from before the community rename, #669)", () => {
    let pkc: PKC;
    const opened: MigratedDb[] = [];
    const open = async (opts: Omit<Parameters<typeof createMigratedDb>[0], "pkc">) => {
        const db = await createMigratedDb({ pkc, ...opts });
        opened.push(db);
        return db;
    };

    beforeAll(async () => {
        pkc = await mockRemotePKC();
    });

    afterAll(async () => {
        for (const db of opened) db.dbHandler.destoryConnection();
        await pkc?.destroy();
    });

    describe("a community named board.bso upgrading from v51", () => {
        let db: MigratedDb;
        const KEPT = [
            "new-post",
            "new-reply-under-new-post",
            "new-key-only-post",
            "post-of-old-banned-author",
            "post-of-banned-author",
            "new-post-with-look-alike-extra-prop",
            "new-crosspost-of-a-new-post-with-look-alike-extra-prop"
        ];
        const PURGED = [
            "old-post",
            "old-reply-under-old-post",
            "new-reply-under-old-post",
            "new-reply-under-new-reply-under-old-post",
            "old-reply-under-new-post",
            "new-reply-under-old-reply-under-new-post",
            "old-key-post",
            "author-address-only-post",
            "old-post-that-is-crossposted",
            "new-crosspost-of-an-old-post"
        ];
        const farFuture = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 60 * 60;

        beforeAll(async () => {
            db = await open({
                address: "board.bso",
                fromVersion: 51,
                fill: async ({ comment, edit, vote, moderate, moderateMissingComment, published }) => {
                    // What stays: signed with communityPublicKey, with or without communityName
                    await comment("new-post", NEW);
                    await comment("new-reply-under-new-post", NEW, "new-post");
                    await comment("new-key-only-post", { key: COMMUNITY_KEY });
                    await comment("post-of-old-banned-author", NEW);
                    await comment("post-of-banned-author", NEW);
                    // What goes: the old format, by either of its marks
                    await comment("old-post", OLD, undefined, { signedAuthorAddress: true });
                    await comment("old-reply-under-old-post", OLD, "old-post", { signedAuthorAddress: true });
                    await comment("old-key-post", { legacyAddress: COMMUNITY_KEY }); // `subplebbitAddress` only
                    await comment("author-address-only-post", NEW, undefined, { signedAuthorAddress: true }); // `author.address` only
                    // and everything under it, in whatever format
                    await comment("new-reply-under-old-post", NEW, "old-post");
                    await comment("new-reply-under-new-reply-under-old-post", NEW, "new-reply-under-old-post");
                    // An old reply in a thread that stays takes only what is under it
                    await comment("old-reply-under-new-post", OLD, "new-post", { signedAuthorAddress: true });
                    await comment("new-reply-under-old-reply-under-new-post", NEW, "old-reply-under-new-post");
                    // A crosspost in the current format whose embedded comment has an extra prop shaped like the old fields:
                    // only the crosspost.comment chain is the record, so this one stays
                    await comment("new-post-with-look-alike-extra-prop", NEW, undefined, {
                        extraProps: {
                            metadata: { subplebbitAddress: COMMUNITY_KEY, comment: { author: { address: COMMUNITY_KEY } } }
                        }
                    });
                    await comment("new-crosspost-of-a-new-post-with-look-alike-extra-prop", NEW, undefined, {
                        crosspostOf: "new-post-with-look-alike-extra-prop"
                    });
                    // A post in the current format that embeds one in the old format: no reader can verify it either
                    await comment("old-post-that-is-crossposted", OLD, undefined, { signedAuthorAddress: true });
                    await comment("new-crosspost-of-an-old-post", NEW, undefined, { crosspostOf: "old-post-that-is-crossposted" });

                    await edit("new-post", NEW);
                    await edit("new-post", OLD);
                    await edit("old-post", OLD);
                    await edit("new-reply-under-old-post", NEW);

                    vote("new-post");
                    vote("old-post");
                    vote("new-reply-under-old-post");

                    published("new-post", { postUpdatesBucket: 86400, replyPageCids: ["QmPageOfRepliesUnderAPostThatStays"] });
                    published("old-post", { postUpdatesBucket: 604800, replyPageCids: ["QmPageOfRepliesUnderAnOldPost"] });
                    published("old-key-post", { postUpdatesBucket: 2592000 });
                    published("new-reply-under-old-post", { replyPageCids: ["QmPageOfRepliesUnderAReplyUnderAnOldPost"] });
                    published("new-crosspost-of-an-old-post", { postUpdatesBucket: 172800 });

                    // in the current format, on a comment that stays: stay
                    moderate("new-post", NEW, { pinned: true });
                    // in the old format: go, whatever they carry and whether or not their comment stays
                    moderate("new-post", OLD, { removed: true });
                    moderate("new-key-only-post", NEW, { locked: true }, { signedAuthorAddress: true });
                    moderate("post-of-old-banned-author", OLD, { author: { banExpiresAt: farFuture } });
                    moderateMissingComment(
                        "QmOldModerationOfAMissingComment",
                        OLD,
                        { author: { banExpiresAt: farFuture } },
                        "new-key-only-post"
                    );
                    // in the current format, on a comment this migration purges: go with it, unless they act on the author
                    moderate("new-crosspost-of-an-old-post", NEW, { pinned: true });
                    moderate("new-reply-under-old-post", NEW, { removed: true });
                    moderate("new-reply-under-new-reply-under-old-post", NEW, { author: { banExpiresAt: farFuture } });
                    // in the current format, on a comment that was already gone
                    moderateMissingComment("QmPurgedBefore1", NEW, { purged: true });
                    moderateMissingComment("QmPurgedBefore1", NEW, { removed: true, reason: "spam" });
                    moderateMissingComment(
                        "QmPurgedBefore2",
                        NEW,
                        { purged: true, author: { banExpiresAt: farFuture } },
                        "post-of-banned-author"
                    );
                    moderateMissingComment(
                        "QmPurgedBefore3",
                        NEW,
                        { author: { flairs: [{ text: "known spammer" }] } },
                        "post-of-banned-author"
                    );
                }
            });
        }, 300_000);

        it("DB version was bumped to the latest", () => {
            expect(db.version()).toBe(env.DB_VERSION);
            expect(env.DB_VERSION).toBeGreaterThanOrEqual(52);
        });

        for (const label of KEPT)
            it(`keeps ${label}`, () => {
                expect(db.exists(label)).toBe(true);
            });

        for (const label of PURGED)
            it(`purges ${label}`, () => {
                expect(db.exists(label)).toBe(false);
            });

        it("leaves no comment, comment edit or comment moderation in the old format", () => {
            expect(db.count("comments", OLD_FORMAT)).toBe(0);
            expect(db.count("comments")).toBe(KEPT.length);
            expect(db.count("commentEdits", OLD_FORMAT)).toBe(0);
            expect(db.count("commentModerations", OLD_FORMAT)).toBe(0);
        });

        it("leaves every comment with a communityPublicKey", () => {
            expect(db.count("comments", "communityPublicKey IS NULL")).toBe(0);
        });

        it("purges the edits and votes of a purged comment", () => {
            expect(db.editsOf("old-post")).toBe(0);
            expect(db.votesOf("old-post")).toBe(0);
            expect(db.editsOf("new-reply-under-old-post")).toBe(0);
            expect(db.votesOf("new-reply-under-old-post")).toBe(0);
        });

        it("purges an old-format edit of a comment that stays, and keeps the comment's other edits and votes", () => {
            expect(db.editsOf("new-post")).toBe(1);
            expect(db.votesOf("new-post")).toBe(1);
        });

        it("purges an old-format moderation of a comment that stays, which ends what it did", () => {
            expect(db.moderationsOf("new-post")).toBe(1);
            // the old-format removal is gone, so the post is no longer removed; the pin in the current format stays
            expect(db.dbHandler.queryCommentFlagsSetByMod(db.cids["new-post"])).toEqual({ pinned: true });
            expect(db.moderationsOf("new-key-only-post")).toBe(0);
            expect(db.dbHandler.queryCommentFlagsSetByMod(db.cids["new-key-only-post"])).toEqual({});
        });

        it("ends a ban issued through an old-format moderation, whether or not its comment is stored", () => {
            expect(db.moderationsOf("post-of-old-banned-author")).toBe(0);
            expect(db.banOf("post-of-old-banned-author")).toBeUndefined();
            expect(db.moderationsOfCid("QmOldModerationOfAMissingComment")).toBe(0);
            expect(db.banOf("new-key-only-post")).toBeUndefined();
        });

        it("deletes the moderations of a comment that is no longer stored, the purge moderation included", () => {
            expect(db.moderationsOfCid("QmPurgedBefore1")).toBe(0);
            expect(db.moderationsOf("new-reply-under-old-post")).toBe(0);
            expect(db.moderationsOf("new-crosspost-of-an-old-post")).toBe(0);
        });

        it("keeps a moderation of a comment that is no longer stored when it carries an author ban or an author flair", () => {
            expect(db.moderationsOfCid("QmPurgedBefore2")).toBe(1);
            expect(db.moderationsOfCid("QmPurgedBefore3")).toBe(1);
            expect(db.moderationsOf("new-reply-under-new-reply-under-old-post")).toBe(1);
            expect(db.banOf("post-of-banned-author")).toBeGreaterThan(Math.floor(Date.now() / 1000));
            // nothing else is left: the pin on new-post and these three
            expect(db.count("commentModerations")).toBe(4);
        });

        it("unpins the purged comments and does not ask kubo to remove their blocks one by one", () => {
            const queuedForUnpin = db.dbHandler.queryCidsQueuedForUnpin();
            for (const label of PURGED) expect(queuedForUnpin.includes(db.cids[label]), label).toBe(true);
            for (const label of KEPT) expect(queuedForUnpin.includes(db.cids[label]), label).toBe(false);
            expect(db.community._blocksToRm).toEqual([]);
        });

        it("queues the purged posts' CommentUpdate files for removal from postUpdates, and no file of a post that stays", () => {
            const queued = [...db.community._mfsPathsToRemove];
            expect(queued.filter((mfsPath) => mfsPath.endsWith(`/604800/${db.cids["old-post"]}/update`))).toHaveLength(1);
            expect(queued.filter((mfsPath) => mfsPath.endsWith(`/2592000/${db.cids["old-key-post"]}/update`))).toHaveLength(1);
            expect(queued.filter((mfsPath) => mfsPath.endsWith(`/172800/${db.cids["new-crosspost-of-an-old-post"]}/update`))).toHaveLength(
                1
            );
            expect(queued).toHaveLength(3);
        });

        it("unpins the reply pages of the purged comments at once, and those of a post that stays only after the next publish", () => {
            const dueAtOnce = db.dbHandler.queryCidsQueuedForUnpin();
            expect(dueAtOnce).toContain("QmPageOfRepliesUnderAnOldPost");
            expect(dueAtOnce).toContain("QmPageOfRepliesUnderAReplyUnderAnOldPost");
            // the rebuilt row of the post that stays names the pages generated after the migration (#671), and the
            // record readers have still names this one until the next publish
            expect(dueAtOnce).not.toContain("QmPageOfRepliesUnderAPostThatStays");
            expect(db.dbHandler.queryCidsQueuedForUnpin(undefined, { includeAwaitingPublish: true })).toContain(
                "QmPageOfRepliesUnderAPostThatStays"
            );
        });

        it("leaves the post that stays with only the reply that stays", () => {
            expect(db.count("comments", "parentCid = ?", db.cids["new-post"])).toBe(1);
            expect(db.count("comments", "postCid = ? AND depth > 0", db.cids["new-post"])).toBe(1);
        });

        it("purges nothing when the migration runs again", async () => {
            const counts = () => ({
                comments: db.count("comments"),
                edits: db.count("commentEdits"),
                votes: db.count("votes"),
                moderations: db.count("commentModerations")
            });
            const before = counts();
            await db.migrate(51);
            expect(counts()).toEqual(before);
        });
    });

    // A purge stores its moderation after the comment is gone, so these rows appear again after the upgrade. The cleanup
    // is one step of this migration, not a rule of every later one
    it("deletes the moderations of missing comments once: a database already at v52 keeps them through a later version bump", async () => {
        const db = await open({
            address: "board.bso",
            fromVersion: env.DB_VERSION,
            fill: async ({ comment, moderateMissingComment }) => {
                await comment("new-post", NEW);
                moderateMissingComment("QmPurgedAfterTheUpgrade", NEW, { purged: true });
            }
        });
        const shippedDbVersion = env.DB_VERSION;
        try {
            env.DB_VERSION = shippedDbVersion + 1;
            await db.migrate(shippedDbVersion);
            expect(db.version()).toBe(shippedDbVersion + 1);
        } finally {
            env.DB_VERSION = shippedDbVersion;
        }
        expect(db.exists("new-post")).toBe(true);
        expect(db.moderationsOfCid("QmPurgedAfterTheUpgrade")).toBe(1);
    }, 300_000);

    // No database that old is left (issue #669), and the steps that converted the pre-rename schema are gone
    it("refuses a database older than v37, and says which version to upgrade through first", async () => {
        const db = await open({
            address: "board.bso",
            fromVersion: env.DB_VERSION,
            fill: async ({ comment }) => {
                await comment("new-post", NEW);
            }
        });
        // nothing is migrated: the refusal comes before the first change, and it closes the connection as any failed
        // migration does
        await expect(db.migrate(36)).rejects.toThrow(/0\.0\.171/);
    }, 300_000);
});
