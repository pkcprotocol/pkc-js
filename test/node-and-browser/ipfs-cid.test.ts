// Issue #658: calculateIpfsCid replaced ipfs-only-hash 4 (ipfs-unixfs-importer 7). Every comment, page and
// record CID is this hash, so a single changed byte would break verification of every existing CID.
//
// The expected CIDs below are golden vectors captured from ipfs-only-hash@4.0.0 (`of(content)`) before it
// was removed, using the exact generators in this file. That library will never change, so these are the
// permanent answers. Do not regenerate them from calculateIpfsCid itself. One vector is from kubo instead, see below.
import { describe, it, expect } from "vitest";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import { calculateIpfsCid } from "../../dist/node/ipfs-cid.js";
import validPageFixture from "../fixtures/valid_page.json" with { type: "json" };
import validCommentFixture from "../fixtures/signatures/comment/commentUpdate/valid_comment_ipfs.json" with { type: "json" };

const CHUNK_SIZE = 262144; // 256 KiB, the legacy fixed chunk size
const MAX_CHILDREN_PER_NODE = 174; // the legacy balanced-tree width

// A full chunk whose bytes differ per index, so leaves are not deduplicated into one block
const leaf = (index: number) => {
    const prefix = `leaf-${index}-`;
    return prefix + "abcdefghijklmnopqrstuvwxyz".repeat(Math.ceil(CHUNK_SIZE / 26)).slice(0, CHUNK_SIZE - prefix.length);
};
const leaves = (count: number) => Array.from({ length: count }, (_, index) => leaf(index)).join("");

const goldenVectors: { name: string; content: () => string; cid: string }[] = [
    { name: "hello world", content: () => "hello world", cid: "Qmf412jQZiuVUtdgnB36FXFX7xg5V6KEbSJ4dpQuhkLyfD" },
    { name: "empty", content: () => "", cid: "QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH" },
    { name: "emoji", content: () => "😀🎉👩‍👩‍👧‍👦🏳️‍🌈", cid: "QmYpZXn1yvR9e9gQ2SQEUYrbQGKsLAgMbdMbtn4Y4KBwvG" },
    { name: "CJK", content: () => "日本語のテキスト 中文内容 한국어 텍스트", cid: "Qmdj1QbYSC8ebQjYsKdb6K21DZz6irxw8rNqfykPugPzPz" },
    {
        name: "combining marks",
        content: () => "é ä Z͑ͧ̀ ñ",
        cid: "QmewJVc1MdAfDwmRJJazTwf7id2W7LUcWjyfkc2xqcW1JA"
    },
    { name: "one chunk minus one byte", content: () => "a".repeat(CHUNK_SIZE - 1), cid: "QmdVN4PkHDK1i6UVAqE9r9tM9AtZnh6YcQ6144VESH2z3u" },
    { name: "exactly one chunk", content: () => "a".repeat(CHUNK_SIZE), cid: "Qma81h2ZqbvJW2EQkiVUZ17aSvNWqAtvUPhh8mQBPU8W7c" },
    {
        name: "one chunk plus one byte (single block to multi block)",
        content: () => "a".repeat(CHUNK_SIZE + 1),
        cid: "QmTaxvXcxpzzaatSEEAYr7t3knkJ6DmTVbr8MjJJWLRWpV"
    },
    {
        name: "2-byte UTF-8 char straddling the chunk boundary",
        content: () => "a".repeat(CHUNK_SIZE - 1) + "é",
        cid: "QmYTRg65eh2qo21fi8YyNxwzYSJbFbezF8fEJ4YoiQGTsD"
    },
    {
        name: "exactly 174 leaves (one tree level)",
        content: () => leaves(MAX_CHILDREN_PER_NODE),
        cid: "QmdLM3yr6kJXAXX4ropC7VscsZfjy9gT8U97tWpbushHY2"
    },
    {
        name: "175 leaves (second tree level)",
        content: () => leaves(MAX_CHILDREN_PER_NODE + 1),
        cid: "QmddZQwDuwWUmS6MpUztsJDHbw6vX5xeDEeDjc7F8GQJJ6"
    },
    {
        name: "valid_page.json fixture",
        content: () => JSON.stringify(validPageFixture),
        cid: "QmdvNYmfSd3n9BnmymCExWiriLaPDsF7R7y1aukLAyQga6"
    },
    {
        // This fixture was re-signed in the current record format (issue #669), after ipfs-only-hash was removed, so
        // its vector comes from the other independent implementation: kubo's `add --only-hash --cid-version=0`
        name: "valid_comment_ipfs.json fixture",
        content: () => JSON.stringify(validCommentFixture),
        cid: "QmWfZRQBVrEzyNjX6vjS8edCsnf7jnpdwR4AQYRYXyrAXh"
    }
];

describe("calculateIpfsCid", () => {
    it.each(goldenVectors)("matches ipfs-only-hash 4 for $name", async ({ content, cid }) => {
        expect(await calculateIpfsCid(content())).toBe(cid);
    });

    it("reproduces the cid of every comment in a real page, as verifyPageComment computes it", async () => {
        expect(validPageFixture.comments.length).toBeGreaterThan(0);
        for (const pageComment of validPageFixture.comments)
            expect(await calculateIpfsCid(deterministicStringify(pageComment.comment)!)).toBe(pageComment.commentUpdate.cid);
    });
});
