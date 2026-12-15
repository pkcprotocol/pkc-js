import { z } from "zod";
import type { Logger } from "@pkcprotocol/pkc-logger";
import {
    AuthorAddressSchema,
    ChallengeAnswerStringSchema,
    CidStringSchema,
    CreateSignerSchema,
    FlairSchema,
    JsonSignatureSchema,
    PKCTimestampSchema,
    ProtocolVersionSchema,
    SignerWithAddressPublicKeySchema,
    CommunityAddressSchema,
    isIpnsName,
    nonNegativeIntStringSchema
} from "../schema/schema.js";
import { ModQueuePagesIpfsSchema, PostsPagesIpfsSchema, SortNameStringSchema } from "../pages/schema.js";
import type { LocalCommunity } from "../runtime/node/community/local-community.js";
import type { ChallengeValidationCommunity } from "./types.js";
import type { PageIpfs, PageSortReplyEntry } from "../pages/types.js";
import type { AuthorIdentityMatcher } from "../runtime/node/community/local-community/author-identity.js";
import { difference, isEmpty, keys, omit } from "remeda";
import type { DecryptedChallengeRequestMessageTypeWithCommunityAuthor } from "../pubsub-messages/types.js";
import { messages } from "../errors.js";
import { isStringDomain } from "../domain-util.js";
import { isKeyAddress } from "../key-address.js";

// Other props of Community Ipfs here
export const CommunityEncryptionSchema = z.looseObject({
    type: z.string().min(1), // https://github.com/plebbit/plebbit-js/blob/master/docs/encryption.md
    publicKey: SignerWithAddressPublicKeySchema.shape.publicKey // 32 bytes base64 string (same as community.signer.publicKey)
});

export const CommunityRoleNames = z.enum(["owner", "admin", "moderator"]);
export const CommunityRoleSchema = z.looseObject({
    role: CommunityRoleNames.or(z.string().min(1))
});

// A role is granted to a domain name or to a key address, nothing else: any other string could never match a signer
export const CommunityRoleKeySchema = AuthorAddressSchema.refine(
    (key) => isStringDomain(key) || isKeyAddress(key),
    messages.ERR_ROLE_KEY_IS_NOT_A_NAME_OR_KEY_ADDRESS
);

export const PubsubTopicSchema = z.string().min(1);

export const CommunitySuggestedSchema = z.looseObject({
    // values suggested by the community owner, the client/user can ignore them without breaking interoperability
    primaryColor: z.string().optional(),
    secondaryColor: z.string().optional(),
    avatarUrl: z.string().min(1).optional(),
    bannerUrl: z.string().min(1).optional(),
    backgroundUrl: z.string().min(1).optional(),
    language: z.string().optional(),
    uiType: z.string().optional() // how the owner suggests clients render this community, e.g. "author" for a profile; never affects validation or loading
    // TODO: menu links, wiki pages, sidebar widgets
});

