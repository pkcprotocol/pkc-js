import { it, expect } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createHistogram, performance } from "node:perf_hooks";
import path from "node:path";
import { stringify } from "safe-stable-stringify";
import { deriveCommentIpfsFromCommentTableRow } from "../../dist/node/runtime/node/util.js";
import PKC from "../../dist/node/index.js";
import type { InputPKCOptions } from "../../dist/node/types.js";
import { getCommentWithCommentUpdateProps, publishWithExpectedResult, resolveWhenConditionIsTrue } from "../../dist/node/test/test-util.js";
import { signCommentModeration } from "../../dist/node/signer/signatures.js";
import type { LocalCommunity } from "../../dist/node/runtime/node/community/local-community.js";
import type { CommentModerationsTableRowInsert } from "../../dist/node/publications/comment-moderation/types.js";
import { seedLargeBoard } from "./large-board-seeder.js";

// Manual only. Use two fresh, connected, isolated Kubo nodes with IPNS pubsub enabled.
// The host adds and pins the entire fixture. Discard the scratch repos after the run.
// With the test server running, use the same two ports and board shape on both builds:
// E2E_HOST_PORT=18561 E2E_PEER_PORT=18562 VITEST_TIMEOUT=1800000 node test/run-test-config.js --pkc-config local-kubo-rpc test/manual-e2e/publication-acceptance.e2e.test.ts
// E2E_POSTS controls the historical threads (11 replies each). E2E_PAIRS excludes one warm-up pair.
// E2E_POST_BYTES adds optional ASCII padding to new posts to exercise more page boundary shifts.
// E2E_ROLLOVERS appends publications just after successive historical posts really turn one day old.
// Allow a minute per rollover. The wait and the peer's bucket checks are outside the publish timer.
// Times start at publish(). verifiedMs ends at challenge verification, visibleMs after the peer sees
// the new community record and loads the comment and its signed update. Each sample waits for both.
const posts = Number(process.env.E2E_POSTS ?? 4741);
const pairs = Number(process.env.E2E_PAIRS ?? 10);
const postBytes = Number(process.env.E2E_POST_BYTES ?? 0);
const rollovers = Number(process.env.E2E_ROLLOVERS ?? 0);
const options = (port: string): InputPKCOptions => {
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw Error("Expected a local Kubo RPC port");
    const url = `http://127.0.0.1:${port}/api/v0`;
    return {
        kuboRpcClientsOptions: [url],
        pubsubKuboRpcClientsOptions: [url],
        httpRoutersOptions: [],
        validatePages: true,
        updateInterval: 500
    };
};

