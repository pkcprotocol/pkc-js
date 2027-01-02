// Record-design simulator (issue #763): what one publication costs the host, and what one page load costs a remote
// reader, on boards of 100k to 100M comments, for the design options still open.
//
//   node test/benchmarks/scale-sim/sim.mjs            # every table
//   node test/benchmarks/scale-sim/sim.mjs folder     # one of: folder, host, breakdown, rate, reader, storage
//
// It is a cost model, not a host: structures.mjs says which blocks a change rewrites and validate.mjs checks that
// against exact builds. Byte sizes are the estimates in BYTES. Nothing here measures time; the real-Kubo track does.
//
// Options compared:
//   threads   B: one flat list of every descendant per post (one per reply sort)
//             C: an index of top-level replies per reply sort, plus one flat list per top-level reply (its branch)
//   reply updates   "folder": postUpdates/<bucket>/<postCid>/replies/<replyCid>
//                   "update": no folder, a reader finds a reply's update by reading the thread's lists
//   folders   fanout and the size at which a folder is sharded
import { BYTES, Cycle, Folder, PagedList, mulberry32 } from "./structures.mjs";

const POST_SORTS = [
    { name: "hot", byScore: true },
    { name: "new", byScore: false },
    { name: "active", byActivity: true }
];
const REPLY_SORTS = [
    { name: "best", byScore: true },
    { name: "new", byScore: false }
];
const KUBO_DEFAULT = { fanout: 256, shardAtBytes: 262_144 };
// Knobs the tuning table turns. indexFanout: children per index node of a paged list. postPagesNameUpdate: whether a
// post page entry names the post's current update ({cid, updateCid}) or only the post ({cid}), in which case a reader
// looks each update up under postUpdates and a change to the post that does not move it leaves its pages alone.
const KNOBS = { indexFanout: 256, postPagesNameUpdate: true };
const pagedList = (id, entries) => new PagedList({ id, entries, indexFanout: KNOBS.indexFanout });

// ---- a board: counts only, plus the structures every publication shares ----
function createBoard({ posts, authors, folders = KUBO_DEFAULT, seed = 1 }) {
    return {
        posts,
        authors,
        folders,
        random: mulberry32(seed),
        bucket: new Folder({ id: "postUpdates", entries: posts, ...folders }),
        authorsFolder: new Folder({ id: "authors", entries: authors, ...folders }),
        postLists: POST_SORTS.map((sort) => pagedList("posts:" + sort.name, posts)),
        threads: new Map(),
        nextId: 0
    };
}

// A thread: `replies` descendants of one post, `topLevel` of them direct replies. Cached by id so a mega thread
// keeps its structures (and their sampled block sizes) across publications.
function thread(board, id, { replies, topLevel }) {
    let cached = board.threads.get(id);
    if (cached && cached.replies === replies) return cached;
    const top = Math.max(1, Math.min(replies, topLevel));
    cached = {
        id,
        replies,
        topLevel: top,
        branch: Math.max(0, Math.round((replies - top) / top)), // descendants under one top-level reply
        flat: REPLY_SORTS.map((sort) => pagedList(`t${id}:${sort.name}`, replies)), // layout B
        top: REPLY_SORTS.map((sort) => pagedList(`t${id}:top:${sort.name}`, top)), // layout C
        folder: new Folder({ id: `t${id}:replies`, entries: replies, ...board.folders })
    };
    if (board.threads.size > 2000) board.threads.clear();
    board.threads.set(id, cached);
    return cached;
}
const branchList = (t, branchId) => pagedList(`t${t.id}:branch${branchId}`, Math.max(1, t.branch));