export const CommunityFeaturesSchema = z.looseObject({
    // any boolean that changes the functionality of the community, add "no" in front if doesn't default to false
    noVideos: z.boolean().optional(), // Block all comments with video links
    noSpoilers: z.boolean().optional(), // Author can't set spoiler = true on any comment
    noImages: z.boolean().optional(), // Block all comments with image links
    noVideoReplies: z.boolean().optional(), // Block only replies with video links
    noSpoilerReplies: z.boolean().optional(), // Author can't set spoiler = true on replies
    noImageReplies: z.boolean().optional(), // Block only replies with image links
    noReplyLinks: z.boolean().optional(), // Block all replies that have a link field set
    noPolls: z.boolean().optional(), // Not impllemented
    noCrossposts: z.boolean().optional(), // Reject comments carrying a crosspost. Inbound only: it does not stop this community's comments being crossposted elsewhere
    // Longest crosspost chain this community accepts, counted as the number of embedded records (a plain crosspost is 1).
    // Absent means the protocol cap MAX_CROSSPOST_DEPTH. A value above it is clamped down to it, never up: clients enforce
    // the hard cap on every ingest path, so a community accepting deeper chains would publish comments nobody can load.
    // Deliberately not bounded by the schema, so a value from a future protocol version doesn't fail the whole record.
    maxCrosspostDepth: z.number().int().nonnegative().optional(),
    noNestedReplies: z.boolean().optional(), // No nested replies, like old school forums and 4chan. Maximum depth is 1
    noArchive: z.boolean().optional(), // No archive, like 4chan /b/. Mods can't archive posts that aren't already archived (commentModeration.archived = true)
    safeForWork: z.boolean().optional(), // Informational flag indicating this community is safe for work
    authorFlairs: z.boolean().optional(), // Authors can choose their own author flairs (otherwise only mods can)
    requireAuthorFlairs: z.boolean().optional(), // Force authors to choose an author flair before posting
    postFlairs: z.boolean().optional(), // Authors can choose their own post flairs (otherwise only mods can)
    requirePostFlairs: z.boolean().optional(), // Force authors to choose a post flair before posting
    noMarkdownImages: z.boolean().optional(), // Don't allow embedding images in markdown content (![alt](url) or <img> tags)
    noMarkdownVideos: z.boolean().optional(), // Don't allow embedding videos in markdown content (![alt](video-url), <video> or <iframe> tags)
    noMarkdownAudio: z.boolean().optional(), // Don't allow embedding audio in markdown content (![alt](audio-url) or <audio> tags)
    noAudio: z.boolean().optional(), // Block all comments with audio links
    noAudioReplies: z.boolean().optional(), // Block only replies with audio links
    markdownImageReplies: z.boolean().optional(), // Not implemented
    markdownVideoReplies: z.boolean().optional(), // Not implemented
    noPostUpvotes: z.boolean().optional(), // Not allowed to publish a vote=1 to comment with depth = 0
    noReplyUpvotes: z.boolean().optional(), // not allowed to publish a vote=1 to comment with depth > 0
    noPostDownvotes: z.boolean().optional(), // not allowed to publish a vote=-1 to comment with depth = 0
    noReplyDownvotes: z.boolean().optional(), // not allowed to publish a vote=-1 to comment with depth > 0
    noUpvotes: z.boolean().optional(), // Not allowed to publish a vote=1
    noDownvotes: z.boolean().optional(), // Not allowed to publish a vote=-1
    requirePostLink: z.boolean().optional(), // post.link must be defined and a valid https url
    requirePostLinkIsMedia: z.boolean().optional(), // post.link must be of media (audio, video, image)
    requireReplyLink: z.boolean().optional(), // reply.link must be defined and a valid https url
    requireReplyLinkIsMedia: z.boolean().optional(), // reply.link must be of media (audio, video, image)
    // Most items a post's or reply's comment.gallery may have. Galleries are off unless the owner sets these: absent or 0
    // rejects any comment with a gallery. There is no default, so clients read the field to know whether to offer one.
    maxPostGalleryItems: z.number().int().nonnegative().optional(),
    maxReplyGalleryItems: z.number().int().nonnegative().optional(),
    pseudonymityMode: z.enum(["per-post", "per-reply", "per-author"]).optional() // Controls author address anonymization: per-post (new address each post), per-reply (new address each reply), per-author (consistent address)
});

// Local community challenge here (Challenges API)

export const ChallengeOptionInputSchema = z.looseObject({
    option: z.string(), // option property name, e.g. characterCount
    label: z.string(), // option title, e.g. Character Count
    default: z.string().optional(), // option default value, e.g. "10"
    description: z.string().optional(), // e.g. Amount of characters of the captcha
    placeholder: z.string().optional(), // the value to display if the input field is empty, e.g. "10"
    required: z.boolean().optional() // If this is true, the challenge option is required, the challenge will throw without it
}); // should be flexible

// `comment` and `commentUpdate` are typed as loose records here — allowed-key validation happens in
// validateChallengeResultExtras during aggregation, so we can emit a precise PKCError with
// {challengeIndex, offendingKey} instead of a generic Zod failure.
export const ChallengeResultSchema = z
    .object({
        success: z.literal(true),
        comment: z.looseObject({}).optional(),
        commentUpdate: z.looseObject({}).optional()
    })
    .or(
        z.object({
            success: z.literal(false),
            error: z.string(),
            reason: z.string().optional()
        })
    );

export const ChallengeFromGetChallengeSchema = z
    .object({
        challenge: z.string(), // e.g. '2 + 2'
        verify: z.function({ input: [z.lazy(() => ChallengeAnswerStringSchema)], output: z.promise(ChallengeResultSchema) }),
        type: z.string().min(1),
        caseInsensitive: z.boolean().optional()
    })
    .strict();

export const ResultOfGetChallengeSchema = ChallengeFromGetChallengeSchema.or(ChallengeResultSchema);

export const ChallengeExcludeCommunitySchema = z
    .object({
        addresses: CommunityAddressSchema.array().nonempty(), // list of community addresses that can be used to exclude
        maxCommentCids: z.number().nonnegative().int(), // maximum amount of comment cids that will be fetched to check
        postScore: z.number().int().optional(),
        replyScore: z.number().int().optional(),
        firstCommentTimestamp: PKCTimestampSchema.optional() // exclude if author account age is greater or equal than now - firstCommentTimestamp
    })
    .strict();

const excludePublicationFieldSchema = z.boolean().optional(); // can be true or undefined

export const ChallengeExcludePublicationTypeSchema = z
    .looseObject({
        post: excludePublicationFieldSchema,
        reply: excludePublicationFieldSchema,
        vote: excludePublicationFieldSchema,
        commentEdit: excludePublicationFieldSchema,
        commentModeration: excludePublicationFieldSchema,
        communityEdit: excludePublicationFieldSchema,
        communityQuery: excludePublicationFieldSchema
    })
    .refine(
        (args) => !isEmpty(JSON.parse(JSON.stringify(args))), // is it empty object {} or {field: undefined}? throw if so
        messages.ERR_CAN_NOT_SET_EXCLUDE_PUBLICATION_TO_EMPTY_OBJECT
    );