it("publishes posts and replies over Kubo and loads their signed updates on another node", async () => {
    const { E2E_HOST_PORT, E2E_PEER_PORT } = process.env;
    if (!E2E_HOST_PORT || !E2E_PEER_PORT || Number(E2E_HOST_PORT) === Number(E2E_PEER_PORT))
        throw Error("Supply distinct host and peer API ports");
    if (![posts, pairs].every((n) => Number.isSafeInteger(n) && n > 0)) throw Error("Expected positive counts for posts and pairs");
    mkdirSync(".tmp", { recursive: true });
    const dataPath = mkdtempSync(path.resolve(".tmp/publication-"));
    if (!Number.isSafeInteger(rollovers) || rollovers < 0) throw Error("Expected a nonnegative rollover count");
    // Let the publication wake the host before an idle sync handles the rollover.
    const host = await PKC({ ...options(E2E_HOST_PORT), dataPath, ...(rollovers ? { publishInterval: 120_000 } : {}) });
    const peer = await PKC({ ...options(E2E_PEER_PORT), dataPath: undefined });
    const results: {
        kind: string;
        lookupMs: number;
        challengeMs: number;
        verifiedMs: number;
        recordMs: number;
        visibleMs: number;
        pages: number;
        changedPages: number;
        signedPosts: number;
        signedUpdates: number;
        rollover?: { age: number; sameBytes: boolean };
    }[] = [];
    try {
        const community = (await host.createCommunity({})) as LocalCommunity;
        community.on("error", (error) => console.error("host", error));
        await community.edit({
            settings: {
                ...community.settings,
                challenges: [{ name: "question", options: { question: "1+1?", answer: "2" } }],
                pages: { posts: [{ name: "active", preloaded: true }], replies: [{ name: "old", preloaded: true }] }
            }
        });
        const db = community._dbHandler;
        await db.initDbIfNeeded();
        await db.createOrMigrateTablesIfNeeded();
        const seeded = await seedLargeBoard({
            community,
            pkc: host,
            posts,
            minReplies: 11,
            maxReplies: 11,
            postsPerAuthor: 7,
            onProgress: console.log
        });
        // The bulk seeder bypasses the two publication counters. Restore their normal values before timing.
        db["_backfillApprovedCommentNumbers"]();
        const targets = db._db.prepare("SELECT cid, authorSignerAddress, timestamp FROM comments ORDER BY rowid LIMIT 20043").all() as {
            cid: string;
            authorSignerAddress: string;
            timestamp: number;
        }[];
        const rows: CommentModerationsTableRowInsert[] = [];
        for (const { cid, authorSignerAddress, timestamp } of targets) {
            const authorAction = rows.length % 16 === 0;
            const mod = {
                commentCid: cid,
                communityPublicKey: community.signer.address,
                timestamp: timestamp + 1,
                protocolVersion: community.protocolVersion,
                commentModeration: authorAction ? { author: { banExpiresAt: timestamp + 2 } } : { spoiler: true }
            };
            const signature = await signCommentModeration({
                commentMod: { ...mod, signer: community.signer, communityAddress: community.address },
                pkc: host,
                log: host._log
            });
            rows.push({
                ...mod,
                signature,
                modSignerAddress: community.signer.address,
                insertedAt: mod.timestamp,
                targetAuthorSignerAddress: authorAction ? authorSignerAddress : undefined
            });
        }
        db.insertCommentModerations(rows);
        console.log({
            seeded,
            moderations: rows.length,
            dataPath,
            indexes: db._db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('comments', 'commentModerations')")
                .pluck()
                .all()
        });
        // Pin the history in directories before start(), so the benchmark doesn't spend most of its time
        // recovering missing pins. Only the historical rows use addAll. Every measured publication uses add.
        const kubo = Object.values(host.clients.kuboRpcClients)[0]._client;
        let imported = 0;
        for (const batch of db.iterateAllCommentsOrderedByIdAsc(1000)) {
            const files = batch.map((row) => ({
                path: row.cid,
                content: Buffer.from(stringify(deriveCommentIpfsFromCommentTableRow(row)))
            }));
            for await (const file of kubo.addAll(files, { wrapWithDirectory: true, pin: true, cidVersion: 0 })) {
                if (!file.path) continue;
                if (file.path !== file.cid.toString()) throw Error(`Seed CID mismatch: ${file.path} vs ${file.cid}`);
                imported++;
            }
        }
        expect(imported).toBe(seeded.comments);
        console.log({ imported });
        const start = performance.now();
        await community.start();
        console.log({ startedMs: performance.now() - start });
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => Boolean(community.updatedAt) });
        console.log({ publishedMs: performance.now() - start });
        const remote = await peer.createCommunity({ address: community.address });
        remote.on("error", (error) => console.error("peer", error));
        await remote.update();
        await resolveWhenConditionIsTrue({ toUpdate: remote, predicate: async () => remote.updateCid === community.updateCid });
        console.log({ loadedMs: performance.now() - start });
        // Count only the synchronous lookups targeted by the indexes, inside the real challenge exchange.
        // timerify calls the original methods on the live host. The histogram records nanoseconds.
        const handler = community._dbHandler;
        const histogram = createHistogram({ figures: 4 });
        handler.hasCommentWithSignatureEncoded = performance.timerify(handler.hasCommentWithSignatureEncoded, { histogram });
        handler.queryCommentBySignatureEncoded = performance.timerify(handler.queryCommentBySignatureEncoded, { histogram });
        handler.getNextCommentNumbers = performance.timerify(handler.getNextCommentNumbers, { histogram });
        handler.removeOldestPendingCommentIfWeHitMaxPendingCount = performance.timerify(
            handler.removeOldestPendingCommentIfWeHitMaxPendingCount,
            { histogram }
        );
        handler.queryAuthorModEdits = performance.timerify(handler.queryAuthorModEdits, { histogram });
        let signedPosts = 0;
        let signedUpdates = 0;
        const upsert = db.upsertCommentUpdates.bind(db);
        db.upsertCommentUpdates = (updates) => {
            signedUpdates += updates.length;
            signedPosts += updates.filter((update) => typeof update.postUpdatesBucket === "number").length;
            return upsert(updates);
        };
        const nextRollover = () => {
            const row = db._db
                .prepare(
                    `SELECT c.cid, c.timestamp FROM comments c JOIN commentUpdates u USING (cid)
                WHERE u.postUpdatesBucket = 86400 ORDER BY c.timestamp LIMIT 1`
                )
                .get() as { cid: string; timestamp: number } | undefined;
            if (!row || row.timestamp + 86401 > Date.now() / 1000 + 65) throw Error("Need a historical post close to one day old");
            return row;
        };
        const readUpdate = async (bucket: string, cid: string) => {
            const chunks: Uint8Array[] = [];
            for await (const chunk of Object.values(peer.clients.kuboRpcClients)[0]._client.cat(`/ipfs/${bucket}/${cid}/update`))
                chunks.push(chunk);
            return Buffer.concat(chunks);
        };
        for (let i = 0; i <= pairs + rollovers; i++) {
            let parentCid: string | undefined;
            for (const kind of ["post", "reply"]) {
                const target = i > pairs && kind === "post" ? nextRollover() : undefined;
                const oldFile = target && (await readUpdate(remote.postUpdates!["86400"], target.cid));
                if (target) {
                    const waitMs = (target.timestamp + 86401) * 1000 - Date.now();
                    console.log({ waitMs, i });
                    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
                    expect(db.queryPostsWithOutdatedBuckets(community._postUpdatesBuckets).map((post) => post.cid)).toEqual([target.cid]);
                }
                const previousPages = new Set(community._postsAllPageCids?.active);
                const publication = await peer.createComment({
                    communityAddress: community.address,
                    signer: await peer.createSigner(),
                    content: `benchmark ${i} ${kind}` + (parentCid ? "" : "x".repeat(postBytes)),
                    ...(parentCid ? { parentCid, postCid: parentCid } : { title: `post ${i}` })
                });
                histogram.reset();
                signedPosts = signedUpdates = 0;
                const age = target && Math.floor(Date.now() / 1000) - target.timestamp;
                let challengeMs = 0;
                publication.once("challenge", async () => {
                    challengeMs = performance.now() - t;
                    await publication.publishChallengeAnswers({ challengeAnswers: { "0": "2" } });
                });
                const t = performance.now();
                await publishWithExpectedResult({ publication, expectedChallengeSuccess: true });
                const verifiedMs = performance.now() - t;
                const lookupMs = (histogram.mean * histogram.count) / 1e6;
                expect(histogram.count).toBeGreaterThan(0);
                expect(challengeMs).toBeGreaterThan(0);
                const cid = publication.cid!;
                expect(cid).toBeTruthy();
                await resolveWhenConditionIsTrue({ toUpdate: remote, predicate: async () => remote.lastCommentCid === cid });
                const recordMs = performance.now() - t;
                const loaded = await getCommentWithCommentUpdateProps({ cid, pkc: peer });
                const visibleMs = performance.now() - t;
                expect(loaded.content).toEqual(publication.content);
                expect(loaded.number).toEqual(seeded.comments + i * 2 + (parentCid ? 2 : 1));
                await loaded.stop();
                parentCid = cid;
                const pages = community._postsAllPageCids?.active ?? [];
                expect(pages[0]).toBe(remote.posts.pages.active.nextCid);
                const changedPages = pages.filter((cid) => !previousPages.has(cid)).length;
                let rollover;
                if (target && oldFile && age) {
                    expect(db.queryStoredCommentUpdate(target)?.postUpdatesBucket).toBe(604800);
                    const file = await readUpdate(remote.postUpdates!["604800"], target.cid);
                    expect(JSON.parse(file.toString()).cid).toBe(target.cid);
                    await expect(kubo.files.stat(`/${community.address}/postUpdates/86400/${target.cid}`)).rejects.toThrow(
                        "file does not exist"
                    );
                    rollover = { age, sameBytes: file.equals(oldFile) };
                }
                const sample = {
                    kind,
                    lookupMs,
                    challengeMs,
                    verifiedMs,
                    recordMs,
                    visibleMs,
                    pages: pages.length,
                    changedPages,
                    signedPosts,
                    signedUpdates,
                    rollover
                };
                console.log({ i, ...sample });
                if (i > 0) results.push(sample);
            }
        }
        // Outside the timed window, fetch each link from the peer and verify the complete feed.
        const seen = new Set<string>();
        let page = remote.posts.pages.active;
        let lastScore = Infinity;
        const links: string[] = [];
        for (;;) {
            for (const post of page.comments) {
                const score = Math.max(post.timestamp, post.lastReplyTimestamp ?? 0);
                if (score > lastScore || seen.has(post.cid)) throw Error(`Unsorted or repeated post ${post.cid}`);
                lastScore = score;
                seen.add(post.cid);
            }
            if (!page.nextCid) break;
            links.push(page.nextCid);
            page = await remote.posts.getPage({ cid: page.nextCid });
        }
        expect(links).toEqual(community._postsAllPageCids?.active ?? []);
        const expected = db._db.prepare("SELECT cid FROM comments WHERE depth = 0").pluck().all();
        expect(seen).toEqual(new Set(expected));
        console.log({ postsChecked: seen.size, continuations: links.length });
        await remote.stop();
        expect(results).toHaveLength(2 * (pairs + rollovers));
        console.log({ samples: path.join(dataPath, "samples.json") });
    } finally {
        writeFileSync(path.join(dataPath, "samples.json"), JSON.stringify(results, null, 2));
        await peer.destroy();
        await host.destroy();
    }
});