// ---- pieces of a publication ----
function touchPostInPostLists(cycle, board, postRank, { scoreChanged, bumped }) {
    board.postLists.forEach((list, i) => {
        const sort = POST_SORTS[i];
        const moved = (sort.byScore && scoreChanged) || (sort.byActivity && bumped);
        if (KNOBS.postPagesNameUpdate || moved) cycle.write(list.path(postRank)); // its entry names the new update
        if (moved) cycle.write(list.path(sort.byActivity ? 0 : Math.max(0, postRank - 40))); // and it moved
    });
}
function writePostUpdate(cycle, board, postId) {
    cycle.sign();
    cycle.writeBlock("update:post" + postId, BYTES.update);
    cycle.write(board.bucket.path("post" + postId));
    cycle.writeBlock("postFolder:" + postId, BYTES.postFolder);
}
function writeAuthor(cycle, board, authorId) {
    cycle.writeBlock("author:" + authorId, BYTES.authorRecord);
    cycle.write(board.authorsFolder.path("author" + authorId));
}
// One reply's update changed: its block, and every place that names it
function writeReplyUpdate(cycle, board, t, replyId, { layout, replyUpdates, depth, branchId, rank, scoreChanged }) {
    cycle.sign();
    cycle.writeBlock(`update:t${t.id}:r${replyId}`, BYTES.update);
    if (replyUpdates === "folder") cycle.write(t.folder.path("r" + replyId));
    if (layout === "B") {
        t.flat.forEach((list, i) => {
            cycle.write(list.path(rank));
            if (REPLY_SORTS[i].byScore && scoreChanged) cycle.write(list.path(Math.max(0, rank - 40)));
        });
    } else if (depth === 1) {
        t.top.forEach((list, i) => {
            cycle.write(list.path(rank % t.topLevel));
            if (REPLY_SORTS[i].byScore && scoreChanged) cycle.write(list.path(Math.max(0, (rank % t.topLevel) - 40)));
        });
    } else {
        cycle.write(branchList(t, branchId).path(rank % Math.max(1, t.branch)));
    }
}

// ---- publications ----
const pickAuthor = (board) => Math.floor(board.random() * board.authors);
const recentPostRank = (board) => Math.floor(board.posts * Math.pow(board.random(), 3)); // most activity is on recent posts

function newPost(cycle, board) {
    const postId = "n" + board.nextId++;
    cycle.writeBlock("comment:" + postId, BYTES.comment);
    writePostUpdate(cycle, board, postId);
    for (const list of board.postLists) cycle.write(list.path(0));
    writeAuthor(cycle, board, pickAuthor(board));
}
function votePost(cycle, board) {
    const postId = board.nextId++;
    writePostUpdate(cycle, board, postId);
    touchPostInPostLists(cycle, board, recentPostRank(board), { scoreChanged: true, bumped: false });
    writeAuthor(cycle, board, pickAuthor(board));
}
// A vote on a reply at `depth`, or a new reply there. `t` is the thread; options pick the design.
function replyEvent(cycle, board, t, { kind, depth, layout, replyUpdates }) {
    const replyId = board.nextId++;
    const branchId = Math.floor(board.random() * t.topLevel);
    const rank = Math.floor(board.random() * Math.max(1, t.replies));
    const options = { layout, replyUpdates, depth, branchId, rank };
    if (kind === "newReply") cycle.writeBlock("comment:r" + replyId, BYTES.comment);
    writeReplyUpdate(cycle, board, t, replyId, { ...options, scoreChanged: kind === "vote" });

    // replyCount is signed on every ancestor, so a new reply re-signs the replies above it
    if (kind === "newReply")
        for (let d = depth - 1; d >= 1; d--)
            writeReplyUpdate(cycle, board, t, `anc${replyId}:${d}`, {
                ...options,
                depth: d,
                rank: Math.floor(board.random() * Math.max(1, t.replies)),
                scoreChanged: false
            });
    // Layout C: the branch list changed, so the top-level reply that names it is signed again (a new reply already did)
    if (layout === "C" && depth > 1 && kind === "vote")
        writeReplyUpdate(cycle, board, t, `top${branchId}`, { ...options, depth: 1, rank: branchId, scoreChanged: false });

    // The post names the thread's lists, and counts its replies
    writePostUpdate(cycle, board, "of-t" + t.id);
    touchPostInPostLists(cycle, board, recentPostRank(board), { scoreChanged: false, bumped: kind === "newReply" });
    writeAuthor(cycle, board, pickAuthor(board));
}
function finishCycle(cycle) {
    cycle.sign();
    cycle.writeBlock("communityRecord", BYTES.communityRecord);
    return cycle.totals();
}

