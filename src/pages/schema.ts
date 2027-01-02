import { z } from "zod";
import { CidStringSchema, CommunityAuthorSchema } from "../schema/schema.js";
import { INDEX_NODE_MAX_CHILDREN, PAGE_MAX_ENTRIES } from "./paged-list.js";
import { CommentIpfsSchema, CommentUpdateForChallengeVerificationSchema, CommentUpdateSchema } from "../publications/comment/schema.js";
import { isForbiddenWireName } from "../object-key-util.js";

// Pages schemas here

export const PageIpfsSchema = z.object({
    comments: z.lazy(() => z.object({ comment: CommentIpfsSchema.loose(), commentUpdate: CommentUpdateSchema.loose() }).array()),
    nextCid: CidStringSchema.optional(),
    // Scalable format (issue #778): the totals of the authors of the page's comments, by the public key on their
    // comments. Only the page a community record embeds carries it.
    authors: z.record(z.string(), CommunityAuthorSchema).optional()
});

// Any non-empty sort name a page-sort package declares (settings.pages, #73), except the ones that are not safe as
// plain-object keys on a client (src/object-key-util.ts)
export const SortNameStringSchema = z
    .string()
    .min(1)
    .refine((name) => !isForbiddenWireName(name), {
        message:
            "A sort name cannot start with an underscore, nor be __proto__, constructor or prototype, nor any other key an object inherits (toString, valueOf, ...)"
    });

export const PostSortNameSchema = z
    .enum(["hot", "new", "topHour", "topDay", "topWeek", "topMonth", "topYear", "topAll", "active"])
    .or(SortNameStringSchema); // this is added to allow flexibility

// Comment pages here

export const ReplySortNameSchema = z.enum(["best", "new", "old", "newFlat", "oldFlat"]).or(SortNameStringSchema); // this is added to allow flexiblity;

// TODO combine the two into one schema
export const PostsPagesIpfsSchema = z.object({
    pages: z.record(PostSortNameSchema, PageIpfsSchema), // pre loaded pages
    pageCids: z.record(PostSortNameSchema, CidStringSchema).optional(), // pageCids is optional if all posts can fit in one preloaded page
    // Scalable format (issue #778): the index of each post sort's pages of links
    pageIndexCids: z.record(PostSortNameSchema, CidStringSchema).optional()
});

export const RepliesPagesIpfsSchema = z.object({
    pages: z.record(ReplySortNameSchema, PageIpfsSchema), // pre loaded pages
    pageCids: z.record(ReplySortNameSchema, CidStringSchema).optional(), // pageCids is optional if all replies can fit in one preloaded page
    // Scalable format (issue #778): the index of each reply sort of the post's thread, a flat list of every reply under it
    pageIndexCids: z.record(ReplySortNameSchema, CidStringSchema).optional()
});

export const ModQueuePagesIpfsSchema = z.object({
    pageCids: z.record(SortNameStringSchema, CidStringSchema)
});

export const ModQueuePageIpfsSchema = z.object({
    comments: z.lazy(() =>
        z.object({ comment: CommentIpfsSchema.loose(), commentUpdate: CommentUpdateForChallengeVerificationSchema.loose() }).array()
    ),
    nextCid: CidStringSchema.optional()
});

// ---- The records of the scalable format (issue #778). None of them is signed: each is reached through a cid that
// the signed community record, or a record reached from it, names. ----

// A comment in a list: the comment and the update that was current when the page was written
export const LinkPageEntrySchema = z.object({ cid: CidStringSchema, updateCid: CidStringSchema });

// A page of a post sort or of a thread's reply sort. Where a page ends is decided by its entries (paged-list.ts), so
// a page longer than the maximum was not cut by the rule and is refused.
export const LinkPageIpfsSchema = z.object({ comments: LinkPageEntrySchema.array().max(PAGE_MAX_ENTRIES) });

// A node of the index over a list's pages. A leaf names pages in order. A branch names nodes of the level below, with
// the number of pages under each, so a reader reaches the n-th page without reading the ones before it.
export const PageIndexLeafNodeSchema = z.object({
    leaf: z.literal(true),
    pages: CidStringSchema.array().max(INDEX_NODE_MAX_CHILDREN)
});
export const PageIndexBranchNodeSchema = z.object({
    leaf: z.literal(false),
    pages: CidStringSchema.array().min(1).max(INDEX_NODE_MAX_CHILDREN),
    counts: z.number().int().positive().array()
});
export const PageIndexNodeIpfsSchema = z
    .discriminatedUnion("leaf", [PageIndexLeafNodeSchema, PageIndexBranchNodeSchema])
    .refine((node) => node.leaf || node.counts.length === node.pages.length, {
        message: "A branch node of a page index needs one count for each node it names"
    });

// How a record names its lists: the index of each sort
export const PostsPageIndexCidsSchema = z.record(PostSortNameSchema, CidStringSchema);
export const RepliesPageIndexCidsSchema = z.record(ReplySortNameSchema, CidStringSchema);

// An author's totals in the community, at authors/<the public key on the author's comments>. The fields are the ones
// a comment update carried as author.community before.
export const AuthorRecordIpfsSchema = CommunityAuthorSchema;

// getPage params
export const GetPageParamSchema = z.object({ cid: CidStringSchema });