// An exclude names the author identity it means explicitly (issue #267):
// - publicKeys: key-derived author addresses (the runtime author.publicKey), matched against the publication signature
// - names: domains, resolved at match time (regardless of pkc.resolveAuthorNames) and required to resolve to the signer
// The former conflated `exclude.address` (matched lexically against `name || signerAddress`) and the pre-v42 `exclude.role`
// are rejected when an owner writes settings (ChallengeExcludeSettingSchema below). The shared ChallengeExcludeSchema stays
// loose so a client on this version can still parse records published by communities that have not upgraded yet: there
// the old fields pass through unused, they never grant anything.
export const ChallengeExcludePublicKeySchema = AuthorAddressSchema.refine(
    (address) => !isStringDomain(address),
    messages.ERR_CHALLENGE_EXCLUDE_PUBLIC_KEYS_MUST_NOT_BE_DOMAIN
).refine((address) => isKeyAddress(address), messages.ERR_KEY_ADDRESS_IS_NOT_BASE58BTC);
export const ChallengeExcludeNameSchema = AuthorAddressSchema.refine(
    (name) => isStringDomain(name),
    messages.ERR_CHALLENGE_EXCLUDE_NAMES_MUST_BE_DOMAIN
);

export const ChallengeExcludeSchema = z.looseObject({
    community: ChallengeExcludeCommunitySchema.optional(),
    postScore: z.number().int().optional(),
    replyScore: z.number().int().optional(),
    postCount: z.number().nonnegative().int().optional(),
    replyCount: z.number().nonnegative().int().optional(),
    firstCommentTimestamp: PKCTimestampSchema.optional(),
    challenges: z.number().nonnegative().int().array().optional(),
    roles: CommunityRoleSchema.shape.role.array().nonempty().optional(),
    publicKeys: ChallengeExcludePublicKeySchema.array().nonempty().optional(),
    names: ChallengeExcludeNameSchema.array().nonempty().optional(),
    rateLimit: z.number().nonnegative().int().optional(),
    rateLimitChallengeSuccess: z.boolean().optional(),
    publicationType: ChallengeExcludePublicationTypeSchema.optional()
});

// Private settings input only (community.settings.challenges[x].exclude[y]). Rejecting the removed fields here, and not on
// the record schema, keeps old community records loadable while making a stale owner config fail loudly instead of
// silently becoming an exclude that matches nobody (a pending-approval challenge that no longer exempts moderators).
export const ChallengeExcludeSettingSchema = ChallengeExcludeSchema.refine(
    (exclude) => !("address" in exclude),
    messages.ERR_CHALLENGE_EXCLUDE_ADDRESS_FIELD_REMOVED
).refine((exclude) => !("role" in exclude), messages.ERR_CHALLENGE_EXCLUDE_ROLE_FIELD_RENAMED);

export const CommunityChallengeSettingSchema = z
    .object({
        // the private settings of the challenge (community.settings.challenges)
        path: z.string().optional(), // (only if name is undefined) the path to the challenge js file, used to get the props ChallengeFile {optionInputs, type, getChallenge}
        name: z.string().optional(), // (only if path is undefined) the challengeName from PKC.challenges to identify it
        options: z.record(z.string(), z.string()).optional(), //{ [optionPropertyName: string]: string } the options to be used to the getChallenge function, all values must be strings for UI ease of use
        // The option names this owner chose to publish in community.challenges[i].publicOptions. Private is
        // the default, so an owner who sets nothing publishes nothing. Only options that are actually set in
        // `options` are emitted. See docs/protocol/challenge-settings.md.
        publicOptions: z.string().array().optional(),
        exclude: ChallengeExcludeSettingSchema.array().nonempty().optional(), // singular because it only has to match 1 exclude, the client must know the exclude setting to configure what challengeCommentCids to send
        description: z.string().optional(), // describe in the frontend what kind of challenge the user will receive when publishing
        pendingApproval: z.boolean().optional()
    })
    .strict()
    .refine((challengeData) => challengeData.path || challengeData.name, "Path or name of challenge has to be defined");

// A logger handed to an extension point (issue #493): a child of the community's logger, so a package's lines carry the
// community's tags and land in the pkc instance's buffer. Required everywhere, the validate hooks included (issue #625):
// core always passes one, so a package logs through it without keeping a logger of its own as a fallback.
const LoggerArgSchema = z.custom<Logger>((value) => typeof value === "function", { message: "log must be a pkc-logger Logger" });