// Thread sizes of an ordinary board: fitted to the production board in issue #361 (31% of posts with no reply, a
// heavy tail), scaled so the mean is `repliesPerPost`
function sampleThread(board, repliesPerPost) {
    const u = board.random();
    const replies = Math.max(1, Math.min(200_000, Math.floor((repliesPerPost / 9.4) * 2.7 * (Math.pow(1 - u, -0.86) - 1)) + 1));
    return thread(board, "s" + Math.floor(board.random() * 1e9), { replies, topLevel: Math.ceil(replies * 0.3) });
}
const sampleDepth = (board) => {
    const u = board.random(); // depth profile of the same board
    return u < 0.3 ? 1 : u < 0.56 ? 2 : u < 0.72 ? 3 : u < 0.8 ? 4 : 5 + Math.floor(board.random() * 6);
};

// ---- formatting ----
const kb = (bytes) =>
    bytes >= 10_485_760
        ? (bytes / 1_048_576).toFixed(0) + " MB"
        : bytes >= 1_048_576
          ? (bytes / 1_048_576).toFixed(1) + " MB"
          : (bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0) + " KB";
const count = (n) => (n >= 1e9 ? n / 1e9 + "B" : n >= 1e6 ? n / 1e6 + "M" : n >= 1e3 ? n / 1e3 + "k" : String(n));
function table(title, header, rows) {
    console.log("\n### " + title + "\n");
    console.log("| " + header.join(" | ") + " |");
    console.log("|" + header.map((_, i) => (i === 0 ? " --- " : " ---: ")).join("|") + "|");
    for (const row of rows) console.log("| " + row.join(" | ") + " |");
}
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

// ---- 1. the replies folder: what one changed reply rewrites in it, by thread size ----
function folderTable() {
    const settings = [
        { label: "Kubo default (256 KiB, fanout 256)", fanout: 256, shardAtBytes: 262_144 },
        { label: "sharded at 100 entries, fanout 256", fanout: 256, shardAtBytes: 8_000 },
        { label: "sharded at 100 entries, fanout 16", fanout: 16, shardAtBytes: 8_000 }
    ];
    const sizes = [10, 100, 1_000, 3_000, 3_500, 10_000, 100_000, 1_000_000, 10_000_000];
    const rows = sizes.map((replies) => {
        const cells = settings.map((setting) => {
            const bytes = [];
            const depth = [];
            for (let i = 0; i < 300; i++) {
                const folder = new Folder({ id: `f${replies}:${i}`, entries: replies, ...setting });
                const path = folder.path("reply" + i);
                bytes.push(path.reduce((sum, node) => sum + node.bytes, 0));
                depth.push(path.length);
            }
            return `${kb(mean(bytes))} / ${mean(depth).toFixed(1)}`;
        });
        return [count(replies), ...cells];
    });
    table(
        "Replies folder: bytes rewritten by one changed reply / blocks on its path (also what a reader fetches to look one reply up)",
        ["replies in the thread", ...settings.map((s) => s.label)],
        rows
    );
}

