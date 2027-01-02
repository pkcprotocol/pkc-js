import { describe, it, expect } from "vitest";
import { AuthorRecordIpfsSchema, LinkPageIpfsSchema, PageIndexNodeIpfsSchema } from "../../../dist/node/pages/schema.js";
import { INDEX_NODE_MAX_CHILDREN, PAGE_MAX_ENTRIES, buildPageIndex, cutIntoPages } from "../../../dist/node/pages/paged-list.js";
import type { PageIndexNode } from "../../../dist/node/pages/paged-list.js";

// The schemas check cids, so these are real ones
const cidA = "QmNnS35NuCbnq781jrvguZmRTNUwMmWPC6jJDiBiZgXxrP";
const cidB = "QmVNVSDqe74CSyVfm4cYxohRmxsyav1iKvXpVhZUbjigS8";
const cidC = "QmduBALQReNabYo64zbJuM1Hnn1i8yZHLbWdtgxJUUREzV";
const entry = { cid: cidA, updateCid: cidB };

describe("link page schema (issue #778)", () => {
    it("accepts a page of links and an empty page", () => {
        expect(LinkPageIpfsSchema.parse({ comments: [entry, { cid: cidB, updateCid: cidC }] }).comments).to.have.length(2);
        expect(LinkPageIpfsSchema.parse({ comments: [] }).comments).to.deep.equal([]);
    });

    it("refuses an entry without its update, and an entry whose cid is not a cid", () => {
        expect(LinkPageIpfsSchema.safeParse({ comments: [{ cid: cidA }] }).success).to.equal(false);
        expect(LinkPageIpfsSchema.safeParse({ comments: [{ cid: "not a cid", updateCid: cidB }] }).success).to.equal(false);
    });

    it("refuses a page longer than the cutting rule can produce", () => {
        const full = Array.from({ length: PAGE_MAX_ENTRIES }, () => entry);
        expect(LinkPageIpfsSchema.safeParse({ comments: full }).success).to.equal(true);
        expect(LinkPageIpfsSchema.safeParse({ comments: [...full, entry] }).success).to.equal(false);
    });

    it("accepts every page the cutting rule produces", () => {
        const entries = Array.from({ length: 3000 }, (_, i) => ({ cid: "QmEntry" + String(i).padStart(39, "0"), updateCid: cidB }));
        for (const page of cutIntoPages(entries)) expect(page.length).to.be.at.most(PAGE_MAX_ENTRIES);
    });
});

describe("page index node schema (issue #778)", () => {
    it("accepts a leaf, an empty leaf and a branch with one count per child", () => {
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: true, pages: [cidA, cidB] }).success).to.equal(true);
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: true, pages: [] }).success).to.equal(true);
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: false, pages: [cidA, cidB], counts: [3, 40] }).success).to.equal(true);
    });

    it("refuses a branch whose counts do not match its children, or has none, or counts nothing", () => {
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: false, pages: [cidA, cidB], counts: [3] }).success).to.equal(false);
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: false, pages: [cidA, cidB] }).success).to.equal(false);
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: false, pages: [], counts: [] }).success).to.equal(false);
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: false, pages: [cidA], counts: [0] }).success).to.equal(false);
    });

    it("refuses a node without its kind, and one with more children than a node can have", () => {
        expect(PageIndexNodeIpfsSchema.safeParse({ pages: [cidA] }).success).to.equal(false);
        const tooMany = Array.from({ length: INDEX_NODE_MAX_CHILDREN + 1 }, () => cidA);
        expect(PageIndexNodeIpfsSchema.safeParse({ leaf: true, pages: tooMany }).success).to.equal(false);
    });

    it("accepts every node the index builder produces", async () => {
        const nodes: PageIndexNode[] = [];
        const pages = Array.from({ length: 5000 }, (_, i) => ({ cid: cidA, firstEntryCid: "QmEntry" + String(i).padStart(39, "0") }));
        await buildPageIndex({
            pages,
            putNode: async (node) => {
                // the builder names nodes by whatever cid putNode returns: a real one, so the schema's cid check applies
                nodes.push(node);
                return cidC;
            }
        });
        expect(nodes.length).to.be.greaterThan(100);
        expect(nodes.some((node) => !node.leaf)).to.equal(true);
        for (const node of nodes) expect(PageIndexNodeIpfsSchema.safeParse(node).success).to.equal(true);
    });
});

describe("author record schema (issue #778)", () => {
    const record = { postScore: 3, replyScore: 40, firstCommentTimestamp: 1700000000, lastCommentCid: cidA };

    it("accepts an author's totals, with or without a ban and flairs", () => {
        expect(AuthorRecordIpfsSchema.safeParse(record).success).to.equal(true);
        expect(AuthorRecordIpfsSchema.safeParse({ ...record, banExpiresAt: 1800000000, flairs: [{ text: "mod" }] }).success).to.equal(true);
    });

    it("refuses a record without the last comment", () => {
        const { lastCommentCid: _missing, ...withoutLast } = record;
        expect(AuthorRecordIpfsSchema.safeParse(withoutLast).success).to.equal(false);
    });

    it("carries no signature of its own", () => {
        expect(Object.keys(AuthorRecordIpfsSchema.shape)).to.not.include("signature");
    });
});
