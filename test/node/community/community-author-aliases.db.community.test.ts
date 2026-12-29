import { beforeEach, afterEach, it, expect } from "vitest";
import assert from "assert";
import Logger from "@pkcprotocol/pkc-logger";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import signers from "../../fixtures/signers.js";

import type { CommentsTableRowInsert, CommunityAuthor } from "../../../dist/node/publications/comment/types.js";
import type { CommentModerationsTableRowInsert } from "../../../dist/node/publications/comment-moderation/types.js";
import type { VotesTableRowInsert } from "../../../dist/node/publications/vote/types.js";

// DbHandler and the community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:community-author-aliases" });

const PROTOCOL_VERSION = "1.0.0";
const SIGNATURE = { type: "ed25519", signature: "sig", publicKey: "pk", signedPropertyNames: [] as string[] };
// better-sqlite3's SQLite is built with the default SQLITE_MAX_VARIABLE_NUMBER
const SQLITE_MAX_VARIABLE_NUMBER = 32_766;
const FUTURE = 4_000_000_000;
const PAST = 1_600_000_000;

type Mode = "per-post" | "per-reply" | "per-author";
type AliasRowInsert = Parameters<DbHandler["insertPseudonymityAliases"]>[0][number];
type ModAuthorEdit = { banExpiresAt?: number; flairs?: { text: string }[] };

// What the test knows about every row it stored, in insertion (rowid) order: the input of the reference calculation
type StoredComment = { cid: string; authorSignerAddress: string; depth: number; timestamp: number; originalAddress?: string };
type StoredVote = { commentCid: string; vote: 1 | -1 };
type StoredModeration = { targetAuthorSignerAddress?: string; targetAuthorDomain?: string; author: ModAuthorEdit };