// A challenge's own entry is community.settings.challenges[challengeIndex], or the challengeSettings its factory received.
// The hooks take no challengeSettings of their own, so there is one place to read it from (issue #650).
export const GetChallengeArgsSchema = z.object({
    challengeRequestMessage: z.custom<DecryptedChallengeRequestMessageTypeWithCommunityAuthor>(), // no need to validate because extra props may be there
    challengeIndex: z.number().int().nonnegative(), // this challenge's entry is community.settings.challenges[challengeIndex]
    // This challenge's own pre-answer from challengeRequestMessage.challengeAnswers, undefined when the author sent none
    // for this index. Optional so a challenge package written against an older core still type-checks. Issue #567.
    challengeAnswer: z.string().optional(),
    community: z.custom<LocalCommunity>(),
    // Decides whether a configured identity string (a listed address, a domain) refers to this publication's
    // author, binding a domain to the signer rather than to the publisher-controlled author.address. Shared
    // across the whole challenge request so the author's domain is resolved at most once. Optional so a
    // challenge package written against an older core still type-checks; built-in challenges always receive
    // it. See docs/protocol/challenge-authoring.md and issues #267, #353, #354.
    authorIdentityMatcher: z.custom<AuthorIdentityMatcher>().optional(),
    // The exchange's logger (issue #493): the community's child tagged with its publicKey and the publication's
    // signature and this challenge's challengeIndex, under the challenge's own namespace. Required (issue #625).
    log: LoggerArgSchema,
    // Aborted when the community ends this exchange before it is decided: the community was edited or stopped (issue
    // #656). Its `reason` is the error. A challenge may pass it to its own slow work (a fetch) to stop early; one that
    // ignores it is correct too, since the community discards whatever it returns after the abort. Optional so a
    // challenge package written against an older core still type-checks; core always passes it.
    abortSignal: z.custom<AbortSignal>().optional()
});

export const ValidateChallengeSettingsArgsSchema = z.object({
    // The community in the state the creation or edit would produce, as a frozen copy (issue #649). Declared here
    // because zod strips undeclared keys from a parsed function's input.
    community: z.custom<ChallengeValidationCommunity>(),
    // The entry being validated is community.settings.challenges[challengeIndex] (issue #650)
    challengeIndex: z.number().int().nonnegative(),
    log: LoggerArgSchema
});

// Loose, not strict: an unknown key here would be a parse error, and a parse error takes community
// startup down. A challenge package that ships a newer optional key (see #283's validateChallengeSettings)
// must still load on an older node, so unknown keys are ignored instead of fatal. The tradeoff is that a
// misspelled *optional* export (e.g. `descriptio`) is now silently ignored rather than reported.
export const ChallengeFileSchema = z.looseObject({
    // the result of the function exported by the challenge file
    optionInputs: ChallengeOptionInputSchema.array().optional(), // the options inputs fields to display to the user
    type: ChallengeFromGetChallengeSchema.shape.type,
    challenge: ChallengeFromGetChallengeSchema.shape.challenge.optional(), // some challenges can be static and asked before the user publishes, like a password for example
    caseInsensitive: z.boolean().optional(), // challenge answer capitalization is ignored, informational only option added by the challenge file
    description: z.string().optional(), // describe what the challenge does to display in the UI
    getChallenge: z.function({
        input: [GetChallengeArgsSchema],
        output: z.promise(ResultOfGetChallengeSchema)
    }),
    // Optional semantic validation of the owner's settings.challenges[challengeIndex], for the checks only the challenge can
    // make (does `matches` parse as JSON, does every regexp compile). Core already enforces the mechanical
    // things optionInputs describes, so a challenge with nothing semantic to check omits this.
    // Sync and no network: it runs on every community start and every edit, so an async validator hitting a third
    // party would turn that third party's outage into a startup problem and a refused edit. Rejection is a throw of anything at all,
    // so a package needs no pkc-js import; core wraps it in a PKCError with code
    // ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED. It runs on creation, on every edit whatever the edit changes, and on
    // start, and receives the community so a challenge can refuse one it cannot work with (issue #649).
    // See docs/protocol/challenge-authoring.md.
    validateChallengeSettings: z.function({ input: [ValidateChallengeSettingsArgsSchema], output: z.void() }).optional()
});

export const CommunityChallengeSchema = z.looseObject({
    exclude: ChallengeExcludeSchema.array().nonempty().optional(),
    description: ChallengeFileSchema.shape.description,
    challenge: ChallengeFileSchema.shape.challenge,
    type: ChallengeFileSchema.shape.type,
    caseInsensitive: ChallengeFileSchema.shape.caseInsensitive,
    pendingApproval: z.boolean().optional(),
    // The subset of settings.challenges[i].options the owner opted into publishing, by naming them in
    // settings.challenges[i].publicOptions. Omitted entirely when the owner published nothing.
    publicOptions: z.record(z.string(), z.string()).optional()
});
export const ChallengeFileFactoryArgsSchema = z.object({
    challengeSettings: CommunityChallengeSettingSchema,
    log: LoggerArgSchema // the caller's child under `challenge:<name>`, tagged with challengeIndex (issues #493, #625)
});

