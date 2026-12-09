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
const testLog = Logger({ namespace: "pkc-js:test:v49-to-v50" });

// v49 -> v50 (issue #636). `x.bso` used to be an alias of the ENS name `x.eth`, and a community named `x.bso` kept
// publishing the comments its authors had signed for `x.eth`. The two are different names now: a comment signed for
// `x.eth` does not belong to `x.bso`, a client rejects any page that carries it, and nothing can re-sign it. So this
// one migration purges them, once: every comment whose signed community name ends in `.eth` and is not the
// community's own name, with everything under it, and the comment edits and comment moderations signed that way.
// Purging the moderations ends the author bans they carried, which no other purge does.
//
// The rows that go are shaped like the ones found in real `.bso` community databases: the old comments carry the
// `subplebbitAddress` wire field from before the community rename and no `communityPublicKey`. The v52 step of the
// same migration purges every row in that format whatever it was signed for (issue #669, see the v51 -> v52 test), so
// the rows this test expects to stay are all in the current format.
// Real signed records: the migration also re-verifies every stored comment and edit, and a row that fails is purged.
// Uses DbHandler directly (Node-only), cannot run under RPC.

const COMMUNITY_KEY = "12D3KooWN5rLmRJ8fWMwTtkDN7w2RgPPGRM4mtWTnfbjpi1Sh7zR";
type Bag = Record<string, unknown>;
// How the comment names its community on the wire
type SignedFor =
    | { legacyAddress: string } // `subplebbitAddress`, no key: signed before the communityPublicKey/communityName fields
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
    const signers: Record<string, SignerType> = {};
    let counter = 0;

    const comment: Store["comment"] = async (label, signedFor, parentLabel) => {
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
                ...numbers,
                insertedAt: Math.floor(Date.now() / 1000) + counter++,
                ...("legacyAddress" in signedFor ? { extraProps: { subplebbitAddress: signedFor.legacyAddress } } : {})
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

    // A moderation of the comment. Stored as a moderator's publication is; the migration does not verify its signature
    const moderate: Store["moderate"] = (commentLabel, signedFor, commentModeration) => {
        const row = dbHandler.queryComment(cids[commentLabel]);
        if (!row) throw Error(`the comment ${commentLabel} is not stored`);
        dbHandler.insertCommentModerations([<CommentModerationsTableRowInsert>(<unknown>{
                commentCid: row.cid,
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
                targetAuthorSignerAddress: row.authorSignerAddress,
                ...("legacyAddress" in signedFor ? { extraProps: { subplebbitAddress: signedFor.legacyAddress } } : {})
            })]);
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

    await fill({ comment, edit, vote, moderate, published });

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
        count,
        version: () => <number>priv._db.pragma("user_version", { simple: true })
    };
};

type Store = {
    comment: (label: string, signedFor: SignedFor, parentLabel?: string) => Promise<void>;
    edit: (commentLabel: string, signedFor: SignedFor) => Promise<void>;
    vote: (commentLabel: string) => void;
    moderate: (commentLabel: string, signedFor: SignedFor, commentModeration: Record<string, unknown>) => void;
    published: (commentLabel: string, what: { postUpdatesBucket?: number; replyPageCids?: string[] }) => void;
};
type MigratedDb = Awaited<ReturnType<typeof createMigratedDb>>;

