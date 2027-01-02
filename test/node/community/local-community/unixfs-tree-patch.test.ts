import { describe, it, expect } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
    lookupUnixFsDirectoryEntries,
    patchUnixFsDirectory,
    type UnixFsDirectoryEntry
} from "../../../../dist/node/runtime/node/community/local-community/unixfs-directory-patch.js";
import { patchUnixFsTree, type UnixFsTreeChange } from "../../../../dist/node/runtime/node/community/local-community/unixfs-tree-patch.js";

// patchUnixFsTree changes files some folders deep (issue #778: a reply's update at
// <bucket>/<postCid>/replies/<replyCid>). It is checked against the same tree built from scratch folder by folder,
// whose cids must be equal, and for how few blocks it reads. No node is needed: the blocks live in a map.

const SHARD_BYTES = 8000; // low, so folders of a few hundred entries are sharded
const raw = 0x55;

function createRandom(seed: number) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const cidOf = async (text: string, version: 0 | 1 = 1) => {
    const digest = await sha256.digest(new TextEncoder().encode(text));
    return version === 0 ? CID.createV0(digest) : CID.createV1(raw, digest);
};
const nameOf = async (kind: string, index: number) => (await cidOf(`${kind} ${index}`, 0)).toString();
const fileOf = async (name: string, generation: number) => ({ cid: await cidOf(`${name}#${generation}`), size: 300 + generation });

// a tree as nested maps: a file is { cid, size }, a folder a Map
type Tree = Map<string, Tree | { cid: CID; size: number }>;
function applyToModel(tree: Tree, change: UnixFsTreeChange) {
    let folder = tree;
    for (const name of change.path.slice(0, -1)) {
        let next = folder.get(name);
        if (!(next instanceof Map)) {
            if (!change.file) return;
            next = new Map();
            folder.set(name, next);
        }
        folder = next;
    }
    const last = change.path[change.path.length - 1];
    if (change.file) folder.set(last, change.file);
    else folder.delete(last);
}
async function buildFromScratch(tree: Tree): Promise<{ cid: CID; size: number }> {
    const entries: UnixFsDirectoryEntry[] = [];
    for (const [name, value] of tree) entries.push({ name, ...(value instanceof Map ? await buildFromScratch(value) : value) });
    const built = await patchUnixFsDirectory({
        directoryCid: undefined,
        entriesToPut: entries,
        getBlock: async () => {
            throw Error("a build from scratch reads nothing");
        },
        shardSplitThresholdBytes: SHARD_BYTES
    });
    return { cid: built.cid, size: built.size! };
}