// queryCommunityAuthor() is what a challenge, a ban check and the mod queue read for an author (issue #767). On a
// pseudonymous board the community judges the person, not the alias: asked about an author's own key it answers for the
// key and every alias the community gave that author, asked about an alias it answers for the alias and the key behind
// it. One author can have more aliases than one SQL statement can name (one per reply on a per-reply board).
// Uses DbHandler directly (Node-only), so it cannot run under RPC.
describeSkipIfRpc("db-handler: queryCommunityAuthor joins an author's key with the aliases the community gave them", () => {
    let dbHandler: DbHandler | undefined;
    let communityAddress: string;
    let cidCounter = 0;
    let clock = 1_700_000_000;
    let storedComments: StoredComment[] = [];
    let storedVotes: StoredVote[] = [];
    let storedModerations: StoredModeration[] = [];

    const tick = (): number => ++clock;
    const db = (): DbHandler => {
        assert(dbHandler, "DbHandler not initialised");
        return dbHandler;
    };

    beforeEach(async () => {
        communityAddress = `12D3KooAuthorAliasesCommunity${Date.now()}`;
        dbHandler = new DbHandler({ _log: testLog, address: communityAddress, _pkc: { noData: true } } as never);
        await dbHandler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
        await dbHandler.createOrMigrateTablesIfNeeded();
        cidCounter = 0;
        storedComments = [];
        storedVotes = [];
        storedModerations = [];
    });

    afterEach(async () => {
        if (dbHandler) await dbHandler.destoryConnection();
        dbHandler = undefined;
    });

    function commentRow(opts: { authorSignerAddress: string; parent?: StoredComment }): CommentsTableRowInsert & StoredComment {
        const cid = `QmAuthorAliases${(cidCounter++).toString().padStart(8, "0")}`;
        const timestamp = tick();
        const depth = opts.parent ? opts.parent.depth + 1 : 0;
        return {
            cid,
            authorSignerAddress: opts.authorSignerAddress,
            author: { address: opts.authorSignerAddress },
            content: `content-${cid}`,
            title: depth === 0 ? `title-${cid}` : undefined,
            communityPublicKey: communityAddress,
            timestamp,
            depth,
            parentCid: opts.parent ? opts.parent.cid : null,
            postCid: opts.parent ? opts.parent.cid : cid,
            signature: SIGNATURE,
            protocolVersion: PROTOCOL_VERSION,
            insertedAt: timestamp
        } as CommentsTableRowInsert & StoredComment;
    }

    function aliasRow(commentCid: string, original: (typeof signers)[number], mode: Mode): AliasRowInsert {
        return {
            commentCid,
            aliasPrivateKey: `alias-private-key-${commentCid}`,
            originalAuthorPublicKey: original.publicKey,
            originalAuthorName: null,
            mode,
            insertedAt: clock
        };
    }

    // A comment the author signed with their own key
    function insertComment(opts: { authorSignerAddress: string; parent?: StoredComment }): StoredComment {
        const row = commentRow(opts);
        db().insertComments([row]);
        const stored = { cid: row.cid, authorSignerAddress: opts.authorSignerAddress, depth: row.depth, timestamp: row.timestamp };
        storedComments.push(stored);
        return stored;
    }

    // A comment the community re-signed with an alias of the author
    function insertAliasedComment(opts: {
        original: (typeof signers)[number];
        alias: string;
        mode: Mode;
        parent?: StoredComment;
    }): StoredComment {
        const stored = insertComment({ authorSignerAddress: opts.alias, parent: opts.parent });
        db().insertPseudonymityAliases([aliasRow(stored.cid, opts.original, opts.mode)]);
        stored.originalAddress = opts.original.address;
        return stored;
    }

    // Many aliased comments of one author, each under its own alias, stored in batches
    function insertManyAliasedComments(opts: {
        original: (typeof signers)[number];
        count: number;
        mode: Mode;
        parent?: StoredComment;
        aliasFor: (index: number) => string;
    }): StoredComment[] {
        const inserted: StoredComment[] = [];
        for (let start = 0; start < opts.count; start += 5_000) {
            const rows = Array.from({ length: Math.min(5_000, opts.count - start) }, (_, offset) =>
                commentRow({ authorSignerAddress: opts.aliasFor(start + offset), parent: opts.parent })
            );
            db().insertComments(rows);
            db().insertPseudonymityAliases(rows.map((row) => aliasRow(row.cid, opts.original, opts.mode)));
            for (const row of rows)
                inserted.push({
                    cid: row.cid,
                    authorSignerAddress: row.authorSignerAddress,
                    depth: row.depth,
                    timestamp: row.timestamp,
                    originalAddress: opts.original.address
                });
        }
        storedComments.push(...inserted);
        return inserted;
    }

    function insertVotes(comment: StoredComment, votes: (1 | -1)[]): void {
        const timestamp = tick();
        db().insertVotes(
            votes.map(
                (vote, i): VotesTableRowInsert => ({
                    commentCid: comment.cid,
                    authorSignerAddress: `12D3KooVoter${comment.cid}-${storedVotes.length + i}`,
                    timestamp,
                    vote,
                    protocolVersion: PROTOCOL_VERSION,
                    insertedAt: timestamp
                })
            )
        );
        for (const vote of votes) storedVotes.push({ commentCid: comment.cid, vote });
    }

    // A mod edit of an author (a ban or flairs), published on one of their comments. The community stores the signer
    // address of that comment as the target, which on a pseudonymous board is the alias.
    function moderate(
        comment: StoredComment,
        author: ModAuthorEdit,
        target: { targetAuthorSignerAddress?: string; targetAuthorDomain?: string } = {
            targetAuthorSignerAddress: comment.authorSignerAddress
        }
    ): void {
        db().insertCommentModerations([
            {
                commentCid: comment.cid,
                author: { address: "12D3KooMod" },
                signature: { ...SIGNATURE, signature: `sig-${tick()}` },
                modSignerAddress: "12D3KooMod",
                protocolVersion: PROTOCOL_VERSION,
                communityPublicKey: communityAddress,
                timestamp: tick(),
                commentModeration: { author },
                insertedAt: clock,
                ...target
            } as unknown as CommentModerationsTableRowInsert
        ]);
        storedModerations.push({ ...target, author });
    }

    // The rule, written out over the rows the test stored, independently of the SQL under test
    function expectedCommunityAuthor(address: string, domain?: string): CommunityAuthor | undefined {
        const addresses = new Set<string>([address]);
        for (const comment of storedComments) {
            if (comment.originalAddress === address) addresses.add(comment.authorSignerAddress);
            if (comment.authorSignerAddress === address && comment.originalAddress) addresses.add(comment.originalAddress);
        }

        const modEdits: Pick<CommunityAuthor, "banExpiresAt" | "flairs"> = {};
        const newestFirst = storedModerations
            .filter(
                (moderation) =>
                    (moderation.targetAuthorSignerAddress !== undefined && addresses.has(moderation.targetAuthorSignerAddress)) ||
                    (domain !== undefined && moderation.targetAuthorDomain === domain)
            )
            .reverse();
        const ban = newestFirst.find(
            (moderation) => typeof moderation.author.banExpiresAt === "number" && moderation.author.banExpiresAt > 0
        );
        const flairs = newestFirst.find((moderation) => moderation.author.flairs);
        if (ban) modEdits.banExpiresAt = ban.author.banExpiresAt;
        if (flairs) modEdits.flairs = flairs.author.flairs;

        const comments = storedComments.filter((comment) => addresses.has(comment.authorSignerAddress));
        if (comments.length === 0) return Object.keys(modEdits).length > 0 ? (modEdits as CommunityAuthor) : undefined;

        const scoreOf = (comment: StoredComment) =>
            storedVotes.filter((vote) => vote.commentCid === comment.cid).reduce((sum, vote) => sum + vote.vote, 0);
        const sum = (list: StoredComment[]) => list.reduce((total, comment) => total + scoreOf(comment), 0);
        return {
            postScore: sum(comments.filter((comment) => comment.depth === 0)),
            replyScore: sum(comments.filter((comment) => comment.depth > 0)),
            lastCommentCid: comments[comments.length - 1].cid,
            ...modEdits,
            firstCommentTimestamp: comments[0].timestamp
        };
    }

    function expectAuthorToMatchTheRule(address: string, domain?: string): void {
        expect(db().queryCommunityAuthor(address, domain), `author ${address}${domain ? ` with domain ${domain}` : ""}`).to.deep.equal(
            expectedCommunityAuthor(address, domain)
        );
    }

    it("an address the community never saw has no author record", () => {
        insertComment({ authorSignerAddress: "12D3KooSomeoneElse" });
        expect(db().queryCommunityAuthor("12D3KooStranger")).to.be.undefined;
    });

    it("an author with no aliases gets the karma of their own comments only", () => {
        const author = signers[0].address;
        const post = insertComment({ authorSignerAddress: author });
        const reply = insertComment({ authorSignerAddress: author, parent: post });
        insertVotes(post, [1, 1, -1]);
        insertVotes(reply, [1, 1]);
        const others = insertComment({ authorSignerAddress: "12D3KooSomeoneElse" });
        insertVotes(others, [1, 1, 1, 1]);

        expect(db().queryCommunityAuthor(author)).to.deep.equal({
            postScore: 1,
            replyScore: 2,
            lastCommentCid: reply.cid,
            firstCommentTimestamp: post.timestamp
        });
        expectAuthorToMatchTheRule(author);
    });

    it("an author with no comments left but a ban on record still gets the ban", () => {
        const target = insertComment({ authorSignerAddress: "12D3KooSomeoneElse" });
        moderate(target, { banExpiresAt: FUTURE }, { targetAuthorSignerAddress: "12D3KooPurgedAuthor" });
        expect(db().queryCommunityAuthor("12D3KooPurgedAuthor")).to.deep.equal({ banExpiresAt: FUTURE });
    });

    it("asked about the author's own key, the karma of every alias is added up", () => {
        const original = signers[1];
        const ownPost = insertComment({ authorSignerAddress: original.address });
        insertVotes(ownPost, [1]);
        const firstAliasPost = insertAliasedComment({ original, alias: "12D3KooAliasOne", mode: "per-post" });
        insertVotes(firstAliasPost, [1, 1]);
        const secondAliasPost = insertAliasedComment({ original, alias: "12D3KooAliasTwo", mode: "per-post" });
        insertVotes(secondAliasPost, [1, 1, 1, -1]);
        const aliasReply = insertAliasedComment({ original, alias: "12D3KooAliasTwo", mode: "per-post", parent: secondAliasPost });
        insertVotes(aliasReply, [-1, -1, -1]);

        expect(db().queryCommunityAuthor(original.address)).to.deep.equal({
            postScore: 1 + 2 + 2,
            replyScore: -3,
            lastCommentCid: aliasReply.cid,
            firstCommentTimestamp: ownPost.timestamp
        });
    });

    it("asked about an alias, the answer covers that alias and the author's own key, not the author's other aliases", () => {
        const original = signers[2];
        const ownPost = insertComment({ authorSignerAddress: original.address });
        insertVotes(ownPost, [1]);
        const firstAliasPost = insertAliasedComment({ original, alias: "12D3KooAliasOne", mode: "per-post" });
        insertVotes(firstAliasPost, [1, 1]);
        const secondAliasPost = insertAliasedComment({ original, alias: "12D3KooAliasTwo", mode: "per-post" });
        insertVotes(secondAliasPost, [1, 1, 1, 1]);

        expect(db().queryCommunityAuthor("12D3KooAliasOne")).to.deep.equal({
            postScore: 1 + 2,
            replyScore: 0,
            lastCommentCid: firstAliasPost.cid,
            firstCommentTimestamp: ownPost.timestamp
        });
    });

    it("two authors' aliases are never mixed", () => {
        const first = signers[3];
        const second = signers[4];
        const firstPost = insertAliasedComment({ original: first, alias: "12D3KooFirstAuthorAlias", mode: "per-author" });
        insertVotes(firstPost, [1, 1, 1]);
        const secondPost = insertAliasedComment({ original: second, alias: "12D3KooSecondAuthorAlias", mode: "per-author" });
        insertVotes(secondPost, [-1]);
        moderate(secondPost, { banExpiresAt: FUTURE });

        expect(db().queryCommunityAuthor(first.address)).to.deep.equal({
            postScore: 3,
            replyScore: 0,
            lastCommentCid: firstPost.cid,
            firstCommentTimestamp: firstPost.timestamp
        });
        expect(db().queryCommunityAuthor(second.address)).to.deep.equal({
            postScore: -1,
            replyScore: 0,
            lastCommentCid: secondPost.cid,
            banExpiresAt: FUTURE,
            firstCommentTimestamp: secondPost.timestamp
        });
    });

    it("a ban published on an alias's comment applies to the author's own key and to their next alias lookup", () => {
        const original = signers[5];
        const aliasPost = insertAliasedComment({ original, alias: "12D3KooBannedAlias", mode: "per-post" });
        insertAliasedComment({ original, alias: "12D3KooOtherAlias", mode: "per-post" });
        moderate(aliasPost, { banExpiresAt: FUTURE });

        // what a challenge reads for the author's next publication, which arrives signed with their own key
        expect(db().queryCommunityAuthor(original.address)?.banExpiresAt).to.equal(FUTURE);
        expect(db().queryCommunityAuthor("12D3KooBannedAlias")?.banExpiresAt).to.equal(FUTURE);
        // an alias lookup reaches the alias and the key behind it, and the ban targets neither of those here
        expect(db().queryCommunityAuthor("12D3KooOtherAlias")?.banExpiresAt).to.be.undefined;
    });

    it("a ban on the author's own key applies when any of their aliases is looked up", () => {
        const original = signers[6];
        const ownPost = insertComment({ authorSignerAddress: original.address });
        insertAliasedComment({ original, alias: "12D3KooAliasOne", mode: "per-reply", parent: ownPost });
        insertAliasedComment({ original, alias: "12D3KooAliasTwo", mode: "per-reply", parent: ownPost });
        moderate(ownPost, { banExpiresAt: FUTURE });

        for (const address of [original.address, "12D3KooAliasOne", "12D3KooAliasTwo"])
            expect(db().queryCommunityAuthor(address)?.banExpiresAt, address).to.equal(FUTURE);
    });

    it("the newest ban across the author's aliases wins, an unban lifts it, and 0 leaves it running", () => {
        const original = signers[7];
        const first = insertAliasedComment({ original, alias: "12D3KooAliasOne", mode: "per-post" });
        const second = insertAliasedComment({ original, alias: "12D3KooAliasTwo", mode: "per-post" });
        moderate(first, { banExpiresAt: FUTURE });
        moderate(second, { banExpiresAt: FUTURE + 500 });
        expect(db().queryCommunityAuthor(original.address)?.banExpiresAt).to.equal(FUTURE + 500);

        moderate(first, { banExpiresAt: 0 });
        expect(db().queryCommunityAuthor(original.address)?.banExpiresAt, "0 never touches the ban").to.equal(FUTURE + 500);

        moderate(first, { banExpiresAt: PAST });
        expect(db().queryCommunityAuthor(original.address)?.banExpiresAt).to.equal(PAST);
    });

    it("flairs a mod gave on any alias are returned with the author, the newest first", () => {
        const original = signers[0];
        const first = insertAliasedComment({ original, alias: "12D3KooAliasOne", mode: "per-post" });
        const second = insertAliasedComment({ original, alias: "12D3KooAliasTwo", mode: "per-post" });
        moderate(first, { flairs: [{ text: "older flair" }] });
        expect(db().queryCommunityAuthor(original.address)?.flairs).to.deep.equal([{ text: "older flair" }]);

        moderate(second, { flairs: [{ text: "newer flair" }] });
        moderate(first, { banExpiresAt: FUTURE });
        const author = db().queryCommunityAuthor(original.address);
        expect(author?.flairs).to.deep.equal([{ text: "newer flair" }]);
        expect(author?.banExpiresAt).to.equal(FUTURE);
    });

    it("a ban recorded against the author's domain applies with and without aliases", () => {
        const plainAuthor = signers[1];
        const aliasedAuthor = signers[2];
        const plainPost = insertComment({ authorSignerAddress: plainAuthor.address });
        const aliasPost = insertAliasedComment({ original: aliasedAuthor, alias: "12D3KooDomainAlias", mode: "per-post" });
        moderate(plainPost, { banExpiresAt: FUTURE }, { targetAuthorDomain: "plain.bso" });
        moderate(aliasPost, { banExpiresAt: FUTURE + 1 }, { targetAuthorDomain: "aliased.bso" });

        expect(db().queryCommunityAuthor(plainAuthor.address, "plain.bso")?.banExpiresAt).to.equal(FUTURE);
        expect(db().queryCommunityAuthor(aliasedAuthor.address, "aliased.bso")?.banExpiresAt).to.equal(FUTURE + 1);
        expect(db().queryCommunityAuthor("12D3KooDomainAlias", "aliased.bso")?.banExpiresAt).to.equal(FUTURE + 1);
        // a new key under a banned domain, with no comment of its own yet
        expect(db().queryCommunityAuthor("12D3KooNewKeySameDomain", "plain.bso")).to.deep.equal({ banExpiresAt: FUTURE });
        // without the domain, or with another one, the domain ban is not this author's
        expect(db().queryCommunityAuthor(plainAuthor.address)?.banExpiresAt).to.be.undefined;
        expect(db().queryCommunityAuthor(plainAuthor.address, "other.bso")?.banExpiresAt).to.be.undefined;
        expect(db().queryCommunityAuthor(aliasedAuthor.address)?.banExpiresAt).to.be.undefined;
    });

    it("an alias row whose original public key cannot be read is skipped, the alias still answers for itself", () => {
        const aliasPost = insertComment({ authorSignerAddress: "12D3KooUnreadableOriginalAlias" });
        insertVotes(aliasPost, [1, 1]);
        db().insertPseudonymityAliases([
            { ...aliasRow(aliasPost.cid, signers[0], "per-post"), originalAuthorPublicKey: "invalid-public-key" }
        ]);
        expect(db().queryCommunityAuthor("12D3KooUnreadableOriginalAlias")).to.deep.equal({
            postScore: 2,
            replyScore: 0,
            lastCommentCid: aliasPost.cid,
            firstCommentTimestamp: aliasPost.timestamp
        });
    });

    // A fixed pseudo-random board checked against the rule written out in JS, for every address on it
    it("every address on a mixed board gets the author record the rule gives", () => {
        let seed = 767;
        const random = (bound: number): number => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
            // the high bits: the low bits of this generator repeat after a few draws
            return Math.floor((seed / 2_147_483_648) * bound);
        };
        const modes: Mode[] = ["per-post", "per-reply", "per-author"];
        const originals = signers.slice(0, 6);
        const domains = ["first.bso", "second.bso"];
        const posts: StoredComment[] = [];

        for (let i = 0; i < 400; i++) {
            const original = originals[random(originals.length)];
            const parent = posts.length > 0 && random(3) > 0 ? posts[random(posts.length)] : undefined;
            const kind = random(4);
            const comment =
                kind === 0
                    ? insertComment({ authorSignerAddress: original.address, parent })
                    : insertAliasedComment({
                          original,
                          // a small pool, so some aliases are reused across comments and some are unique
                          alias: `12D3KooAlias-${original.address.slice(-6)}-${random(12)}`,
                          mode: modes[random(modes.length)],
                          parent
                      });
            if (!parent) posts.push(comment);
            if (random(2) === 0)
                insertVotes(
                    comment,
                    Array.from({ length: random(4) }, () => (random(4) === 0 ? -1 : 1))
                );
            if (random(8) === 0) moderate(comment, { banExpiresAt: [FUTURE + i, PAST + i, 0][random(3)] });
            if (random(10) === 0) moderate(comment, { flairs: [{ text: `flair-${i}` }] });
            if (random(25) === 0) moderate(comment, { banExpiresAt: FUTURE + i }, { targetAuthorDomain: domains[random(domains.length)] });
        }

        const addresses = new Set<string>(["12D3KooStranger", ...originals.map((original) => original.address)]);
        for (const comment of storedComments) addresses.add(comment.authorSignerAddress);
        expect(addresses.size).to.be.greaterThan(40);
        for (const address of addresses) {
            expectAuthorToMatchTheRule(address);
            for (const domain of domains) expectAuthorToMatchTheRule(address, domain);
        }
    });

    for (const { mode, description } of [
        { mode: "per-reply" as const, description: "replies on a per-reply board, each under its own alias" },
        { mode: "per-post" as const, description: "posts on a per-post board, each under its own alias" }
    ])
        it(`an author with ${SQLITE_MAX_VARIABLE_NUMBER + 1} ${description} can still be looked up (issue #767)`, () => {
            const original = signers[0];
            const aliasCount = SQLITE_MAX_VARIABLE_NUMBER + 1;
            const thread = mode === "per-reply" ? insertComment({ authorSignerAddress: "12D3KooThreadOwner" }) : undefined;
            const aliased = insertManyAliasedComments({
                original,
                count: aliasCount,
                mode,
                parent: thread,
                aliasFor: (i) => `12D3KooManyAliases${i}`
            });
            // one upvote on every 100th comment, a ban on an early alias and flairs on a late one
            for (let i = 0; i < aliasCount; i += 100) insertVotes(aliased[i], [1]);
            const upvoted = Math.ceil(aliasCount / 100);
            moderate(aliased[10], { banExpiresAt: FUTURE });
            moderate(aliased[aliasCount - 5], { flairs: [{ text: "late flair" }] });

            // what a challenge reads when this author's next publication arrives, signed with their own key
            expect(db().queryCommunityAuthor(original.address)).to.deep.equal({
                postScore: mode === "per-post" ? upvoted : 0,
                replyScore: mode === "per-reply" ? upvoted : 0,
                lastCommentCid: aliased[aliasCount - 1].cid,
                banExpiresAt: FUTURE,
                flairs: [{ text: "late flair" }],
                firstCommentTimestamp: aliased[0].timestamp
            });
            // and what the mod queue reads for one of the author's comments, by its alias
            expect(db().queryCommunityAuthor(aliased[0].authorSignerAddress)).to.deep.equal({
                postScore: mode === "per-post" ? 1 : 0,
                replyScore: mode === "per-reply" ? 1 : 0,
                lastCommentCid: aliased[0].cid,
                firstCommentTimestamp: aliased[0].timestamp
            });
        });

    it(`a ban on the author's own key reaches a lookup by key when the author has ${SQLITE_MAX_VARIABLE_NUMBER + 1} aliases (issue #767)`, () => {
        const original = signers[1];
        const thread = insertComment({ authorSignerAddress: original.address });
        const aliased = insertManyAliasedComments({
            original,
            count: SQLITE_MAX_VARIABLE_NUMBER + 1,
            mode: "per-reply",
            parent: thread,
            aliasFor: (i) => `12D3KooManyAliases${i}`
        });
        moderate(thread, { banExpiresAt: FUTURE });

        expect(db().queryCommunityAuthor(original.address)?.banExpiresAt).to.equal(FUTURE);
        expect(db().queryCommunityAuthor(aliased[aliased.length - 1].authorSignerAddress)?.banExpiresAt).to.equal(FUTURE);
    });
});