// ---- 2. host cost of one publication, alone in its cycle ----
const SHAPES = [
    {
        name: "ordinary board, 20 replies per post",
        posts: (n) => n / 21,
        authors: (n) => n / 20,
        thread: (b) => sampleThread(b, 20),
        depth: sampleDepth
    },
    { name: "only posts, no replies", posts: (n) => n, authors: (n) => n / 20, thread: null },
    {
        name: "one post holds every reply (depth 1)",
        posts: () => 1000,
        authors: (n) => n / 20,
        thread: (b, n) => thread(b, "mega", { replies: n, topLevel: n }),
        depth: () => 1
    },
    {
        name: "one reply holds every reply (depth 2)",
        posts: () => 1000,
        authors: (n) => n / 20,
        thread: (b, n) => thread(b, "mega", { replies: n, topLevel: 1 }),
        depth: () => 2
    },
    { name: "one author wrote everything", posts: (n) => n / 21, authors: () => 1, thread: (b) => sampleThread(b, 20), depth: sampleDepth },
    {
        name: "every comment by a different author",
        posts: (n) => n / 21,
        authors: (n) => n,
        thread: (b) => sampleThread(b, 20),
        depth: sampleDepth
    }
];
const DESIGNS = [
    { label: "B, folder", layout: "B", replyUpdates: "folder" },
    { label: "B, no folder", layout: "B", replyUpdates: "update" },
    { label: "C, folder", layout: "C", replyUpdates: "folder" },
    { label: "C, no folder", layout: "C", replyUpdates: "update" }
];
function onePublication(shape, comments, design, kind, folders) {
    const board = createBoard({
        posts: Math.max(1, Math.round(shape.posts(comments))),
        authors: Math.max(1, Math.round(shape.authors(comments))),
        folders
    });
    const totals = [];
    for (let i = 0; i < 200; i++) {
        const cycle = new Cycle();
        if (kind === "newPost") newPost(cycle, board);
        else if (kind === "votePost") votePost(cycle, board);
        else
            replyEvent(cycle, board, shape.thread(board, comments), {
                kind: kind === "voteReply" ? "vote" : "newReply",
                depth: shape.depth(board),
                ...design
            });
        totals.push(finishCycle(cycle));
    }
    return {
        bytes: mean(totals.map((t) => t.bytes)),
        blocks: mean(totals.map((t) => t.blocks)),
        signatures: mean(totals.map((t) => t.signatures))
    };
}
function hostTable(folders = { fanout: 16, shardAtBytes: 8_000 }) {
    const sizes = [100_000, 1_000_000, 10_000_000, 100_000_000];
    for (const kind of ["voteReply", "newReply"]) {
        const rows = [];
        for (const shape of SHAPES.filter((s) => s.thread))
            for (const design of DESIGNS) {
                const cells = sizes.map((n) => {
                    const r = onePublication(shape, n, design, kind, folders);
                    return `${kb(r.bytes - BYTES.communityRecord)} / ${r.signatures.toFixed(1)}`;
                });
                rows.push([shape.name, design.label, ...cells]);
            }
        table(
            `Host, one ${kind === "voteReply" ? "vote on a reply" : "new reply"}: bytes rewritten (without the ${kb(BYTES.communityRecord)} community record) / signatures`,
            ["board shape", "design", ...sizes.map(count)],
            rows
        );
    }
    const rows = [];
    for (const kind of ["newPost", "votePost"])
        for (const shape of [SHAPES[0], SHAPES[1]]) {
            const cells = sizes.map((n) => {
                const r = onePublication(shape, n, DESIGNS[0], kind, folders);
                return `${kb(r.bytes - BYTES.communityRecord)} / ${r.signatures.toFixed(1)}`;
            });
            rows.push([kind === "newPost" ? "new post" : "vote on a post", shape.name, ...cells]);
        }
    table(
        "Host, posts: bytes rewritten (without the community record) / signatures",
        ["publication", "board shape", ...sizes.map(count)],
        rows
    );

    // a chain of replies, each answering the one before
    const chainRows = [];
    for (const depth of [30, 1_000, 10_000, 100_000])
        for (const design of [DESIGNS[0], DESIGNS[2]]) {
            const cells = ["vote", "newReply"].map((kind) => {
                const board = createBoard({ posts: 10_000, authors: 5_000, folders });
                const cycle = new Cycle();
                replyEvent(cycle, board, thread(board, "chain", { replies: depth, topLevel: 1 }), { kind, depth, ...design });
                const r = finishCycle(cycle);
                return `${kb(r.bytes - BYTES.communityRecord)} / ${r.signatures}`;
            });
            chainRows.push([count(depth), design.label, ...cells]);
        }
    table(
        "Host, a chain of replies (each answers the one before): bytes / signatures at the bottom of the chain",
        ["chain depth", "design", "vote on the last reply", "new reply at the bottom"],
        chainRows
    );
}

