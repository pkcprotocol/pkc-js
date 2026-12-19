// The pin-set invariant (issue #671): every block a community pins in Kubo is either referenced by
// what its database holds, or recorded there as waiting to be unpinned. A pin that is neither can
// never be unpinned by anything, and Kubo's GC never collects a pinned block, so it stays on disk
// for good. A production repo held 1,489,656 such pins (3.68 GB) out of 1,569,782.
//
// Each scenario runs a community whose every page goes to its own block (nothing fits the preload
// budget), records every cid the node was asked to pin, stops the community, and then checks each
// recorded cid that is still pinned against what the stopped community's database names.

import { beforeAll, beforeEach, afterAll, expect, vi } from "vitest";
import Database from "better-sqlite3";
import path from "node:path";
import {
    mockPKCV2,
    createSubWithNoChallenge,
    publishRandomPost,
    publishRandomReply,
    publishVote,
    resolveWhenConditionIsTrue,
    waitTillPostInCommunityPages,
    waitTillReplyInParentPages
} from "../../../dist/node/test/test-util.js";
import env from "../../../dist/node/version.js";
import { calculateIpfsCid } from "../../../dist/node/ipfs-cid.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";

import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { CommentIpfsWithCidDefined } from "../../../dist/node/publications/comment/types.js";
import { CID } from "multiformats/cid";
import { unixfs } from "@helia/unixfs";
import { itOnKuboHostOnly } from "../../helpers/community-host.js";

const CID_PATTERN = /\b(Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z2-7]{56})\b/g;

type KuboClient = PKCType["clients"]["kuboRpcClients"][string]["_client"];

function kuboClientOf(pkc: PKCType): KuboClient {
    return pkc.clients.kuboRpcClients[Object.keys(pkc.clients.kuboRpcClients)[0]]._client;
}

// On a Helia host: the owners, one per community, that hold what trackPins() saw held
const ownersOfHolds = new Set<string>();

// Records the cid of every add and block.put that asked for a pin. The Kubo node is shared with every
// other suite, so "all pins of the node" says nothing; "what this PKC pinned" is the set to judge.
function trackPins(pkc: PKCType): Map<string, string> {
    const pinned = new Map<string, string>(); // cid -> the start of what was pinned, to name a leak in the failure message
    const heliaHost = Object.values(pkc.clients.libp2pJsClients)[0]?._host;
    if (heliaHost) {
        const { owned } = heliaHost.storage;
        const originalHold = owned.hold.bind(owned);
        owned.hold = (args: Parameters<typeof originalHold>[0]) => {
            // The postUpdates tree has an owner of its own, and is not in the bookkeeping this suite is about
            if (!args.owner.endsWith(":postUpdates")) {
                pinned.set(args.cid.toString(), "");
                ownersOfHolds.add(args.owner);
            }
            return originalHold(args);
        };
        return pinned;
    }
    const startOf = (content: unknown) =>
        (typeof content === "string" ? content : content instanceof Uint8Array ? new TextDecoder().decode(content) : String(content)).slice(
            0,
            90
        );
    const client = kuboClientOf(pkc);
    const originalAdd = client.add.bind(client);
    client.add = (async (...args: Parameters<KuboClient["add"]>) => {
        const result = await originalAdd(...args);
        if (args[1]?.pin) pinned.set(result.cid.toString(), startOf(args[0]));
        return result;
    }) as KuboClient["add"];
    const originalBlockPut = client.block.put.bind(client.block);
    client.block.put = (async (...args: Parameters<KuboClient["block"]["put"]>) => {
        const cid = await originalBlockPut(...args);
        if (args[1]?.pin) pinned.set(cid.toString(), startOf(args[0]));
        return cid;
    }) as KuboClient["block"]["put"];
    return pinned;
}

// No page fits a one-byte preload budget, so every scope with comments publishes its pages as blocks
function forceEveryPageIntoItsOwnBlock(community: LocalCommunity) {
    const generator = community._pageGenerator;
    const communityPosts = generator.generateCommunityPosts.bind(generator);
    const postPages = generator.generatePostPages.bind(generator);
    const replyPages = generator.generateReplyPages.bind(generator);
    generator.generateCommunityPosts = () => communityPosts({ preloadedPageSizeBytes: 1 });
    generator.generatePostPages = (comment) => postPages(comment, 1);
    generator.generateReplyPages = (comment) => replyPages(comment, 1);
}

async function isPinned(pkc: PKCType, cid: string): Promise<boolean> {
    const heliaHost = Object.values(pkc.clients.libp2pJsClients)[0]?._host;
    // By any community of the node, as a pin of Kubo's is not one community's either
    if (heliaHost) return [...ownersOfHolds].some((owner) => heliaHost.storage.owned.isHeld({ owner, cid: CID.parse(cid) }));
    try {
        for await (const _pin of kuboClientOf(pkc).pin.ls({ paths: cid, type: "recursive" })) return true;
        return false;
    } catch (e) {
        if ((<Error>e).message.includes("is not pinned")) return false;
        throw e;
    }
}