describe("patchUnixFsTree (issue #778)", () => {
    const blocks = new Map<string, Uint8Array>();
    let reads = 0;
    const getBlock = async (cid: CID) => {
        reads++;
        const bytes = blocks.get(cid.toString());
        if (!bytes) throw Error(`block ${cid.toString()} was never written`);
        return bytes;
    };
    const patch = async (rootCid: CID | undefined, changes: UnixFsTreeChange[]) => {
        const result = await patchUnixFsTree({ rootCid, changes, getBlock, shardSplitThresholdBytes: SHARD_BYTES });
        for (const block of result.newBlocks) blocks.set(block.cid.toString(), block.bytes);
        return result;
    };

    it("creates the folders on a path that do not exist yet", async () => {
        const post = await nameOf("post", 1);
        const reply = await nameOf("reply", 1);
        const model: Tree = new Map();
        const changes: UnixFsTreeChange[] = [
            { path: [post, "update"], file: await fileOf("update", 0) },
            { path: [post, "replies", reply], file: await fileOf(reply, 0) }
        ];
        for (const change of changes) applyToModel(model, change);
        const { cid } = await patch(undefined, changes);
        expect(cid.toString()).to.equal((await buildFromScratch(model)).cid.toString());
    });

    it("stays equal to a build from scratch through rounds of changes in a bucket of posts with replies", async () => {
        const random = createRandom(3);
        const model: Tree = new Map();
        const posts: string[] = [];
        const repliesOf = new Map<string, string[]>();
        const first: UnixFsTreeChange[] = [];
        // 300 posts, so the bucket is sharded; one post with 400 replies, so its replies folder is too
        for (let p = 0; p < 300; p++) {
            const post = await nameOf("post", p);
            posts.push(post);
            repliesOf.set(post, []);
            first.push({ path: [post, "update"], file: await fileOf(post, 0) });
            for (let r = 0; r < (p === 0 ? 400 : p % 7); r++) {
                const reply = await nameOf(`reply of ${p}`, r);
                repliesOf.get(post)!.push(reply);
                first.push({ path: [post, "replies", reply], file: await fileOf(reply, 0) });
            }
        }
        for (const change of first) applyToModel(model, change);
        let root = (await patch(undefined, first)).cid;
        expect(root.toString()).to.equal((await buildFromScratch(model)).cid.toString());

        for (let round = 1; round <= 40; round++) {
            const changes: UnixFsTreeChange[] = [];
            for (let c = 0; c < 1 + Math.floor(random() * 5); c++) {
                const post = posts[Math.floor(random() * posts.length)];
                const replies = repliesOf.get(post)!;
                const kind = random();
                if (kind < 0.4 && replies.length) {
                    const reply = replies[Math.floor(random() * replies.length)];
                    changes.push({ path: [post, "replies", reply], file: await fileOf(reply, round) }); // a vote on a reply
                } else if (kind < 0.7) {
                    const reply = await nameOf(`new reply ${round} ${c} of`, posts.indexOf(post));
                    replies.push(reply);
                    changes.push({ path: [post, "replies", reply], file: await fileOf(reply, round) });
                    changes.push({ path: [post, "update"], file: await fileOf(post, round) });
                } else if (kind < 0.85 && replies.length) {
                    const [reply] = replies.splice(Math.floor(random() * replies.length), 1);
                    changes.push({ path: [post, "replies", reply] }); // a purged reply
                } else if (kind < 0.92 && posts.length > 250) {
                    posts.splice(posts.indexOf(post), 1);
                    changes.push({ path: [post] }); // a purged post: its whole folder goes
                } else changes.push({ path: [post, "update"], file: await fileOf(post, round) });
            }
            // a change to a post removed earlier in the same round would bring its folder back half empty
            const removedPosts = new Set(changes.filter((change) => change.path.length === 1).map((change) => change.path[0]));
            const applied = changes.filter((change) => change.path.length === 1 || !removedPosts.has(change.path[0]));
            for (const change of applied) applyToModel(model, change);
            root = (await patch(root, applied)).cid;
            expect(root.toString(), `round ${round}`).to.equal((await buildFromScratch(model)).cid.toString());
        }
    });

    it("reads only the folders on the changed path", async () => {
        const changes: UnixFsTreeChange[] = [];
        const posts: string[] = [];
        for (let p = 0; p < 3000; p++) {
            const post = await nameOf("many", p);
            posts.push(post);
            changes.push({ path: [post, "update"], file: await fileOf(post, 0) });
        }
        const replies: string[] = [];
        for (let r = 0; r < 3000; r++) {
            replies.push(await nameOf("many replies", r));
            changes.push({ path: [posts[7], "replies", replies[r]], file: await fileOf(replies[r], 0) });
        }
        const { cid: root } = await patch(undefined, changes);
        reads = 0;
        const result = await patch(root, [{ path: [posts[7], "replies", replies[1234]], file: await fileOf(replies[1234], 1) }]);
        // the bucket's root and the shard the post is in, the post's folder, the replies folder's root and one shard
        // (each read once to find the subfolder and once to patch it)
        expect(reads).to.be.at.most(10);
        expect(result.newBlocks.length).to.be.at.most(5);
        expect(result.cid.equals(root)).to.equal(false);
    });

    it("finds entries in a plain and in a sharded folder, and not the ones that are absent", async () => {
        for (const count of [5, 2000]) {
            const entries: UnixFsDirectoryEntry[] = [];
            for (let i = 0; i < count; i++) entries.push({ name: await nameOf(`lookup ${count}`, i), ...(await fileOf("f" + i, 0)) });
            const built = await patchUnixFsDirectory({
                directoryCid: undefined,
                entriesToPut: entries,
                getBlock,
                shardSplitThresholdBytes: SHARD_BYTES
            });
            for (const block of built.newBlocks) blocks.set(block.cid.toString(), block.bytes);
            const absent = await nameOf("absent", count);
            const found = await lookupUnixFsDirectoryEntries({
                directoryCid: built.cid,
                names: [entries[0].name, entries[count - 1].name, absent],
                getBlock
            });
            expect([...found.keys()].sort()).to.deep.equal([entries[0].name, entries[count - 1].name].sort());
            expect(found.get(entries[0].name)!.cid.equals(entries[0].cid)).to.equal(true);
            expect(found.get(entries[0].name)!.size).to.equal(entries[0].size);
        }
    });

    it("leaves the tree as it was when nothing changes", async () => {
        const post = await nameOf("same", 1);
        const file = await fileOf("same", 0);
        const { cid: root } = await patch(undefined, [{ path: [post, "update"], file }]);
        const again = await patch(root, [{ path: [post, "update"], file }]);
        expect(again.cid.equals(root)).to.equal(true);
        expect(again.newBlocks).to.deep.equal([]);
        const missing = await patch(root, [{ path: [await nameOf("same", 2), "replies", await nameOf("same", 3)] }]);
        expect(missing.cid.equals(root)).to.equal(true);
    });
});