// ---- 2b. where the bytes of one vote on a reply go, and what the knobs change ----
const PARTS = [
    ["the reply's update", /^update:t/],
    ["thread lists", /^t[^:]+:(best|new|top|branch)/],
    ["replies folder", /^t[^:]+:replies/],
    ["the post's update and its postUpdates path", /^(update:post|postUpdates|postFolder)/],
    ["post lists (3 sorts)", /^posts:/],
    ["author record and its path", /^author/]
];
function breakdownTable() {
    const sizes = [100_000, 1_000_000, 10_000_000, 100_000_000];
    const shape = SHAPES[0];
    const folders = { fanout: 16, shardAtBytes: 8_000 };
    const sums = sizes.map((comments) => {
        const board = createBoard({ posts: Math.round(shape.posts(comments)), authors: Math.round(shape.authors(comments)), folders });
        const parts = new Map(PARTS.map(([label]) => [label, 0]));
        for (let i = 0; i < 200; i++) {
            const cycle = new Cycle();
            replyEvent(cycle, board, shape.thread(board), { kind: "vote", depth: shape.depth(board), ...DESIGNS[0] });
            for (const [id, bytes] of cycle.blocks) {
                const part = PARTS.find(([, pattern]) => pattern.test(id));
                parts.set(part[0], parts.get(part[0]) + bytes / 200);
            }
        }
        return parts;
    });
    table(
        "Host, one vote on a reply, ordinary board, design B with the folder: where the bytes go",
        ["part", ...sizes.map(count)],
        PARTS.map(([label]) => [label, ...sums.map((parts) => kb(parts.get(label)))])
    );

    const variants = [
        { label: "index fanout 256, pages name the update", indexFanout: 256, postPagesNameUpdate: true },
        { label: "index fanout 32, pages name the update", indexFanout: 32, postPagesNameUpdate: true },
        { label: "index fanout 32, pages name only the post", indexFanout: 32, postPagesNameUpdate: false }
    ];
    const rows = [];
    for (const variant of variants) {
        Object.assign(KNOBS, variant);
        for (const kind of ["voteReply", "newReply", "votePost"])
            rows.push([
                variant.label,
                kind === "voteReply" ? "vote on a reply" : kind === "newReply" ? "new reply" : "vote on a post",
                ...sizes.map((n) => kb(onePublication(shape, n, DESIGNS[0], kind, folders).bytes - BYTES.communityRecord))
            ]);
    }
    Object.assign(KNOBS, { indexFanout: 256, postPagesNameUpdate: true });
    table(
        "Host, ordinary board, design B with the folder: bytes rewritten under each setting",
        ["setting", "publication", ...sizes.map(count)],
        rows
    );

    // folder fanout: what the host rewrites against how many rounds a reader waits
    const fanoutRows = [];
    for (const fanout of [16, 64, 256]) {
        const setting = { fanout, shardAtBytes: 8_000 };
        const board = createBoard({ posts: 476_190, authors: 500_000, folders: setting });
        const cells = [1_000, 1_000_000].map((replies) => {
            const t = thread(board, "fan" + replies, { replies, topLevel: Math.ceil(replies * 0.3) });
            let bytes = 0;
            let rounds = 0;
            for (let i = 0; i < 200; i++) {
                const path = [...board.bucket.path("post" + i), ...t.folder.path("r" + i)];
                bytes += path.reduce((sum, node) => sum + node.bytes, 0) / 200;
                rounds += (path.length + 3) / 200; // plus the comment, the post folder and the update itself
            }
            return `${kb(bytes)} / ${rounds.toFixed(1)}`;
        });
        fanoutRows.push([String(fanout), ...cells]);
    }
    table(
        "Folder fanout on a 10M-comment board: folder bytes the host rewrites per changed reply / rounds for a reader's direct link to a reply",
        ["fanout", "thread of 1k replies", "thread of 1M replies"],
        fanoutRows
    );
}