export const ChallengeFileFactorySchema = z.function({ input: [ChallengeFileFactoryArgsSchema], output: ChallengeFileSchema });

// Local community page sorts here (settings.pages, issue #73)

// One entry of settings.pages.posts / settings.pages.replies. Mirrors CommunityChallengeSettingSchema: the file
// (by registry name or path) supplies the default wire key (its sortName), which the entry may replace with its own
// `sortName`; options are strings only, like challenge options, so a config UI can reuse the same renderer and lists
// are comma-separated by package convention.
export const CommunityPageSortSettingSchema = z
    .object({
        path: z.string().optional(), // (only if name is undefined) the path to the page sort js file
        name: z.string().optional(), // (only if path is undefined) the key in PKC.pageSorts (built-ins plus installed packages)
        // The key this entry publishes under (posts.pages / posts.pageCids / community.pageSorts, or replies.*), replacing
        // the file's own sortName. Lets one file be listed more than once per scope, e.g. two windowed `top` (issue #483)
        sortName: SortNameStringSchema.optional(),
        options: z.record(z.string(), z.string()).optional(), // passed to the file unstripped; maxAge, pinnedFirst and exclude* are reserved keys pkc-js also reads
        preloaded: z.boolean().optional(), // embed this sort's first page in the record (community.posts.pages / commentUpdate.replies.pages). Default false
        privateOptions: z.string().array().optional() // option names withheld from community.pageSorts; everything else set in `options` is published
    })
    .strict()
    .refine((pageSortSetting) => pageSortSetting.path || pageSortSetting.name, "Path or name of page sort has to be defined");

export const CommunityPagesSettingsSchema = z
    .object({
        posts: CommunityPageSortSettingSchema.array().optional(), // unset = today's nine post sorts with hot preloaded; [] = no posts feed
        replies: CommunityPageSortSettingSchema.array().optional() // unset = today's five reply sorts with best preloaded; [] = no reply pages
    })
    .strict();

export const PageSortFileFactoryArgsSchema = z.object({
    pageSortSettings: CommunityPageSortSettingSchema,
    log: LoggerArgSchema // the caller's child under `page-sort:<name>` (issues #493, #625)
});

export const PageSortScopeSchema = z.enum(["posts", "replies"]);

export const PageSortFileSchema = z.looseObject({
    // the result of the function exported by the page sort file
    sortName: SortNameStringSchema, // the default key under posts.pages / posts.pageCids (or replies.*); an entry's own sortName overrides it
    description: z.string().optional(), // describe what the sort does, published in community.pageSorts
    optionInputs: ChallengeOptionInputSchema.array().optional(), // same shape as challenges: string options only
    scope: PageSortScopeSchema.optional(), // undefined = usable under both posts and replies
    flat: z.boolean().optional(), // reply sorts only: sort the flattened descendant subtree instead of the direct replies
    defaultOptions: z.record(z.string(), z.string()).optional(), // merged under settings.pages[].options (the entry wins); how topWeek fixes its own maxAge
    // The scorer (docs/protocol/page-sorts.md, "Writing a page sort file"). Per comment, sync, from what the page entry
    // carries: the comment and its CommentUpdate with the nested `replies` stripped, so a file never mistakes the
    // preloaded slice for the reply set. Higher scores sort first; equal scores keep the community's order; `null`
    // declines the comment from this sort's pages (pinned or not), touching nothing else. The same function runs on
    // the community and on a client re-sorting a page, so a client reproduces the community's order.
    //
    // `requireReplies`: the file also receives `replies`, every descendant of the scored comment that survives the
    // sort's exclusion options, as one flat list of page entries (parentCid and depth are on each comment for a file
    // that wants the tree). The community builds it from the database; a client re-sorting a page passes what it
    // walked from the reply pages. A file without the flag never sees `replies` and costs nothing beyond the entry
    // itself.
    requireReplies: z.boolean().optional(),
    score: z.function({
        input: [
            z.object({
                comment: z.custom<PageIpfs["comments"][number]["comment"]>(),
                commentUpdate: z.custom<PageIpfs["comments"][number]["commentUpdate"]>(), // `replies` stripped at runtime
                options: z.record(z.string(), z.string()),
                baseTimestamp: z.number(),
                replies: z.custom<PageSortReplyEntry>().array().optional()
            })
        ],
        output: z.number().nullable()
    }),
    // Sync semantic validation of the entry, same contract as ChallengeFile.validateChallengeSettings
    validatePageSortSettings: z
        .function({ input: [z.object({ pageSortSettings: CommunityPageSortSettingSchema, log: LoggerArgSchema })], output: z.void() })
        .optional()
});