// The start of what a Helia host held, read from its blocks, which outlive the hold by an hour
async function startOfHeldContent(pkc: PKCType, cid: string): Promise<string> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of unixfs({ blockstore: Object.values(pkc.clients.libp2pJsClients)[0]._host!.storage.owned }).cat(
        CID.parse(cid)
    ))
        chunks.push(chunk);
    return Buffer.concat(chunks).toString().slice(0, 90);
}

// Every cid the stopped community's database names: its comments, the reply pages its CommentUpdate rows
// name, and everything its stored state names (the record, stats, posts pages, topic blocks).
function cidsTheDatabaseNames(db: Database.Database): Set<string> {
    const named = new Set<string>();
    const collect = (text: string | null | undefined) => {
        for (const match of (text ?? "").matchAll(CID_PATTERN)) named.add(match[0]);
    };
    for (const row of db.prepare("SELECT cid FROM comments").all() as { cid: string }[]) named.add(row.cid);
    for (const row of db.prepare("SELECT replies FROM commentUpdates WHERE replies IS NOT NULL").all() as { replies: string }[])
        collect(row.replies);
    for (const row of db.prepare("SELECT value FROM keyv").all() as { value: string }[]) collect(row.value);
    return named;
}

// stop() unpins what is waiting to be unpinned without the grace period, so a stopped community has nothing left
// in its unreferenced-pins table: neither a cid waiting, nor a pin of a cycle that never stored what names it
function unreferencedPinsLeftInDatabase(db: Database.Database): { cid: string; unpinAfter: number | null }[] {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'unreferencedPins'").get();
    return hasTable
        ? (db.prepare("SELECT cid, unpinAfter FROM unreferencedPins").all() as { cid: string; unpinAfter: number | null }[])
        : [];
}

async function findLeakedPins({ pkc, address, pinned }: { pkc: PKCType; address: string; pinned: Map<string, string> }) {
    const db = new Database(path.join(pkc.dataPath!, "communities", address), { readonly: true, fileMustExist: true });
    let named: Set<string>;
    let leftInTable: { cid: string; unpinAfter: number | null }[];
    try {
        named = cidsTheDatabaseNames(db);
        // A row waiting for the next publish is a page the record readers have still names: tracked, and to stay pinned
        const awaitingPublish = unreferencedPinsLeftInDatabase(db).filter((row) => row.unpinAfter === Number.MAX_SAFE_INTEGER);
        for (const row of awaitingPublish) named.add(row.cid);
        leftInTable = unreferencedPinsLeftInDatabase(db).filter((row) => row.unpinAfter !== Number.MAX_SAFE_INTEGER);
    } finally {
        db.close();
    }
    const leaked: string[] = [];
    const namedButNotPinned: string[] = [];
    for (const [cid, trackedContent] of pinned) {
        const content = trackedContent || (await startOfHeldContent(pkc, cid));
        // The two pubsub topic blocks a community provides are derived from its key, not stored: a fixed
        // pair per community that a later start pins again and delete() unpins, so not a leak while it exists
        if (content.startsWith("floodsub:")) continue;
        const stillPinned = await isPinned(pkc, cid);
        // A stats record is a handful of counters with nothing of the community in it, so communities of other suites
        // running against the same node publish the very same block (every new community starts from the all-zero
        // one, and any two with the same counts share theirs) and can pin or unpin it at any moment. Its pin says
        // nothing about this community's bookkeeping in either direction; a stats cid this community lost track of
        // would still show in its table, which is checked separately.
        const sharedWithOtherCommunities = content.startsWith('{"allActiveUserCount"');
        if (!named.has(cid) && stillPinned && !sharedWithOtherCommunities) leaked.push(`${cid} ${content}`);
        // The other direction: unpinning what the database names takes it away from readers at the next GC
        if (named.has(cid) && !stillPinned && !sharedWithOtherCommunities) namedButNotPinned.push(`${cid} ${content}`);
    }
    return { leaked, leftInTable, namedButNotPinned };
}

async function startCommunityWithPagesInBlocks(pkc: PKCType, address?: string): Promise<LocalCommunity> {
    const community = address
        ? ((await pkc.createCommunity({ address })) as LocalCommunity)
        : ((await createSubWithNoChallenge({}, pkc)) as LocalCommunity);
    forceEveryPageIntoItsOwnBlock(community);
    const updatedAtBeforeStart = community.updatedAt;
    await community.start();
    await resolveWhenConditionIsTrue({
        toUpdate: community,
        predicate: async () => typeof community.updatedAt === "number" && community.updatedAt !== updatedAtBeforeStart
    });
    return community;
}

// A post with a reply under it, both in pages: posts pages, the post's reply pages and the record all exist as pins
async function publishPostWithReply(community: LocalCommunity, pkc: PKCType) {
    const post = await publishRandomPost({ communityAddress: community.address, pkc });
    await waitTillPostInCommunityPages(post as never, pkc);
    const reply = await publishRandomReply({ parentComment: post as CommentIpfsWithCidDefined, pkc });
    await waitTillReplyInParentPages(reply as never, pkc);
    return { post, reply };
}