describeSkipIfRpc("v49 → v50 DB migration (comments signed for the .eth spelling of a .bso community, #636)", () => {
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

    describe("a community named board.bso upgrading from v49", () => {
        let db: MigratedDb;
        const KEPT = ["bso-second-post", "bso-keyed-post", "bso-reply-under-kept", "key-only-post", "renamed-from-post", "sol-post"];
        const PURGED = [
            "eth-legacy-post",
            "eth-legacy-reply-under-eth",
            "bso-reply-under-eth",
            "bso-reply-under-bso-reply-under-eth",
            "eth-legacy-reply-under-kept",
            "eth-named-post",
            "eth-named-keyed-post",
            "other-eth-post",
            "eth-uppercase-post"
        ];

        beforeAll(async () => {
            db = await open({
                address: "board.bso",
                fromVersion: 49,
                fill: async ({ comment, edit, vote, moderate, published }) => {
                    // What stays
                    await comment("bso-second-post", { name: "board.bso", key: COMMUNITY_KEY });
                    await comment("bso-keyed-post", { name: "board.bso", key: COMMUNITY_KEY });
                    await comment("bso-reply-under-kept", { name: "board.bso", key: COMMUNITY_KEY }, "bso-keyed-post");
                    await comment("key-only-post", { key: COMMUNITY_KEY });
                    // Signed for a name the community had before a rename: hidden from pages, never purged
                    await comment("renamed-from-post", { name: "old-board.bso", key: COMMUNITY_KEY });
                    await comment("sol-post", { name: "board.sol", key: COMMUNITY_KEY });
                    // What goes: signed for `.eth`, in every form it can take
                    await comment("eth-legacy-post", { legacyAddress: "board.eth" });
                    await comment("eth-legacy-reply-under-eth", { legacyAddress: "board.eth" }, "eth-legacy-post");
                    await comment("eth-named-post", { name: "board.eth" });
                    await comment("eth-named-keyed-post", { name: "board.eth", key: COMMUNITY_KEY });
                    await comment("other-eth-post", { legacyAddress: "another-board.eth" });
                    await comment("eth-uppercase-post", { legacyAddress: "Board.ETH" });
                    // and everything under it, however it is signed
                    await comment("bso-reply-under-eth", { name: "board.bso", key: COMMUNITY_KEY }, "eth-legacy-post");
                    await comment("bso-reply-under-bso-reply-under-eth", { name: "board.bso", key: COMMUNITY_KEY }, "bso-reply-under-eth");
                    // An `.eth` reply in a thread that stays
                    await comment("eth-legacy-reply-under-kept", { legacyAddress: "board.eth" }, "bso-keyed-post");

                    await edit("bso-keyed-post", { name: "board.bso", key: COMMUNITY_KEY });
                    await edit("bso-second-post", { name: "board.bso", key: COMMUNITY_KEY });
                    await edit("bso-second-post", { legacyAddress: "board.eth" });
                    await edit("bso-keyed-post", { name: "board.eth" });
                    await edit("eth-legacy-post", { legacyAddress: "board.eth" });
                    await edit("bso-reply-under-eth", { name: "board.bso", key: COMMUNITY_KEY });

                    vote("bso-keyed-post");
                    vote("eth-legacy-post");
                    vote("bso-reply-under-eth");

                    published("bso-keyed-post", { postUpdatesBucket: 86400, replyPageCids: ["QmPageOfRepliesUnderAPostThatStays"] });
                    published("eth-legacy-post", { postUpdatesBucket: 604800, replyPageCids: ["QmPageOfRepliesUnderAnEthPost"] });
                    published("eth-named-post", { postUpdatesBucket: 2592000 });
                    published("bso-reply-under-eth", { replyPageCids: ["QmPageOfRepliesUnderAReplyUnderAnEthPost"] });

                    const farFuture = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 60 * 60;
                    // signed for .bso: stay, the ban with them
                    moderate("bso-keyed-post", { name: "board.bso", key: COMMUNITY_KEY }, { pinned: true });
                    moderate("bso-second-post", { name: "board.bso", key: COMMUNITY_KEY }, { author: { banExpiresAt: farFuture } });
                    // signed for .eth: go, whatever they carry and whether or not their comment stays
                    moderate("bso-keyed-post", { legacyAddress: "board.eth" }, { removed: true });
                    moderate("key-only-post", { legacyAddress: "board.eth" }, { author: { banExpiresAt: farFuture } });
                    moderate("eth-legacy-post", { legacyAddress: "board.eth" }, { author: { banExpiresAt: farFuture } });
                    moderate("eth-named-post", { name: "board.eth" }, { removed: true });
                }
            });
        }, 300_000);

        it("DB version was bumped to the latest", () => {
            expect(db.version()).toBe(env.DB_VERSION);
            expect(env.DB_VERSION).toBeGreaterThanOrEqual(50);
        });

        for (const label of KEPT)
            it(`keeps ${label}`, () => {
                expect(db.exists(label)).toBe(true);
            });

        for (const label of PURGED)
            it(`purges ${label}`, () => {
                expect(db.exists(label)).toBe(false);
            });

        it("leaves no comment row behind that is signed for a .eth name", () => {
            expect(db.count("comments", "lower(communityName) LIKE '%.eth'")).toBe(0);
            expect(db.count("comments")).toBe(KEPT.length);
        });

        it("purges the edits and votes of a purged comment", () => {
            expect(db.editsOf("eth-legacy-post")).toBe(0);
            expect(db.votesOf("eth-legacy-post")).toBe(0);
            expect(db.editsOf("bso-reply-under-eth")).toBe(0);
            expect(db.votesOf("bso-reply-under-eth")).toBe(0);
        });

        it("purges an edit signed for .eth even when its comment stays, and keeps the comment's other edits and votes", () => {
            expect(db.count("commentEdits", "lower(communityName) LIKE '%.eth'")).toBe(0);
            expect(db.editsOf("bso-keyed-post")).toBe(1);
            expect(db.editsOf("bso-second-post")).toBe(1);
            expect(db.votesOf("bso-keyed-post")).toBe(1);
        });

        it("purges every moderation signed for .eth, a ban included, and keeps the ones signed for the community's name", () => {
            expect(db.count("commentModerations", "lower(communityName) LIKE '%.eth'")).toBe(0);
            expect(db.count("commentModerations")).toBe(2);
            expect(db.moderationsOf("bso-keyed-post")).toBe(1);
            expect(db.moderationsOf("bso-second-post")).toBe(1);
            expect(db.moderationsOf("key-only-post")).toBe(0);
            // the removal signed for .eth is gone, so the post is no longer removed; the pin signed for .bso stays
            expect(db.dbHandler.queryCommentFlagsSetByMod(db.cids["bso-keyed-post"])).toEqual({ pinned: true });
        });

        it("ends the ban issued through a moderation signed for .eth and keeps the one signed for the community's name", () => {
            const banOf = (label: string) => {
                const row = db.dbHandler.queryComment(db.cids[label])!;
                return db.dbHandler.queryCalculatedCommentUpdate({ comment: row }).author?.community?.banExpiresAt;
            };
            expect(banOf("key-only-post")).toBeUndefined();
            expect(banOf("bso-second-post")).toBeGreaterThan(Math.floor(Date.now() / 1000));
        });

        // Kubo checks a block against every pin before it removes it: about two seconds a block on a node with 65,000
        // pins, so force-removing the blocks of 900 purged comments held one board's first publish cycle for 34
        // minutes. Unpinned, they are reclaimed by the node's next garbage collection at no such cost.
        it("unpins the purged comments and does not ask kubo to remove their blocks one by one", () => {
            const queuedForUnpin = db.dbHandler.queryCidsQueuedForUnpin();
            for (const label of PURGED) expect(queuedForUnpin.includes(db.cids[label]), label).toBe(true);
            for (const label of KEPT) expect(queuedForUnpin.includes(db.cids[label]), label).toBe(false);
            expect(db.community._blocksToRm).toEqual([]);
        });

        // The record a community publishes points at its postUpdates folder, so a purged post whose file stayed there
        // would keep being served to anyone holding its cid. The migration drops the commentUpdates table, which is
        // what says where each file is, before the purge runs
        it("queues the purged posts' CommentUpdate files for removal from postUpdates, and no file of a post that stays", () => {
            const queued = [...db.community._mfsPathsToRemove];
            expect(queued.filter((mfsPath) => mfsPath.endsWith(`/604800/${db.cids["eth-legacy-post"]}/update`))).toHaveLength(1);
            expect(queued.filter((mfsPath) => mfsPath.endsWith(`/2592000/${db.cids["eth-named-post"]}/update`))).toHaveLength(1);
            expect(queued).toHaveLength(2);
        });

        it("unpins the reply pages of the purged comments, and those the rebuilt rows of a post that stays no longer name", () => {
            // the page of the post that stays waits for the next publish, the record readers have still names it
            const queuedForUnpin = db.dbHandler.queryCidsQueuedForUnpin(undefined, { includeAwaitingPublish: true });
            expect(queuedForUnpin).toContain("QmPageOfRepliesUnderAnEthPost");
            expect(queuedForUnpin).toContain("QmPageOfRepliesUnderAReplyUnderAnEthPost");
            // queued as well since #671, for another reason: the migration rebuilds every CommentUpdate row, and the
            // rebuilt row of the post that stays names the pages generated after it
            expect(queuedForUnpin).toContain("QmPageOfRepliesUnderAPostThatStays");
        });

        it("leaves the post that stays with only the reply that stays", () => {
            // replyCount and childCount are counted from these rows on the next update
            expect(db.count("comments", "parentCid = ?", db.cids["bso-keyed-post"])).toBe(1);
            expect(db.count("comments", "postCid = ? AND depth > 0", db.cids["bso-keyed-post"])).toBe(1);
        });

        it("purges nothing when the migration runs again", async () => {
            const counts = () => ({
                comments: db.count("comments"),
                edits: db.count("commentEdits"),
                votes: db.count("votes"),
                moderations: db.count("commentModerations")
            });
            const before = counts();
            await db.migrate(49);
            expect(counts()).toEqual(before);
        });
    });

    it("purges nothing in a community that is itself named with .eth", async () => {
        const db = await open({
            address: "board.eth",
            fromVersion: 49,
            fill: async ({ comment, edit, moderate }) => {
                await comment("own-post", { name: "board.eth", key: COMMUNITY_KEY });
                await comment("own-named-post", { name: "board.eth", key: COMMUNITY_KEY });
                await comment("own-reply", { name: "board.eth", key: COMMUNITY_KEY }, "own-post");
                await edit("own-post", { name: "board.eth", key: COMMUNITY_KEY });
                moderate("own-post", { name: "board.eth", key: COMMUNITY_KEY }, { pinned: true });
            }
        });
        expect(db.exists("own-post")).toBe(true);
        expect(db.exists("own-named-post")).toBe(true);
        expect(db.exists("own-reply")).toBe(true);
        expect(db.editsOf("own-post")).toBe(1);
        expect(db.moderationsOf("own-post")).toBe(1);
    }, 300_000);

    it("purges the .eth comments of a community that has no name", async () => {
        const db = await open({
            address: COMMUNITY_KEY,
            fromVersion: 49,
            fill: async ({ comment }) => {
                await comment("keyed-post", { key: COMMUNITY_KEY });
                await comment("eth-legacy-post", { legacyAddress: "board.eth" });
            }
        });
        expect(db.exists("keyed-post")).toBe(true);
        expect(db.exists("eth-legacy-post")).toBe(false);
    }, 300_000);

    // Opened at v50 and migrated to a later version: the migration body runs, and the purge in it must not
    it("is a one-time step: a database already at v50 keeps a comment signed for .eth through a later version bump", async () => {
        const db = await open({
            address: "board.bso",
            fromVersion: 50,
            fill: async ({ comment, edit, moderate }) => {
                await comment("eth-keyed-post", { name: "board.eth", key: COMMUNITY_KEY });
                await comment("bso-keyed-post", { name: "board.bso", key: COMMUNITY_KEY });
                await edit("bso-keyed-post", { name: "board.eth", key: COMMUNITY_KEY });
                moderate("bso-keyed-post", { name: "board.eth", key: COMMUNITY_KEY }, { pinned: true });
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
        expect(db.exists("eth-keyed-post")).toBe(true);
        expect(db.editsOf("bso-keyed-post")).toBe(1);
        expect(db.moderationsOf("bso-keyed-post")).toBe(1);
    }, 300_000);
});