export const PageSortFileFactorySchema = z.function({ input: [PageSortFileFactoryArgsSchema], output: PageSortFileSchema });

// What a community publishes about each configured sort (community.pageSorts), keyed by sortName. Mirrors
// community.challenges[i]: enough for a client to tell the built-in `active` from a package that reuses the
// name, and to re-sort locally with the same package when the board fits in one chunk (docs/protocol/page-sorts.md,
// "Client side").
export const CommunityPageSortSchema = z.looseObject({
    name: z.string().optional(), // the PKC.pageSorts key for name: entries; omitted for path: entries
    description: PageSortFileSchema.shape.description,
    // Every option the sort runs with, minus the names listed in privateOptions: the scope's reserved defaults,
    // then the file's defaultOptions, then the entry's options. The reserved options (maxAge, pinnedFirst, exclude*)
    // are always here, so a client knows exactly how the page's comment set was filtered without knowing pkc-js's
    // defaults. Omitted only when nothing is left.
    publicOptions: z.record(z.string(), z.string()).optional()
});

export const CommunityPageSortsSchema = z
    .object({
        posts: z.record(SortNameStringSchema, CommunityPageSortSchema).optional(),
        replies: z.record(SortNameStringSchema, CommunityPageSortSchema).optional()
    })
    .strict();

// Community actual schemas here

// The anchor (An) of a delegated community: the identity keypair whose private half (As) never
// reaches the node running the community. publicKey here is the B58 IPNS name, the same
// representation community.publicKey uses, NOT the base64 raw key that signer.publicKey and
// encryption.publicKey carry. See docs/protocol/delegated-ipns.md.
// anchor.publicKey becomes the delegated community's address, so an invalid value here would otherwise
// only surface much later, inside peerIdFromString during publishAnchorRecord, long after the community
// was created and keyed by it. Validate it as the IPNS name it has to be, at creation.
export const CommunityAnchorSchema = z
    .object({ publicKey: z.string().refine((arg) => isIpnsName(arg) && isKeyAddress(arg), messages.ERR_ANCHOR_PUBLIC_KEY_IS_INVALID) })
    .strict();

// settings.modQueue: whether the comments waiting for approval are published (issue #717). "public" publishes them in
// the record's `modQueue`, as every community did before. "private" keeps them out of the record and answers them to the
// `modQueue` communityQuery. Stored explicitly on every community: creation and every edit that carries settings write
// it, "private" when they leave it out, so no settings object makes a queue public without saying so
export const CommunityModQueueVisibilitySchema = z.enum(["private", "public"]);
export const CommunityModQueueSettingsSchema = z.object({ visibility: CommunityModQueueVisibilitySchema }).strict();

// settings.queries: per query name, how the community answers a communityQuery (issue #717). For `modQueue`, `roles`
// are the roles that may ask, every role of the community when omitted. It configures the query only: whether the mod
// queue is private, and so whether the query is answered at all, is settings.modQueue.visibility
export const CommunityQueriesSettingsSchema = z
    .object({
        modQueue: z
            .object({
                roles: CommunityRoleSchema.shape.role.array().nonempty().optional()
            })
            .strict()
            .optional()
    })
    .strict();

// The roles that may read a private mod queue when settings.queries.modQueue names none
export const defaultModQueueQueryRoles = CommunityRoleNames.options;

// community.queries: what the record publishes about them. `stateId` is a random value the community replaces whenever
// its private mod queue changes, present also when the queue is empty: a moderator's client watches it in the record
// and sends a query only when it changed. It is not derived from the queue, so it says nothing about what is in it.
// Loose on both levels, for the queries and fields a later version adds
export const CommunityRecordQueriesSchema = z.looseObject({
    modQueue: z
        .looseObject({
            roles: z.string().min(1).array(),
            stateId: z.string().min(1)
        })
        .optional()
});

export const CommunityIpfsSchema = z
    .object({
        posts: PostsPagesIpfsSchema.optional(),
        modQueue: ModQueuePagesIpfsSchema.optional(),
        challenges: CommunityChallengeSchema.array(),
        signature: JsonSignatureSchema,
        encryption: CommunityEncryptionSchema,
        name: z.string().min(1).optional(), // domain name of the community (e.g. "memes.bso"); address is now instance-only
        // The community's signed anchor claim (#257): present exactly when the community is delegated.
        // The record is signed by the minter, but the identity readers address is the anchor — this
        // field is what lets a reader who reached the record through the minter (or any non-anchor
        // hop) recover the true identity. On a chain load the claim must equal ipnsHops[0], enforced
        // in verifyCommunity. See docs/protocol/delegated-ipns.md.
        anchor: CommunityAnchorSchema.optional(),
        createdAt: PKCTimestampSchema,
        updatedAt: PKCTimestampSchema,
        pubsubTopic: PubsubTopicSchema.optional(),
        statsCid: CidStringSchema.optional(),
        protocolVersion: ProtocolVersionSchema,
        postUpdates: z.record(nonNegativeIntStringSchema, CidStringSchema).optional(),
        title: z.string().optional(),
        description: z.string().optional(),
        roles: z.record(CommunityRoleKeySchema, CommunityRoleSchema).optional(),
        rules: z.string().array().optional(),
        lastPostCid: CidStringSchema.optional(),
        lastCommentCid: CidStringSchema.optional(),
        features: CommunityFeaturesSchema.optional(),
        suggested: CommunitySuggestedSchema.optional(),
        flairs: z.record(z.string(), FlairSchema.array()).optional(),
        // Present exactly when settings.pages is set (issue #73). Older clients parse records loosely and ignore it.
        pageSorts: CommunityPageSortsSchema.optional(),
        // The queries this community answers to a communityQuery, derived from settings.queries (issue #717). Absent
        // when it answers none. Older clients parse records loosely and ignore it.
        queries: CommunityRecordQueriesSchema.optional()
    })
    .strict();

