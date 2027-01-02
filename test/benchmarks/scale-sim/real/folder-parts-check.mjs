// does a folder patched one first-hash-byte part at a time get the cid of one built in a single call?
const { patchUnixFsDirectory } = await import("../../../../dist/node/runtime/node/community/local-community/unixfs-directory-patch.js");
const { murmur3128 } = await import("@multiformats/murmur3");
const { CID } = await import("multiformats/cid");
const cid = CID.parse("QmNnS35NuCbnq781jrvguZmRTNUwMmWPC6jJDiBiZgXxrP");
for (const n of [3, 40, 300, 30000, 200000]) {
    const entries = [];
    for (let i = 0; i < n; i++) { const name = "Qm" + String(i).padStart(44, "x"); entries.push({ name, cid, size: 300, hash: Buffer.from((await murmur3128.encode(new TextEncoder().encode(name))).subarray(0, 8)) }); }
    const whole = await patchUnixFsDirectory({ directoryCid: undefined, entriesToPut: entries, getBlock: async () => undefined, shardSplitThresholdBytes: 8000 });
    entries.sort((a, b) => Buffer.compare(a.hash, b.hash));
    let dir, root, fetches = 0, blocks = 0, part = [], byte = -1;
    const store = new Map();
    const patch = async () => {
        const r = await patchUnixFsDirectory({ directoryCid: dir, entriesToPut: part, shardSplitThresholdBytes: 8000,
            getBlock: async (c) => { if (dir && c.equals(dir)) return root; fetches++; return store.get(c.toString()); } });
        for (const b of r.newBlocks) { store.set(b.cid.toString(), b.bytes); blocks++; if (b.cid.equals(r.cid)) root = b.bytes; }
        dir = r.cid; part = [];
    };
    for (const e of entries) { if (e.hash[0] !== byte && part.length) await patch(); byte = e.hash[0]; part.push(e); }
    await patch();
    console.log(n, whole.cid.equals(dir) ? "SAME" : "DIFFERENT", "blocks whole", whole.newBlocks.length, "in parts", blocks, "non-root fetches", fetches);
}