// ---- 3. write rate: many publications in one 20 s cycle ----
function rateTable(folders = { fanout: 16, shardAtBytes: 8_000 }) {
    const mixes = [
        { label: "1 new reply", newPosts: 0, newReplies: 1, votes: 0 },
        { label: "AskReddit rate: 2 posts, 38 replies, 400 votes", newPosts: 2, newReplies: 38, votes: 400 },
        { label: "vote storm: 5,000 votes", newPosts: 0, newReplies: 0, votes: 5000 },
        { label: "10x AskReddit: 20 posts, 380 replies, 4,000 votes", newPosts: 20, newReplies: 380, votes: 4000 }
    ];
    const rows = [];
    for (const comments of [1_000_000, 100_000_000, 1_000_000_000])
        for (const mix of mixes) {
            const shape = SHAPES[0];
            const board = createBoard({ posts: Math.round(shape.posts(comments)), authors: Math.round(shape.authors(comments)), folders });
            const cycle = new Cycle();
            for (let i = 0; i < mix.newPosts; i++) newPost(cycle, board);
            for (let i = 0; i < mix.newReplies; i++)
                replyEvent(cycle, board, shape.thread(board), { kind: "newReply", depth: shape.depth(board), ...DESIGNS[0] });
            for (let i = 0; i < mix.votes; i++)
                if (board.random() < 0.2) votePost(cycle, board);
                else replyEvent(cycle, board, shape.thread(board), { kind: "vote", depth: shape.depth(board), ...DESIGNS[0] });
            const r = finishCycle(cycle);
            const events = mix.newPosts + mix.newReplies + mix.votes;
            rows.push([count(comments), mix.label, kb(r.bytes), Math.round(r.blocks), r.signatures, kb(r.bytes / events)]);
        }
    table(
        "Host, one 20 s cycle on an ordinary board (design B with the folder): what the whole cycle rewrites",
        ["comments", "publications in the cycle", "bytes", "blocks", "signatures", "bytes per publication"],
        rows
    );
}

// ---- 4. remote reader ----
// A fetch plan is a list of rounds; a round is the blocks fetched in parallel. Latency 100 ms per round, 10 Mbit/s.
const cost = (rounds) => {
    const bytes = rounds.reduce((sum, round) => sum + round.reduce((s, b) => s + b, 0), 0);
    const blocks = rounds.reduce((sum, round) => sum + round.length, 0);
    return { rounds: rounds.length, blocks, bytes, ms: rounds.length * 100 + (bytes / 1_250_000) * 1000 };
};
const cell = (c) =>
    `${c.rounds} / ${c.blocks} / ${kb(c.bytes)} / ${c.ms < 10_000 ? Math.round(c.ms) + " ms" : (c.ms / 1000).toFixed(0) + " s"}`;
const sequential = (nodes) => nodes.map((node) => [node.bytes]);
const entriesRound = (n) =>
    Array.from({ length: n }, (_, i) => (i % 2 ? BYTES.update : BYTES.comment))
        .concat(Array(n).fill(BYTES.update))
        .slice(0, n * 2);