export const CommunitySignedPropertyNames = keys(omit(CommunityIpfsSchema.shape, ["signature"]));

// This is object transmitted by RPC server to RPC client when it's fetching a remote community
// When resetInstance is true, community/updateCid are absent — the client should clear its state
export const RpcRemoteCommunityUpdateEventResultSchema = z.object({
    community: CommunityIpfsSchema.loose().optional(),
    resetInstance: z.boolean().optional(),
    runtimeFields: z
        .object({
            updateCid: CidStringSchema.optional(),
            updatingState: z.custom<LocalCommunity["updatingState"]>().optional(),
            newPublicKey: z.string().optional(),
            nameResolved: z.boolean().optional(),
            ipnsHops: z.array(z.string()).optional()
        })
        .passthrough()
});
// At least one of address, name, or publicKey must be provided to identify the community

export const CreateRemoteCommunityOptionsSchema = CommunityIpfsSchema.partial()
    .extend({
        address: CommunityAddressSchema.optional(), // instance-only, computed as name || publicKey if not provided
        publicKey: z.string().min(1).optional(), // B58 IPNS name (e.g. 12D3KooW...)
        posts: CommunityIpfsSchema.shape.posts.or(PostsPagesIpfsSchema.pick({ pageCids: true })),
        updateCid: CidStringSchema.optional()
    })
    .strict()
    .refine((opts) => opts.address || opts.name || opts.publicKey, "At least one of address, name, or publicKey must be provided");

// Local Community schemas

export const CommunitySettingsSchema = z
    .object({
        fetchThumbnailUrls: z.boolean().optional(),
        fetchThumbnailUrlsProxyUrl: z.string().optional(), // TODO should we validate this url?
        challenges: CommunityChallengeSettingSchema.array().optional(), // If empty array it will remove all challenges
        maxPendingApprovalCount: z.number().int().nonnegative().optional(),
        purgeDisapprovedCommentsOlderThan: z.number().int().nonnegative().optional(),
        // Read-only community: don't run the challenge/publication pubsub topic and omit pubsubTopic
        // from the published record, so readers know not to attempt a challenge exchange (issue #229)
        disablePubsubChallengeExchange: z.boolean().optional(),
        // Which page sorts to generate and which to embed (issue #73). Unset generates exactly what an
        // unconfigured community generates today. See docs/protocol/page-sorts.md.
        pages: CommunityPagesSettingsSchema.optional(),
        // Whether the mod queue is published or private (issue #717)
        modQueue: CommunityModQueueSettingsSchema.optional(),
        // Who may ask each communityQuery (issue #717). The `modQueue` query is answered while the mod queue is private
        queries: CommunityQueriesSettingsSchema.optional()
    })
    .strict();

const CommunityRoleToEditSchema = CommunityRoleSchema.or(z.undefined()); // when we pass undefined we're removing the role

const CommunityRolesToEditSchema = z.record(CommunityRoleKeySchema, CommunityRoleToEditSchema);

export const CommunityEditOptionsSchema = CommunityIpfsSchema.pick({
    flairs: true,
    name: true,
    title: true,
    description: true,
    roles: true,
    rules: true,
    pubsubTopic: true,
    features: true,
    suggested: true
})
    .extend({
        address: CommunityAddressSchema.optional(), // backward compat for community.edit({ address: "domain.bso" })
        settings: CommunitySettingsSchema.optional(),
        roles: CommunityRolesToEditSchema.optional()
    })
    .partial()
    .strict();

// These are the options to create a new local community, provided by user

export const CreateNewLocalCommunityUserOptionsSchema = CommunityEditOptionsSchema.omit({ address: true })
    .extend({
        signer: CreateSignerSchema.optional(),
        // Delegated community: the node generates its own minter signer (Mn/Ms) and this anchor is
        // the community's identity. Mutually exclusive with signer, enforced in pkc.createCommunity
        // rather than here so this schema stays a plain object the parsed-options schema can extend.
        anchor: CommunityAnchorSchema.optional(),
        roles: CommunityIpfsSchema.shape.roles
    })
    .strict();