// A page embeds its comments' CommentUpdates, whose updatedAt is in whole seconds: two generations
// inside the same second can serialize to the same block and hide a leak behind an identical cid
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));

// Can't run under RPC: the community then lives in the RPC server's process, where the test can
// neither wrap the Kubo client that pins, nor fail a cycle, nor read the community's database.
describeSkipIfRpc("pin-set invariant: a stopped community's pins are all accounted for by its database (issue #671)", () => {
    let pkc: PKCType;
    let pinned: Map<string, string>;

    beforeAll(async () => {
        pkc = await mockPKCV2();
        pinned = trackPins(pkc);
    });

    afterAll(async () => {
        await pkc.destroy();
    });

    // Each scenario judges only what was pinned during it, against its own community's database
    beforeEach(() => pinned.clear());

    const expectNoLeakedPins = async (address: string) => {
        const { leaked, leftInTable, namedButNotPinned } = await findLeakedPins({ pkc, address, pinned });
        expect(
            namedButNotPinned.length,
            `the database names these cids and they are not pinned anymore:\n${namedButNotPinned.join("\n")}\n`
        ).to.equal(0);
        expect(
            leaked.length,
            `of ${pinned.size} pinned cids, these are still pinned and named by nothing in the database:\n${leaked.join("\n")}\n`
        ).to.equal(0);
        expect(leftInTable, "rows left in unreferencedPins after stop()").to.deep.equal([]);
    };

    it("after several generations of pages", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        const { post } = await publishPostWithReply(community, pkc);
        for (let generation = 0; generation < 2; generation++) {
            await nextSecond();
            const reply = await publishRandomReply({ parentComment: post as CommentIpfsWithCidDefined, pkc });
            await waitTillReplyInParentPages(reply as never, pkc);
        }
        await community.stop();
        await expectNoLeakedPins(community.address);
    });

    it("after a cycle that fails between generating its pages and storing the rows that name them", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        const { post } = await publishPostWithReply(community, pkc);

        // A cycle stores its rows deepest comments first, a slice at a time. The slice holding the post is refused for
        // 1.5 seconds, by which time that cycle has generated and pinned the post's reply pages
        const dbHandler = community._dbHandler;
        const upsertCommentUpdates = dbHandler.upsertCommentUpdates.bind(dbHandler);
        let failUntil: number | undefined;
        let failedCycles = 0;
        dbHandler.upsertCommentUpdates = (...args: Parameters<typeof upsertCommentUpdates>) => {
            if (args[0].some((row) => row.cid === post.cid)) {
                failUntil ??= Date.now() + 1500;
                if (Date.now() < failUntil) {
                    failedCycles++;
                    throw Error("pin-set invariant test: refusing to store the CommentUpdate row of the post in this cycle");
                }
            }
            return upsertCommentUpdates(...args);
        };
        const errors: unknown[] = [];
        community.on("error", (error) => errors.push(error));

        const reply = await publishRandomReply({ parentComment: post as CommentIpfsWithCidDefined, pkc });
        await waitTillReplyInParentPages(reply as never, pkc);
        expect(failedCycles, "the test should have failed at least one cycle").to.be.greaterThan(0);

        await community.stop();
        await expectNoLeakedPins(community.address);
    });

    // A page serializes to the same cid whenever its content is the same. Here the post is recalculated (a vote)
    // while its replies are not, so the cycle generates the post's reply page again, byte for byte the one the
    // stored row names. The cycle then fails, and what it pinned must not be mistaken for a pin nothing names.
    it("after a failed cycle that generated a page identical to one a stored row names", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        const { post } = await publishPostWithReply(community, pkc);

        const dbHandler = community._dbHandler;
        const upsertCommentUpdates = dbHandler.upsertCommentUpdates.bind(dbHandler);
        let failedCycles = 0;
        dbHandler.upsertCommentUpdates = (...args: Parameters<typeof upsertCommentUpdates>) => {
            if (args[0].some((row) => row.cid === post.cid)) {
                failedCycles++;
                throw Error("pin-set invariant test: refusing to store the CommentUpdate row of the post");
            }
            return upsertCommentUpdates(...args);
        };
        community.on("error", () => {});

        const vote = await publishVote({ commentCid: post.cid!, communityAddress: community.address, vote: 1, pkc });
        await vote.stop();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => failedCycles > 0, eventName: "error" });

        await community.stop();
        await expectNoLeakedPins(community.address);
    });

    // A migration verifies every stored comment and purges the ones the current rules refuse. The cids it purged
    // were queued for unpin in the memory of the instance that migrated, so a process that stopped before that
    // instance published lost the queue: one production node kept the pins of 4,546 comments purged that way.
    it("after a migration purged a comment and the process stopped before the community published", async () => {
        const firstRun = await startCommunityWithPagesInBlocks(pkc);
        await publishPostWithReply(firstRun, pkc);
        const doomed = await publishRandomPost({ communityAddress: firstRun.address, pkc });
        await waitTillPostInCommunityPages(doomed as never, pkc);
        await firstRun.stop();

        const db = new Database(path.join(pkc.dataPath!, "communities", firstRun.address));
        // a signature the current rules refuse, on an older version: the next migration purges the comment
        const { signature } = db.prepare("SELECT signature FROM comments WHERE cid = ?").get(doomed.cid) as { signature: string };
        const forged = JSON.parse(signature) as { signature: string };
        forged.signature = forged.signature.split("").reverse().join("");
        db.prepare("UPDATE comments SET signature = ? WHERE cid = ?").run(JSON.stringify(forged), doomed.cid);
        db.pragma(`user_version = ${env.DB_VERSION - 1}`);
        db.close();

        // The instance that migrates never starts, and what it holds in memory is gone with it
        const migrating = (await pkc.createCommunity({ address: firstRun.address })) as LocalCommunity;
        await migrating.initDbHandlerIfNeeded();
        await migrating._dbHandler.initDbIfNeeded();
        await migrating._dbHandler.createOrMigrateTablesIfNeeded();
        const purged = new Database(path.join(pkc.dataPath!, "communities", firstRun.address), { readonly: true });
        try {
            expect(
                purged.prepare("SELECT 1 FROM comments WHERE cid = ?").get(doomed.cid),
                "the migration should purge the comment"
            ).to.equal(undefined);
        } finally {
            purged.close();
        }

        await nextSecond();
        const secondRun = await startCommunityWithPagesInBlocks(pkc, firstRun.address);
        await secondRun.stop();
        await expectNoLeakedPins(secondRun.address);
    });

    // The record is added, pinned and published under the community's IPNS name before the state that names it is
    // stored. When that last write fails, the database still names the previous record, and the one readers are
    // being pointed at must not be taken for a pin nothing names.
    it("keeps the published record, its stats and its posts pages pinned when storing the state after the publish fails", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        await publishPostWithReply(community, pkc);

        const updateDbInternalState = community._updateDbInternalState.bind(community);
        let failedStores = 0;
        community._updateDbInternalState = (async (...args: Parameters<typeof updateDbInternalState>) => {
            // the whole record is stored through a function, once the cycle has published it
            if (typeof args[0] === "function" && failedStores === 0) {
                failedStores++;
                throw Error("pin-set invariant test: refusing to store the state of the record that was just published");
            }
            return updateDbInternalState(...args);
        }) as typeof community._updateDbInternalState;
        community.on("error", () => {});

        const updateCidBefore = community.updateCid;
        await publishRandomPost({ communityAddress: community.address, pkc });
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => failedStores > 0, eventName: "error" });
        expect(community.updateCid, "the cycle should have published a new record before its state store failed").to.not.equal(
            updateCidBefore
        );
        const published = [community.updateCid!, community.statsCid!, ...Object.values(community.posts.pageCids)];
        await community.stop();

        const notPinned: string[] = [];
        for (const cid of published) if (!(await isPinned(pkc, cid))) notPinned.push(cid);
        expect(notPinned, "cids of the published record that are not pinned anymore").to.deep.equal([]);
    });

    // A purge leaves blocks for the cycle to remove from Kubo once its record is published. When Kubo refuses, the
    // record is out already: the cycle must still store the state that names it, or its pins are named by nothing.
    // Not on a Helia host: stubs Kubo's block.rm
    itOnKuboHostOnly("after kubo refuses to remove the blocks of a purge, once the record is published", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        await publishPostWithReply(community, pkc);

        const client = kuboClientOf(pkc);
        const blockRm = client.block.rm;
        let refusals = 0;
        client.block.rm = (() => {
            refusals++;
            throw Error("pin-set invariant test: kubo refuses to remove the block");
        }) as typeof client.block.rm;
        community.on("error", () => {});
        try {
            community._blocksToRm.push("QmYwAPJzv5CZsnAzt8auVTLcAckU4iigFsMNBvYHiYAv5k"); // as a purge would
            await publishRandomPost({ communityAddress: community.address, pkc });
            // one attempt and three retries, 2, 4 and 8 seconds apart, then the cycle goes on or fails
            await vi.waitFor(() => expect(refusals).to.be.at.least(4), { timeout: 60_000, interval: 200 });
            await new Promise((resolve) => setTimeout(resolve, 1000));
            await community.stop();
        } finally {
            client.block.rm = blockRm;
        }
        await expectNoLeakedPins(community.address);
    });

    // The cycle stores a comment's new reply pages before it publishes the record that names them. While publishing
    // keeps failing, the record readers have is the last one that went out, and it names the old pages: they are
    // superseded for readers only from the next successful publish, however long that takes.
    // Not on a Helia host: stubs Kubo's name.publish
    itOnKuboHostOnly(
        "keeps the reply pages of the last published record pinned while publishing keeps failing, past the grace period",
        async () => {
            const community = await startCommunityWithPagesInBlocks(pkc);
            const { post } = await publishPostWithReply(community, pkc);
            const replyPagesOf = (cid: string): string[] => {
                const db = new Database(path.join(pkc.dataPath!, "communities", community.address), { readonly: true });
                try {
                    const row = db.prepare("SELECT replies FROM commentUpdates WHERE cid = ?").get(cid) as { replies: string };
                    return Object.values(JSON.parse(row.replies) as Record<string, { allPageCids?: string[] }>).flatMap(
                        (sort) => sort.allPageCids ?? []
                    );
                } finally {
                    db.close();
                }
            };
            const pagesOfPublishedRecord = replyPagesOf(post.cid!);
            expect(pagesOfPublishedRecord.length, "the post should have reply pages in blocks").to.be.greaterThan(0);

            const client = kuboClientOf(pkc);
            const namePublish = client.name.publish;
            let failedPublishes = 0;
            client.name.publish = (async () => {
                failedPublishes++;
                throw Error("pin-set invariant test: the IPNS publish fails");
            }) as typeof client.name.publish;
            community.on("error", () => {});
            const failedPublishesReach = (count: number) =>
                vi.waitFor(() => expect(failedPublishes).to.be.at.least(count), { timeout: 60_000, interval: 100 });
            try {
                await publishRandomReply({ parentComment: post as CommentIpfsWithCidDefined, pkc });
                await failedPublishesReach(1);
                expect(replyPagesOf(post.cid!), "the failed cycle should have stored new reply pages").to.not.deep.equal(
                    pagesOfPublishedRecord
                );

                // more than the grace period later, and publishing still fails
                vi.useFakeTimers({ toFake: ["Date"] });
                vi.setSystemTime(Date.now() + 31 * 60 * 1000);
                const failedSoFar = failedPublishes;
                await publishRandomReply({ parentComment: post as CommentIpfsWithCidDefined, pkc });
                await failedPublishesReach(failedSoFar + 2); // a whole cycle has started and ended since the clock moved

                const notPinned: string[] = [];
                for (const cid of pagesOfPublishedRecord) if (!(await isPinned(pkc, cid))) notPinned.push(cid);
                expect(notPinned, "reply pages of the published record that are not pinned anymore").to.deep.equal([]);
            } finally {
                vi.useRealTimers();
                client.name.publish = namePublish;
                await community.stop();
            }
        }
    );

    // A migration rebuilds every CommentUpdate row, so the rows stop naming the reply pages the published record
    // names. stop() unpins what is waiting without the grace period, but those were never superseded for readers.
    // Not on a Helia host: stubs Kubo's name.publish
    itOnKuboHostOnly(
        "keeps the pages of the published record pinned when the community stops after a migration and before it publishes",
        async () => {
            const beforeMigration = await startCommunityWithPagesInBlocks(pkc);
            const { post } = await publishPostWithReply(beforeMigration, pkc);
            await beforeMigration.stop();
            const db = new Database(path.join(pkc.dataPath!, "communities", beforeMigration.address));
            const replies = (db.prepare("SELECT replies FROM commentUpdates WHERE cid = ?").get(post.cid) as { replies: string }).replies;
            const pagesOfPublishedRecord = Object.values(JSON.parse(replies) as Record<string, { allPageCids?: string[] }>).flatMap(
                (sort) => sort.allPageCids ?? []
            );
            db.pragma(`user_version = ${env.DB_VERSION - 1}`);
            db.close();
            expect(pagesOfPublishedRecord.length, "the post should have reply pages in blocks").to.be.greaterThan(0);

            const client = kuboClientOf(pkc);
            const namePublish = client.name.publish;
            let failedPublishes = 0;
            client.name.publish = (async () => {
                failedPublishes++;
                throw Error("pin-set invariant test: the IPNS publish fails");
            }) as typeof client.name.publish;
            try {
                await nextSecond();
                const afterMigration = (await pkc.createCommunity({ address: beforeMigration.address })) as LocalCommunity;
                forceEveryPageIntoItsOwnBlock(afterMigration);
                afterMigration.on("error", () => {});
                await afterMigration.start();
                await vi.waitFor(() => expect(failedPublishes).to.be.at.least(1), { timeout: 60_000, interval: 100 });
                await afterMigration.stop();
            } finally {
                client.name.publish = namePublish;
            }

            const notPinned: string[] = [];
            for (const cid of pagesOfPublishedRecord) if (!(await isPinned(pkc, cid))) notPinned.push(cid);
            expect(notPinned, "reply pages of the published record that are not pinned anymore").to.deep.equal([]);
        }
    );

    it("after a restart, once the restarted community has superseded the pages of the first run", async () => {
        const firstRun = await startCommunityWithPagesInBlocks(pkc);
        const { post } = await publishPostWithReply(firstRun, pkc);
        await firstRun.stop();

        await nextSecond();
        const secondRun = await startCommunityWithPagesInBlocks(pkc, firstRun.address);
        const reply = await publishRandomReply({ parentComment: post as CommentIpfsWithCidDefined, pkc });
        await waitTillReplyInParentPages(reply as never, pkc);
        const secondPost = await publishRandomPost({ communityAddress: secondRun.address, pkc });
        await waitTillPostInCommunityPages(secondPost as never, pkc);
        await secondRun.stop();
        await expectNoLeakedPins(secondRun.address);
    });

    it("after a database migration has rebuilt the CommentUpdate rows", async () => {
        const beforeMigration = await startCommunityWithPagesInBlocks(pkc);
        const { post, reply } = await publishPostWithReply(beforeMigration, pkc);
        const replyOfReply = await publishRandomReply({ parentComment: reply as CommentIpfsWithCidDefined, pkc });
        await waitTillReplyInParentPages(replyOfReply as never, pkc);
        await beforeMigration.stop();

        // An older version on disk is what makes the next start migrate: it drops commentUpdates and rebuilds it
        const db = new Database(path.join(pkc.dataPath!, "communities", beforeMigration.address));
        db.pragma(`user_version = ${env.DB_VERSION - 1}`);
        db.close();

        await nextSecond();
        const afterMigration = await startCommunityWithPagesInBlocks(pkc, beforeMigration.address);
        const secondReply = await publishRandomReply({ parentComment: post as CommentIpfsWithCidDefined, pkc });
        await waitTillReplyInParentPages(secondReply as never, pkc);
        await afterMigration.stop();
        await expectNoLeakedPins(afterMigration.address);
    });

    // The posts of a slice are calculated at the same time, and so are their reply pages' adds to Kubo. When one add
    // gives up (Kubo refusing it through every retry), the cycle fails while the add of another post's page is still
    // on its way, and that add pins its page after stop() has unpinned the pins the failed cycle left behind.
    // Not on a Helia host: stubs Kubo's add
    itOnKuboHostOnly("after a failed cycle whose sibling page add lands after stop() has unpinned what the cycle left", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        const { post: refusedPost } = await publishPostWithReply(community, pkc);
        const { post: heldPost } = await publishPostWithReply(community, pkc);

        const client = kuboClientOf(pkc);
        const addBefore = client.add;
        const refusedMarker = `refused-${Date.now()}`;
        const heldMarker = `held-${Date.now()}`;
        let heldContent: string | undefined;
        let releaseHeldAdd!: () => void;
        const heldAddMayGo = new Promise<void>((resolve) => (releaseHeldAdd = resolve));
        let heldAddSettled: Promise<unknown> | undefined;
        let refusals = 0;
        client.add = (async (...args: Parameters<KuboClient["add"]>) => {
            const content = typeof args[0] === "string" ? args[0] : undefined;
            // only reply pages: a reply's own block has no comments list
            const isReplyPage = Boolean(args[1]?.pin && content?.startsWith('{"comments"'));
            if (isReplyPage && content!.includes(refusedMarker)) {
                refusals++;
                throw Error("pin-set invariant test: kubo refusing the add of a reply page");
            }
            if (isReplyPage && content!.includes(heldMarker) && heldContent === undefined) {
                heldContent = content;
                const held = (async () => {
                    await heldAddMayGo;
                    return addBefore(...args);
                })();
                heldAddSettled = held.catch(() => {});
                return held;
            }
            return addBefore(...args);
        }) as KuboClient["add"];
        community.on("error", () => {});
        try {
            // The refused post first: its cycle fails, so the next cycle calculates it again together with the held post
            const refusedReply = await publishRandomReply({
                parentComment: refusedPost as CommentIpfsWithCidDefined,
                pkc,
                commentProps: { content: refusedMarker }
            });
            await refusedReply.stop();
            await vi.waitFor(() => expect(refusals).to.be.at.least(1), { timeout: 60_000, interval: 100 });
            const heldReply = await publishRandomReply({
                parentComment: heldPost as CommentIpfsWithCidDefined,
                pkc,
                commentProps: { content: heldMarker }
            });
            await heldReply.stop();
            await vi.waitFor(() => expect(heldContent).to.be.a("string"), { timeout: 60_000, interval: 100 });
            // The held add goes once stop() has unpinned what the failed cycle left, or, if the cycle waits for it,
            // after the refused adds have used their retries (the first try and three more, 14 seconds apart in all)
            const dbHandler = community._dbHandler;
            const removeUnpinnedCidsFromQueue = dbHandler.removeUnpinnedCidsFromQueue.bind(dbHandler);
            const heldCid = await calculateIpfsCid(heldContent!);
            dbHandler.removeUnpinnedCidsFromQueue = (cids) => {
                removeUnpinnedCidsFromQueue(cids);
                if ([...cids].includes(heldCid)) releaseHeldAdd();
            };
            const stopping = community.stop();
            await Promise.race([heldAddMayGo, new Promise((resolve) => setTimeout(resolve, 20_000))]);
            releaseHeldAdd();
            await stopping;
            dbHandler.removeUnpinnedCidsFromQueue = removeUnpinnedCidsFromQueue;
        } finally {
            releaseHeldAdd();
            await heldAddSettled;
            client.add = addBefore;
        }
        await expectNoLeakedPins(community.address);
    });

    // Kubo can apply a name.publish and still answer with an error (its routing put failing after the local record
    // was stored, or the response not arriving). Readers resolving the name are then pointed at that record, so the
    // next cycle must not unpin it as a pin nothing came to name: only a newer record supersedes it, with its grace.
    // Not on a Helia host: stubs Kubo's name.publish
    itOnKuboHostOnly("keeps the record of a publish that errored after Kubo applied it pinned through the next cycle", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        const { post } = await publishPostWithReply(community, pkc);

        const client = kuboClientOf(pkc);
        const publishBefore = client.name.publish;
        let appliedButErrored: string | undefined;
        let updatedAtBeforeError: number | undefined;
        client.name.publish = (async (...args: Parameters<KuboClient["name"]["publish"]>) => {
            const result = await publishBefore(...args);
            if (appliedButErrored === undefined) {
                appliedButErrored = String(args[0]).replace(/^\/ipfs\//, "");
                updatedAtBeforeError = community.updatedAt;
                throw Error("pin-set invariant test: kubo applied the publish and answered with an error");
            }
            return result;
        }) as KuboClient["name"]["publish"];
        community.on("error", () => {});
        try {
            const vote = await publishVote({ commentCid: post.cid!, communityAddress: community.address, vote: 1, pkc });
            await vote.stop();
            await vi.waitFor(() => expect(appliedButErrored).to.be.a("string"), { timeout: 60_000, interval: 100 });
            // The cycle that retries the errored publish can rebuild the very same record: within the same second it
            // has the same updatedAt and content, so the same cid (issue #702). A second vote makes the next record
            // a newer one that supersedes the errored record, which is what this test is about
            const secondVote = await publishVote({ commentCid: post.cid!, communityAddress: community.address, vote: 1, pkc });
            await secondVote.stop();
            // the next cycle, which publishes a newer record. It can be done before the vote's stop() returns on a slow
            // runner, and nothing publishes after it, so it is compared with the record of before the error
            await resolveWhenConditionIsTrue({
                toUpdate: community,
                predicate: async () => community.updatedAt! > updatedAtBeforeError! && community.updateCid !== appliedButErrored
            });
        } finally {
            client.name.publish = publishBefore;
        }
        expect(
            await isPinned(pkc, appliedButErrored!),
            "the record Kubo published was unpinned before its grace period as a newer record's predecessor"
        ).to.equal(true);
        await community.stop();
    });

    // A block can come back: stats return to counts the community had a minute ago, and the stats block it superseded
    // then, still queued with its grace period, is named by the new record again. When Kubo applies that record's
    // publish and answers with an error, the block must wait for the next publish that succeeds like the rest of it.
    // Not on a Helia host: stubs Kubo's name.publish
    itOnKuboHostOnly(
        "keeps a block a record names again pinned after its publish errored once Kubo applied it, while it was superseded",
        async () => {
            const community = await startCommunityWithPagesInBlocks(pkc);
            await publishPostWithReply(community, pkc);
            const client = kuboClientOf(pkc);
            const supersededStatsCid = community.statsCid!;
            let supersededStatsText = "";
            for await (const chunk of client.cat(supersededStatsCid)) supersededStatsText += new TextDecoder().decode(chunk);
            const supersededStats = JSON.parse(supersededStatsText);

            // A second post: the next record has other stats, and the first stats block is queued with its grace period
            await publishRandomPost({ communityAddress: community.address, pkc });
            await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => community.statsCid !== supersededStatsCid });

            vi.spyOn(community._dbHandler, "queryCommunityStats").mockReturnValue(supersededStats);
            const publishBefore = client.name.publish;
            let appliedButErrored: string | undefined;
            client.name.publish = (async (...args: Parameters<KuboClient["name"]["publish"]>) => {
                if (appliedButErrored === undefined) {
                    await publishBefore(...args);
                    appliedButErrored = String(args[0]).replace(/^\/ipfs\//, "");
                }
                // every publish after it fails without reaching Kubo, so the community stops before one succeeds
                throw Error("pin-set invariant test: kubo applied the publish and answered with an error");
            }) as KuboClient["name"]["publish"];
            community.on("error", () => {});
            try {
                await publishRandomPost({ communityAddress: community.address, pkc });
                await vi.waitFor(() => expect(appliedButErrored).to.be.a("string"), { timeout: 60_000, interval: 100 });
                let recordText = "";
                for await (const chunk of client.cat(appliedButErrored!)) recordText += new TextDecoder().decode(chunk);
                expect(JSON.parse(recordText).statsCid, "the record Kubo applied names the superseded stats block again").to.equal(
                    supersededStatsCid
                );
                await community.stop();
            } finally {
                client.name.publish = publishBefore;
                vi.restoreAllMocks();
            }
            expect(
                await isPinned(pkc, supersededStatsCid),
                "the stats block of the record Kubo published was unpinned while the record names it"
            ).to.equal(true);
        }
    );

    it("after delete(), nothing the community pinned is still pinned", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        await publishPostWithReply(community, pkc);
        await community.delete();

        const stillPinned: string[] = [];
        // the all-zero stats block of a new community is the same block for every community on the node (see
        // findLeakedPins), so another suite can be holding it
        for (const [cid, trackedContent] of pinned) {
            const content = trackedContent || (await startOfHeldContent(pkc, cid));
            if (!content.startsWith('{"allActiveUserCount"') && (await isPinned(pkc, cid))) stillPinned.push(`${cid} ${content}`);
        }
        expect(stillPinned.length, `cids still pinned after the community was deleted:\n${stillPinned.join("\n")}\n`).to.equal(0);
    });

    // delete() goes on when its database cannot be written, for example while another connection holds the write
    // lock (ERR_COMMUNITY_STATE_LOCKED). The comments are only listed in that database, but the cids of the last
    // record are known without it, and nothing will ever unpin them once the database is moved away.
    it("after delete() with a database it cannot write to, the pins of the last record are gone", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        await publishPostWithReply(community, pkc);
        await community.stop();
        const cidsOfTheRecord = [community.updateCid!, ...Object.values(community.raw.communityIpfs?.posts?.pageCids ?? {})];
        expect(cidsOfTheRecord.length).to.be.greaterThan(1);
        const dbHandler = community._dbHandler;
        const locked = () => {
            throw Object.assign(new Error("the community's state is locked by another connection"), { code: "ERR_COMMUNITY_STATE_LOCKED" });
        };
        vi.spyOn(dbHandler, "queuePinsLeftUnreferenced").mockImplementation(locked);
        vi.spyOn(dbHandler, "queueCidsForUnpin").mockImplementation(locked);
        try {
            await community.delete();
        } finally {
            vi.restoreAllMocks();
        }

        const stillPinned: string[] = [];
        for (const cid of cidsOfTheRecord) if (await isPinned(pkc, cid)) stillPinned.push(cid);
        expect(stillPinned, "cids of the last record still pinned after the community was deleted").to.deep.equal([]);
    });

    // Another connection writing to the community's database (another process that has the community open) for
    // longer than the busy timeout: every write delete() tries is refused, while reading still works.
    it("after delete() while another connection holds the database's write lock, nothing the community pinned is still pinned", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        await publishPostWithReply(community, pkc);
        await community.stop();

        const otherConnection = new Database(path.join(pkc.dataPath!, "communities", community.address));
        otherConnection.exec("BEGIN IMMEDIATE");
        // Let go once delete() has given up on its writes and reads what to unpin instead: Windows will not move a
        // database file another connection has open
        const releaseTheLock = () => {
            if (!otherConnection.open) return;
            otherConnection.exec("ROLLBACK");
            otherConnection.close();
        };
        const dbHandler = community._dbHandler;
        const queryEveryUnreferencedPin = dbHandler.queryEveryUnreferencedPin.bind(dbHandler);
        dbHandler.queryEveryUnreferencedPin = () => {
            releaseTheLock();
            return queryEveryUnreferencedPin();
        };
        try {
            await community.delete();
        } finally {
            releaseTheLock();
            dbHandler.queryEveryUnreferencedPin = queryEveryUnreferencedPin;
        }

        const stillPinned: string[] = [];
        for (const [cid, trackedContent] of pinned) {
            const content = trackedContent || (await startOfHeldContent(pkc, cid));
            if (!content.startsWith('{"allActiveUserCount"') && (await isPinned(pkc, cid))) stillPinned.push(`${cid} ${content}`);
        }
        expect(stillPinned.length, `cids still pinned after the community was deleted:\n${stillPinned.join("\n")}\n`).to.equal(0);
    });

    // The same lock, on a community whose internal state predates the recorded list of its posts pages
    // (_postsAllPageCids): delete() finds those pages from the last record instead
    it("after delete() while another connection holds the write lock, the posts pages of a state without their recorded list are unpinned", async () => {
        const community = await startCommunityWithPagesInBlocks(pkc);
        await publishPostWithReply(community, pkc);
        await community.stop();
        const postsPageCids = Object.values(community.raw.communityIpfs?.posts?.pageCids ?? {});
        expect(postsPageCids.length).to.be.greaterThan(0);
        community._postsAllPageCids = undefined; // as a state stored before the list was recorded loads

        const otherConnection = new Database(path.join(pkc.dataPath!, "communities", community.address));
        otherConnection.exec("BEGIN IMMEDIATE");
        const releaseTheLock = () => {
            if (!otherConnection.open) return;
            otherConnection.exec("ROLLBACK");
            otherConnection.close();
        };
        const dbHandler = community._dbHandler;
        const queryEveryUnreferencedPin = dbHandler.queryEveryUnreferencedPin.bind(dbHandler);
        dbHandler.queryEveryUnreferencedPin = () => {
            releaseTheLock();
            return queryEveryUnreferencedPin();
        };
        try {
            await community.delete();
        } finally {
            releaseTheLock();
            dbHandler.queryEveryUnreferencedPin = queryEveryUnreferencedPin;
        }

        const stillPinned: string[] = [];
        for (const cid of postsPageCids) if (await isPinned(pkc, cid)) stillPinned.push(cid);
        expect(stillPinned, "posts pages still pinned after the community was deleted").to.deep.equal([]);
    });
});