function readerTable(folders = { fanout: 16, shardAtBytes: 8_000 }) {
    const sizes = [100_000, 1_000_000, 10_000_000, 100_000_000];
    const shape = SHAPES[0];
    const boards = sizes.map((n) => createBoard({ posts: Math.round(shape.posts(n)), authors: Math.round(shape.authors(n)), folders }));
    const rows = [];
    const add = (label, plan) => rows.push([label, ...sizes.map((n, i) => cell(cost(plan(boards[i], n))))]);

    add("front page of a sort", () => [[BYTES.communityRecord]]);
    add("page 100 of a sort (posts 5,000 to 5,050)", (b) => [...sequential(b.postLists[0].path(5_000)), entriesRound(50)]);
    add("the oldest page of a sort", (b) => [...sequential(b.postLists[0].path(b.posts - 1)), entriesRound(50)]);
    add("an old post by its cid, with its update", (b) => [
        [BYTES.comment],
        ...sequential(b.bucket.path("post1")),
        [BYTES.postFolder],
        [BYTES.update]
    ]);
    add("an author's record", (b) => [...sequential(b.authorsFolder.path("author1")), [BYTES.authorRecord]]);
    table(
        "Reader, the board: rounds / blocks / bytes / time at 100 ms per round and 10 Mbit/s",
        ["action", ...sizes.map((n) => count(n) + " comments")],
        rows
    );

    // threads: the size of the thread is what matters, on a 10M-comment board
    const board = createBoard({ posts: 476_190, authors: 500_000, folders });
    const threadSizes = [20, 1_000, 100_000, 1_000_000, 10_000_000];
    const threadRows = [];
    const addThread = (label, plan) => threadRows.push([label, ...threadSizes.map((replies) => cell(cost(plan(replies))))]);
    const flatThread = (replies) => thread(board, "flat" + replies, { replies, topLevel: replies });
    const nestedThread = (replies) => thread(board, "nested" + replies, { replies, topLevel: Math.ceil(replies * 0.3) });
    const shown = (replies) => Math.min(50, replies);

    addThread("open a thread, first screen, layout B", (replies) => {
        const t = nestedThread(replies);
        return [...sequential(t.flat[0].path(0)), entriesRound(shown(replies))];
    });
    addThread("open a thread, first screen, layout C", (replies) => {
        const t = nestedThread(replies);
        const top = Math.min(15, t.topLevel); // 15 top-level replies and their first children make a screen of 50
        const branchPages = Array.from({ length: top }, (_, i) => branchList(t, i).path(0));
        const rounds = [...sequential(t.top[0].path(0)), entriesRound(top)];
        if (t.branch > 0) {
            const deepest = Math.max(...branchPages.map((p) => p.length));
            for (let level = 0; level < deepest; level++) rounds.push(branchPages.filter((p) => p[level]).map((p) => p[level].bytes));
            rounds.push(entriesRound(Math.min(35, top * t.branch)));
        }
        return rounds;
    });
    const toPostFolder = [[BYTES.comment], ...sequential(board.bucket.path("post1")), [BYTES.postFolder]];
    addThread("direct link to one reply, with the replies folder", (replies) => {
        const t = nestedThread(replies);
        return [...toPostFolder, ...sequential(t.folder.path("r1")), [BYTES.update]];
    });
    addThread("direct link to one reply, no folder, layout B", (replies) => {
        const t = nestedThread(replies);
        const list = t.flat[1];
        const index = Array.from({ length: list.indexLevels }, (_, level) => [
            Math.min(list.pages, Math.pow(256, level + 1)) * BYTES.indexEntry
        ]);
        return [...toPostFolder, [BYTES.update], ...index, [replies * BYTES.pageEntry], [BYTES.update]]; // every page, in one round
    });
    addThread("direct link to a depth-2 reply, no folder, layout C", (replies) => {
        const t = nestedThread(replies);
        return [
            ...toPostFolder,
            [BYTES.update],
            [BYTES.comment],
            [t.topLevel * BYTES.pageEntry],
            [BYTES.update],
            [Math.max(1, t.branch) * BYTES.pageEntry],
            [BYTES.update]
        ];
    });
    addThread("same, when the post holds every reply at depth 1", (replies) => {
        const t = flatThread(replies);
        return [...toPostFolder, ...sequential(t.folder.path("r1")), [BYTES.update]];
    });
    table(
        "Reader, threads on a 10M-comment board: rounds / blocks / bytes / time",
        ["action", ...threadSizes.map((n) => count(n) + " replies")],
        threadRows
    );
}

// ---- 5. storage ----
function storageTable() {
    const rows = [];
    for (const design of DESIGNS) {
        const lists =
            design.layout === "B" ? REPLY_SORTS.length * BYTES.pageEntry * 1.02 : (0.3 * REPLY_SORTS.length + 0.7) * BYTES.pageEntry * 1.02;
        const folder = design.replyUpdates === "folder" ? BYTES.dirEntry * 1.15 : 0;
        const perPost =
            (POST_SORTS.length * BYTES.pageEntry * 1.02 + BYTES.dirEntry * 1.15 + BYTES.postFolder) / 21 + BYTES.authorRecord / 20;
        const mutable = BYTES.update + lists + folder + perPost;
        rows.push([
            design.label,
            Math.round(BYTES.comment),
            Math.round(BYTES.update),
            Math.round(lists),
            Math.round(folder),
            Math.round(perPost),
            Math.round(BYTES.comment + mutable),
            kb((BYTES.comment + mutable) * 1e6)
        ]);
    }
    table(
        "Storage in the blockstore, bytes per comment on an ordinary board",
        ["design", "comment", "update", "thread lists", "replies folder", "post lists, post folder, author", "total", "1M comments"],
        rows
    );
}

const only = process.argv[2];
const tables = {
    folder: folderTable,
    host: hostTable,
    breakdown: breakdownTable,
    rate: rateTable,
    reader: readerTable,
    storage: storageTable
};
for (const [name, run] of Object.entries(tables)) if (!only || only === name) run();