// These are the options that go straight into _createLocalCommunity, create a new brand local community. This is after parsing of pkc-js
export const CreateNewLocalCommunityParsedOptionsSchema = CreateNewLocalCommunityUserOptionsSchema.extend({
    address: SignerWithAddressPublicKeySchema.shape.address,
    signer: SignerWithAddressPublicKeySchema
}).strict();

// | CreateNewLocalCommunityUserOptions
// | CreateRemoteCommunityOptions
// | RemoteCommunityJsonType
// | CommunityIpfsType
// | InternalCommunityType
// | RemoteCommunity
// | RpcLocalCommunity
// | RpcRemoteCommunity
// | LocalCommunity = {}

export const CreateRemoteCommunityFunctionArgumentSchema = CreateRemoteCommunityOptionsSchema.or(CommunityIpfsSchema.loose());

export const CreateRpcCommunityFunctionArgumentSchema = CreateRemoteCommunityFunctionArgumentSchema.or(
    CreateNewLocalCommunityUserOptionsSchema
);

export const CreateCommunityFunctionArgumentsSchema = CreateNewLocalCommunityUserOptionsSchema.or(
    CreateRemoteCommunityFunctionArgumentSchema
);

// pkc.listCommunities()

export const ListOfCommunitiesSchema = CommunityAddressSchema.array();

// community.export()

export const ExportCommunityUserOptionsSchema = z
    .object({
        includePrivateKey: z.boolean().optional(),
        exportPath: z.string().min(1).optional(),
        signal: z.custom<AbortSignal>((v) => v === undefined || (typeof v === "object" && v !== null && "aborted" in v)).optional()
    })
    .strict();

// community.exportCommunityModLogs()

export const ExportCommunityModLogsOptionsSchema = z.object({
    startTimestamp: z.number().int().optional(),
    endTimestamp: z.number().int().optional(),
    commentCid: z.string().min(1).optional(),
    limit: z.number().int().positive().optional(), // omit for unlimited; must be >= 1 when provided
    order: z.enum(["ASC", "DESC"]).optional() // default "DESC" (newest first), ordered by timestamp
});

export const CommunityExportRecordErrorSchema = z
    .object({
        code: z.string(),
        message: z.string()
    })
    .strict();

// Public per the design: progress is the only state indicator; size/sha256/url present
// when progress === 1; error present when the export failed (cancellation included).
export const CommunityExportRecordSchema = z
    .object({
        exportId: z.string().uuid(),
        name: z.string().optional(),
        publicKey: z.string(),
        includePrivateKey: z.boolean(),
        progress: z.number().min(0).max(1),
        size: z.number().int().nonnegative().optional(),
        sha256: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        url: z.string().optional(),
        error: CommunityExportRecordErrorSchema.optional()
    })
    .strict()
    .superRefine((rec, ctx) => {
        if (rec.progress !== 1 || rec.error) return;
        for (const field of ["size", "sha256", "url"] as const) {
            if (rec[field] === undefined)
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [field],
                    message: `${field} must be present when progress === 1 and no error is set`
                });
        }
    });

export const CommunityExportRecordsSchema = CommunityExportRecordSchema.array();

// Reserved fields

// TODO should make the array of class props typed
export const CommunityIpfsReservedFields = difference(
    [
        "cid",
        "shortCid",
        "updateCid",
        "shortUpdateCid",
        // runtime: name || publicKey. A record names itself with `name` only (issue #669)
        "address",
        "shortAddress",
        "nameResolved",
        "ipnsHops",
        "anchor",
        // derived by the client from the address it loaded; a record that signed them would pick the pubsub topic
        "ipnsName",
        "ipnsPubsubTopic",
        "ipnsPubsubTopicRoutingCid",
        "raw",
        "shortCommunityAddress",
        "deleted",
        "signer",
        "state",
        "clients",
        "startedState",
        "settings",
        "editable",
        "publishingState",
        "updatingState",
        "started",
        "exports",
        // getCommunity() argument, never part of a record (issue #275)
        "abortSignal",
        // runtime marker for a deferred warm-start key-migration announcement (issue #197) — a wire
        // record carrying this key would otherwise reach the instance via the unknown-props
        // (extraProps) assignment and plant a signed, attacker-controlled migration announcement
        "_pendingWarmStartKeyMigration",
        // runtime dedup of the last refused name-mismatched record: a wire record carrying it would silence
        // the refusal of a later record with that updatedAt
        "_lastRefusedRecordUpdatedAt",
        // runtime name hint for an instance loaded by key: a wire record carrying it would make the instance resolve a
        // name of the record's choosing
        "_nameToResolveBeforeFirstRecord"
    ],
    keys(CommunityIpfsSchema.shape)
);
