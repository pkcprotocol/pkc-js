import type {
    CreateCommunityQueryPublicationOptions,
    CommunityQueryChallengeRequestToEncryptType,
    CommunityQueryPubsubMessagePublication
} from "../publications/community-query/types.js";
import {
    CreateCommunityQueryPublicationOptionsWithRefinementSchema,
    CommunityQueryPublicationChallengeRequestToEncryptSchema,
    CommunityQueryPubsubMessagePublicationSchema,
    ModQueueQueryResultSchema
} from "../publications/community-query/schema.js";
import { DecryptedCommunityQueryChallengeVerificationSchema } from "../pubsub-messages/schema.js";
import type { DecryptedCommunityQueryChallengeVerification } from "../pubsub-messages/types.js";
import { ModQueuePageIpfsSchema, PageIpfsSchema } from "../pages/schema.js";
import type { PageIpfs } from "../pages/types.js";
import { CommunityListIpfsLooseSchema, CommunityListIpfsSchema } from "../community-list/schema.js";
import type { CommunityListIpfsType } from "../community-list/types.js";
import { PKCError } from "../pkc-error.js";
import type { messages } from "../errors.js";
import {
    CommentChallengeRequestToEncryptSchema,
    CommentIpfsSchema,
    CommentPubsubMessagePublicationSchema,
    CommentPubsubMessageWithFlexibleAuthorRefinementSchema,
    CommentUpdateSchema,
    CreateCommentOptionsSchema,
    CreateCommentOptionsWithRefinementSchema
} from "../publications/comment/schema.js";
import type { CommentChallengeRequestToEncryptType, CommentIpfsType, CommentUpdateType } from "../publications/comment/types.js";
import {
    crosspostChainDepthUpTo,
    deepestCrosspostChainInCommentUpdateUpTo,
    deepestCrosspostChainInPageUpTo,
    MAX_CROSSPOST_DEPTH
} from "../publications/comment/crosspost-depth.js";
import {
    DecryptedChallengeAnswerSchema,
    DecryptedChallengeSchema,
    DecryptedChallengeVerificationSchema
} from "../pubsub-messages/schema.js";
import {
    CreateNewLocalCommunityUserOptionsSchema,
    CreateRemoteCommunityFunctionArgumentSchema,
    CreateRpcCommunityFunctionArgumentSchema,
    CreateCommunityFunctionArgumentsSchema,
    RpcRemoteCommunityUpdateEventResultSchema,
    CommunityEditOptionsSchema,
    CommunityIpfsSchema
} from "../community/schema.js";
import type {
    CreateNewLocalCommunityUserOptions,
    RpcRemoteCommunityUpdateEventResultType,
    CommunityEditOptions,
    CommunityIpfsType
} from "../community/types.js";
import type { DecryptedChallenge, DecryptedChallengeAnswer, DecryptedChallengeVerification } from "../pubsub-messages/types.js";
import { CidStringSchema, CommunityAddressSchema } from "./schema.js";
import { RpcCommentEventResultSchema, RpcCommentUpdateResultSchema } from "../clients/rpc-client/schema.js";
import { CreatePKCWsServerOptionsSchema, SetNewSettingsPKCWsServerSchema } from "../rpc/src/schema.js";
import type { CreatePKCWsServerOptions, SetNewSettingsPKCWsServer } from "../rpc/src/types.js";
import type { CommentModerationChallengeRequestToEncrypt } from "../publications/comment-moderation/types.js";
import {
    CommentModerationChallengeRequestToEncryptSchema,
    CommentModerationPubsubMessagePublicationSchema,
    CreateCommentModerationOptionsSchema,
    CreateCommentModerationOptionsWithRefinementSchema
} from "../publications/comment-moderation/schema.js";
import type { VoteChallengeRequestToEncryptType } from "../publications/vote/types.js";
import {
    CreateVoteUserOptionsSchema,
    CreateVoteUserOptionsWithRefinementSchema,
    VoteChallengeRequestToEncryptSchema,
    VotePubsubMessagePublicationSchema
} from "../publications/vote/schema.js";
import type { CommentEditChallengeRequestToEncryptType } from "../publications/comment-edit/types.js";
import {
    CommentEditChallengeRequestToEncryptSchema,
    CommentEditPubsubMessagePublicationSchema,
    CommentEditPubsubMessagePublicationWithFlexibleAuthorSchema,
    CreateCommentEditOptionsSchema,
    CreateCommentEditOptionsWithRefinementSchema
} from "../publications/comment-edit/schema.js";
import { PKCUserOptionsSchema } from "../schema.js";
import { forbiddenAuthorKeysInCrosspostChain, forbiddenKeysOf } from "../unknown-props.js";
import { z, type ZodObject, type ZodType } from "zod";
import type {
    CreateCommunityEditPublicationOptions,
    CommunityEditChallengeRequestToEncryptType,
    CommunityEditPubsubMessagePublication
} from "../publications/community-edit/types.js";
import {
    CreateCommunityEditPublicationOptionsSchema,
    CreateCommunityEditPublicationOptionsWithRefinementSchema,
    CommunityEditPublicationChallengeRequestToEncryptSchema,
    CommunityEditPubsubMessagePublicationSchema
} from "../publications/community-edit/schema.js";

// A crosspost chain must be rejected *before* the record reaches a recursive zod parse, not after.
// At roughly 1000 levels the parse overflows the stack and throws a RangeError, which safeParse does
// not convert into a ZodError, so a check placed after it would never run and the RangeError would
// escape as itself. The walk below adds no stack frame per level and stops at the cap. Issue #250.
function _throwIfCrosspostChainExceedsMaxDepth(record: unknown, details: Record<string, unknown>): void {
    if (crosspostChainDepthUpTo(record) > MAX_CROSSPOST_DEPTH)
        throw new PKCError("ERR_CROSSPOST_CHAIN_EXCEEDS_MAX_DEPTH", { ...details, maxCrosspostDepth: MAX_CROSSPOST_DEPTH });
}

function _throwIfPageCrosspostChainsExceedMaxDepth(pageJson: unknown, details: Record<string, unknown>): void {
    if (deepestCrosspostChainInPageUpTo(pageJson) > MAX_CROSSPOST_DEPTH)
        throw new PKCError("ERR_CROSSPOST_CHAIN_EXCEEDS_MAX_DEPTH", { ...details, maxCrosspostDepth: MAX_CROSSPOST_DEPTH });
}

// safeParse turns a ZodError into a PKCError, but zod's parse is itself recursive, and a record
// nested deeply enough makes it throw a RangeError instead — which escapes safeParse as itself.
// The depth guards above close the crosspost route into that, but reply pages nest too, so the
// helpers below report any non-Zod throw as the schema error they already document rather than
// letting it propagate raw out of getComment, Comment.update and page parsing. Issue #250.
function _safeParseWithoutLettingNonZodThrowsEscape<Schema extends ZodType>(
    schema: Schema,
    json: unknown,
    code: keyof typeof messages,
    details: Record<string, unknown>
): ReturnType<Schema["safeParse"]> {
    try {
        return schema.safeParse(json) as ReturnType<Schema["safeParse"]>;
    } catch (e) {
        throw new PKCError(code, { ...details, error: e });
    }
}

export function parseJsonWithPKCErrorIfFails(x: string): any {
    try {
        return JSON.parse(x);
    } catch (e) {
        throw new PKCError("ERR_INVALID_JSON", { error: e, invalidJson: x });
    }
}

export function parseCommunityIpfsSchemaPassthroughWithPKCErrorIfItFails(
    communityIpfs: z.infer<typeof CommunityIpfsSchema>
): CommunityIpfsType {
    const parseRes = CommunityIpfsSchema.loose().safeParse(communityIpfs);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_COMMUNITY_IPFS_SCHEMA", {
            zodError: parseRes.error,
            communityAddress: (communityIpfs as Record<string, unknown>)?.address,
            communityJson: communityIpfs
        });
    else return communityIpfs;
}

export function parseCommentIpfsSchemaWithPKCErrorIfItFails(commentIpfsJson: z.infer<typeof CommentIpfsSchema>): CommentIpfsType {
    _throwIfCrosspostChainExceedsMaxDepth(commentIpfsJson, { commentIpfsJson });
    const parseRes = _safeParseWithoutLettingNonZodThrowsEscape(
        CommentIpfsSchema.loose(),
        commentIpfsJson,
        "ERR_INVALID_COMMENT_IPFS_SCHEMA",
        {
            commentIpfsJson
        }
    );
    if (!parseRes.success) throw new PKCError("ERR_INVALID_COMMENT_IPFS_SCHEMA", { zodError: parseRes.error, commentIpfsJson });
    const forbiddenRecordKeys = forbiddenKeysOf(commentIpfsJson);
    if (forbiddenRecordKeys.length > 0)
        throw new PKCError("ERR_COMMENT_IPFS_INCLUDES_FORBIDDEN_KEY", { forbiddenRecordKeys, commentIpfsJson });
    const forbiddenAuthorKeys = forbiddenKeysOf(commentIpfsJson.author);
    if (forbiddenAuthorKeys.length > 0)
        throw new PKCError("ERR_COMMENT_IPFS_AUTHOR_INCLUDES_FORBIDDEN_KEY", { forbiddenAuthorKeys, commentIpfsJson });
    const forbiddenInCrosspostChain = forbiddenAuthorKeysInCrosspostChain(commentIpfsJson);
    if (forbiddenInCrosspostChain.length > 0)
        throw new PKCError("ERR_CROSSPOST_COMMENT_AUTHOR_INCLUDES_FORBIDDEN_KEY", { forbiddenInCrosspostChain, commentIpfsJson });
    return <CommentIpfsType>commentIpfsJson;
}

export function parseCommunityListSchemaWithPKCErrorIfItFails(
    communityListJson: z.infer<typeof CommunityListIpfsSchema>
): CommunityListIpfsType {
    const parseRes = _safeParseWithoutLettingNonZodThrowsEscape(
        CommunityListIpfsLooseSchema,
        communityListJson,
        "ERR_INVALID_COMMUNITY_LIST_SCHEMA",
        {
            communityListJson
        }
    );
    if (!parseRes.success) throw new PKCError("ERR_INVALID_COMMUNITY_LIST_SCHEMA", { zodError: parseRes.error, communityListJson });
    else return <CommunityListIpfsType>communityListJson;
}

export function parseCommentUpdateSchemaWithPKCErrorIfItFails(commentUpdateJson: z.infer<typeof CommentUpdateSchema>): CommentUpdateType {
    // A CommentUpdate carries reply pages, so a chain can arrive nested inside one rather than on
    // the comment itself, under the same 1MB fetch cap.
    if (deepestCrosspostChainInCommentUpdateUpTo(commentUpdateJson) > MAX_CROSSPOST_DEPTH)
        throw new PKCError("ERR_CROSSPOST_CHAIN_EXCEEDS_MAX_DEPTH", { commentUpdateJson, maxCrosspostDepth: MAX_CROSSPOST_DEPTH });
    const parseRes = _safeParseWithoutLettingNonZodThrowsEscape(
        CommentUpdateSchema.loose(),
        commentUpdateJson,
        "ERR_INVALID_COMMENT_UPDATE_SCHEMA",
        { commentUpdateJson }
    );
    if (!parseRes.success) throw new PKCError("ERR_INVALID_COMMENT_UPDATE_SCHEMA", { zodError: parseRes.error, commentUpdateJson });
    const forbiddenRecordKeys = forbiddenKeysOf(commentUpdateJson);
    if (forbiddenRecordKeys.length > 0)
        throw new PKCError("ERR_COMMENT_UPDATE_INCLUDES_FORBIDDEN_KEY", { forbiddenRecordKeys, commentUpdateJson });
    const forbiddenAuthorKeys = forbiddenKeysOf(commentUpdateJson.author);
    if (forbiddenAuthorKeys.length > 0)
        throw new PKCError("ERR_COMMENT_UPDATE_AUTHOR_INCLUDES_FORBIDDEN_KEY", { forbiddenAuthorKeys, commentUpdateJson });
    return commentUpdateJson;
}

export function parsePageIpfsSchemaWithPKCErrorIfItFails(pageIpfsJson: z.infer<typeof PageIpfsSchema>): PageIpfs {
    _throwIfPageCrosspostChainsExceedMaxDepth(pageIpfsJson, { pageIpfsJson });
    const parseRes = _safeParseWithoutLettingNonZodThrowsEscape(PageIpfsSchema, pageIpfsJson, "ERR_INVALID_PAGE_IPFS_SCHEMA", {
        pageIpfsJson
    });
    if (!parseRes.success) throw new PKCError("ERR_INVALID_PAGE_IPFS_SCHEMA", { zodError: parseRes.error, pageIpfsJson });
    else return pageIpfsJson;
}

export function parseModQueuePageIpfsSchemaWithPKCErrorIfItFails(modQueuePageIpfsJson: z.infer<typeof ModQueuePageIpfsSchema>) {
    _throwIfPageCrosspostChainsExceedMaxDepth(modQueuePageIpfsJson, { modQueuePageIpfsJson });
    const parseRes = _safeParseWithoutLettingNonZodThrowsEscape(
        ModQueuePageIpfsSchema,
        modQueuePageIpfsJson,
        "ERR_INVALID_MODQUEUE_PAGE_IPFS_SCHEMA",
        { modQueuePageIpfsJson }
    );
    if (!parseRes.success) throw new PKCError("ERR_INVALID_MODQUEUE_PAGE_IPFS_SCHEMA", { zodError: parseRes.error, modQueuePageIpfsJson });
    else return modQueuePageIpfsJson;
}

export function parseDecryptedChallengeWithPKCErrorIfItFails(
    decryptedChallengeJson: z.infer<typeof DecryptedChallengeSchema>
): DecryptedChallenge {
    const parseRes = DecryptedChallengeSchema.loose().safeParse(decryptedChallengeJson);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CHALLENGE_DECRYPTED_SCHEMA", { zodError: parseRes.error, decryptedChallengeJson });
    else return decryptedChallengeJson;
}

export function parseDecryptedChallengeVerification(
    decryptedChallengeVerificationJson: z.infer<typeof DecryptedChallengeVerificationSchema>
): DecryptedChallengeVerification {
    const parseRes = DecryptedChallengeVerificationSchema.loose().safeParse(decryptedChallengeVerificationJson);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CHALLENGE_VERIFICATION_DECRYPTED_SCHEMA", {
            zodError: parseRes.error,
            decryptedChallengeVerificationJson
        });
    else return decryptedChallengeVerificationJson;
}

export function parseRpcRemoteCommunityUpdateEventWithPKCErrorIfItFails(rpcRemoteCommunity: RpcRemoteCommunityUpdateEventResultType) {
    const parseRes = RpcRemoteCommunityUpdateEventResultSchema.strip().safeParse(rpcRemoteCommunity);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_RPC_REMOTE_COMMUNITY_SCHEMA", {
            zodError: parseRes.error,
            rpcRemoteCommunity
        });
    else return rpcRemoteCommunity;
}

export function parseCidStringSchemaWithPKCErrorIfItFails(cidString: z.infer<typeof CidStringSchema>) {
    try {
        return CidStringSchema.parse(cidString);
    } catch (e) {
        throw new PKCError("ERR_INVALID_CID_STRING_SCHEMA", {
            zodError: e,
            cidString
        });
    }
}

export function parseRpcCommentUpdateEventWithPKCErrorIfItFails(
    updateResult: z.input<typeof RpcCommentUpdateResultSchema>
): z.infer<typeof RpcCommentUpdateResultSchema> {
    const parseRes = RpcCommentUpdateResultSchema.safeParse(updateResult);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_RPC_COMMENT_UPDATE_SCHEMA", {
            zodError: parseRes.error,
            updateResult
        });
    else return updateResult;
}

export function parseRpcCommentEventWithPKCErrorIfItFails(
    updateResult: z.input<typeof RpcCommentEventResultSchema>
): z.infer<typeof RpcCommentEventResultSchema> {
    // The RPC server has already refused an over-deep chain on the way in, so this is defense in
    // depth rather than the primary gate — but the client is the one that would blow its stack.
    _throwIfCrosspostChainExceedsMaxDepth((updateResult as { comment?: unknown } | undefined)?.comment, { updateResult });
    const parseRes = RpcCommentEventResultSchema.safeParse(updateResult);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_RPC_COMMENT_SCHEMA", {
            zodError: parseRes.error,
            updateResult
        });
    else return updateResult;
}

export function parseCommunityEditPubsubMessagePublicationSchemaWithPKCErrorIfItFails(args: CommunityEditPubsubMessagePublication) {
    const parseRes = CommunityEditPubsubMessagePublicationSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_EDIT_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CommunityEditPubsubMessagePublication"
        });
    else return args;
}

export function parseCommunityQueryPubsubMessagePublicationSchemaWithPKCErrorIfItFails(args: CommunityQueryPubsubMessagePublication) {
    const parseRes = CommunityQueryPubsubMessagePublicationSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_QUERY_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CommunityQueryPubsubMessagePublication"
        });
    else return args;
}

export function parseCreateCommunityQueryPublicationOptionsSchemaWithPKCErrorIfItFails(args: CreateCommunityQueryPublicationOptions) {
    const parseRes = CreateCommunityQueryPublicationOptionsWithRefinementSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_QUERY_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CreateCommunityQueryPublicationOptions"
        });
    else return args;
}

export function parseCommunityQueryChallengeRequestToEncryptSchemaWithPKCErrorIfItFails(
    toEncrypt: z.infer<typeof CommunityQueryPublicationChallengeRequestToEncryptSchema>
): CommunityQueryChallengeRequestToEncryptType {
    const parseRes = CommunityQueryPublicationChallengeRequestToEncryptSchema.loose().safeParse(toEncrypt);
    if (!parseRes.success)
        throw new PKCError("ERR_COMMUNITY_QUERY_INVALID_PUBLICATION_SCHEMA", {
            zodError: parseRes.error,
            toEncrypt
        });
    else return toEncrypt;
}

// `encrypted` of the verification of a communityQuery, once decrypted with the pubsub key of the exchange
export function parseDecryptedCommunityQueryChallengeVerification(
    decryptedChallengeVerificationJson: z.infer<typeof DecryptedCommunityQueryChallengeVerificationSchema>
): DecryptedCommunityQueryChallengeVerification {
    const parseRes = DecryptedCommunityQueryChallengeVerificationSchema.loose().safeParse(decryptedChallengeVerificationJson);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CHALLENGE_VERIFICATION_DECRYPTED_SCHEMA", {
            zodError: parseRes.error,
            decryptedChallengeVerificationJson
        });
    else return decryptedChallengeVerificationJson;
}

// `queryResult`, once decrypted with the signer of the query. `modQueue` is the only query a community answers
export function parseCommunityQueryResultWithPKCErrorIfItFails(queryResult: z.infer<typeof ModQueueQueryResultSchema>) {
    const parseRes = ModQueueQueryResultSchema.safeParse(queryResult);
    if (!parseRes.success) throw new PKCError("ERR_INVALID_COMMUNITY_QUERY_RESULT_SCHEMA", { zodError: parseRes.error, queryResult });
    else return queryResult;
}

export function parseCreateCommunityEditPublicationOptionsSchemaWithPKCErrorIfItFails(args: CreateCommunityEditPublicationOptions) {
    const parseRes = CreateCommunityEditPublicationOptionsWithRefinementSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_EDIT_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CreateCommunityEditPublicationOptions"
        });
    else return args;
}
export function parseDecryptedChallengeAnswerWithPKCErrorIfItFails(
    decryptedChallengeAnswers: z.infer<typeof DecryptedChallengeAnswerSchema>
): DecryptedChallengeAnswer {
    const parseRes = DecryptedChallengeAnswerSchema.safeParse(decryptedChallengeAnswers);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CHALLENGE_ANSWERS", {
            zodError: parseRes.error,
            challengeAnswers: decryptedChallengeAnswers
        });
    else return decryptedChallengeAnswers;
}

export function parseCreatePKCWsServerOptionsSchemaWithPKCErrorIfItFails(
    options: z.infer<typeof CreatePKCWsServerOptionsSchema>
): CreatePKCWsServerOptions {
    const parseRes = CreatePKCWsServerOptionsSchema.safeParse(options);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_PKC_WS_SERVER_OPTIONS_SCHEMA", {
            zodError: parseRes.error,
            // PKCError prints its details in the stack, so the auth key would end up in logs and crash output
            options: { ...options, ...(options?.authKey ? { authKey: "[redacted]" } : {}) }
        });
    else return options;
}

export function parseCommentModerationChallengeRequestToEncryptSchemaWithPKCErrorIfItFails(
    toEncrypt: z.infer<typeof CommentModerationChallengeRequestToEncryptSchema>
): CommentModerationChallengeRequestToEncrypt {
    const parseRes = CommentModerationChallengeRequestToEncryptSchema.loose().safeParse(toEncrypt);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_COMMENT_MODERATION_CHALLENGE_REQUEST_TO_ENCRYPT_SCHEMA", {
            zodError: parseRes.error,
            toEncrypt
        });
    else return toEncrypt;
}

export function parseCommunityEditChallengeRequestToEncryptSchemaWithPKCErrorIfItFails(
    toEncrypt: z.infer<typeof CommunityEditPublicationChallengeRequestToEncryptSchema>
): CommunityEditChallengeRequestToEncryptType {
    const parseRes = CommunityEditPublicationChallengeRequestToEncryptSchema.loose().safeParse(toEncrypt);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_COMMUNITY_EDIT_CHALLENGE_REQUEST_TO_ENCRYPT_SCHEMA", {
            zodError: parseRes.error,
            toEncrypt
        });
    else return toEncrypt;
}

export function parseCommunityEditOptionsSchemaWithPKCErrorIfItFails(
    editOptions: z.infer<typeof CommunityEditOptionsSchema>
): CommunityEditOptions {
    const parseRes = CommunityEditOptionsSchema.safeParse(editOptions);
    if (!parseRes.success)
        throw new PKCError("ERR_COMMUNITY_EDIT_OPTIONS_SCHEMA", {
            zodError: parseRes.error,
            editOptions
        });
    else return editOptions;
}

export function parseCommentChallengeRequestToEncryptSchemaWithPKCErrorIfItFails(
    toEncrypt: z.infer<typeof CommentChallengeRequestToEncryptSchema>
): CommentChallengeRequestToEncryptType {
    const parseRes = CommentChallengeRequestToEncryptSchema.loose().safeParse(toEncrypt);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_COMMENT_CHALLENGE_REQUEST_TO_ENCRYPT_SCHEMA", {
            zodError: parseRes.error,
            toEncrypt
        });
    else return toEncrypt;
}

export function parseVoteChallengeRequestToEncryptSchemaWithPKCErrorIfItFails(
    toEncrypt: z.infer<typeof VoteChallengeRequestToEncryptSchema>
): VoteChallengeRequestToEncryptType {
    const parseRes = VoteChallengeRequestToEncryptSchema.loose().safeParse(toEncrypt);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_VOTE_CHALLENGE_REQUEST_TO_ENCRYPT_SCHEMA", {
            zodError: parseRes.error,
            toEncrypt
        });
    else return toEncrypt;
}

export function parseCommentEditChallengeRequestToEncryptSchemaWithPKCErrorIfItFails(
    toEncrypt: z.infer<typeof CommentEditChallengeRequestToEncryptSchema>
): CommentEditChallengeRequestToEncryptType {
    const parseRes = CommentEditChallengeRequestToEncryptSchema.loose().safeParse(toEncrypt);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_COMMENT_EDIT_CHALLENGE_REQUEST_TO_ENCRYPT_SCHEMA", {
            zodError: parseRes.error,
            toEncrypt
        });
    else return toEncrypt;
}

export function parseCreateNewLocalCommunityUserOptionsSchemaWithPKCErrorIfItFails(
    options: z.infer<typeof CreateNewLocalCommunityUserOptionsSchema>
): CreateNewLocalCommunityUserOptions {
    const parseRes = CreateNewLocalCommunityUserOptionsSchema.safeParse(options);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_NEW_LOCAL_COMMUNITY_USER_OPTIONS", {
            zodError: parseRes.error,
            options
        });
    else return options;
}

export function parseSetNewSettingsPKCWsServerSchemaWithPKCErrorIfItFails(
    settings: z.input<typeof SetNewSettingsPKCWsServerSchema>
): z.input<typeof SetNewSettingsPKCWsServerSchema> {
    const parseRes = SetNewSettingsPKCWsServerSchema.safeParse(settings);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_NEW_WS_SERVER_SETTINGS_SCHEMA", {
            zodError: parseRes.error,
            settings
        });
    else return settings;
}

export function parseCreateCommentModerationOptionsSchemaWithPKCErrorIfItFails(args: z.infer<typeof CreateCommentModerationOptionsSchema>) {
    const parseRes = CreateCommentModerationOptionsWithRefinementSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMENT_MODERATION_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CreateCommentModerationOptions"
        });
    else return args;
}

export function parseCommentModerationPubsubMessagePublicationSchemaWithPKCErrorIfItFails(
    args: z.infer<typeof CommentModerationPubsubMessagePublicationSchema>
) {
    const parseRes = CommentModerationPubsubMessagePublicationSchema.loose().safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMENT_MODERATION_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CommentModerationPubsubMessagePublication"
        });
    else return args;
}

export function parseCreateRemoteCommunityFunctionArgumentSchemaWithPKCErrorIfItFails(
    args: any
): z.infer<typeof CreateRemoteCommunityFunctionArgumentSchema> {
    const parseRes = CreateRemoteCommunityFunctionArgumentSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_REMOTE_COMMUNITY_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args
        });
    else return args;
}

export function parseCreateVoteOptionsSchemaWithPKCErrorIfItFails(args: z.infer<typeof CreateVoteUserOptionsSchema>) {
    const parseRes = CreateVoteUserOptionsWithRefinementSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_VOTE_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CreateVoteOptions"
        });
    else return args;
}

export function parseVotePubsubMessagePublicationSchemaWithPKCErrorIfItFails(args: z.infer<typeof VotePubsubMessagePublicationSchema>) {
    const parseRes = VotePubsubMessagePublicationSchema.loose().safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_VOTE_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "VotePubsubMessagePublication"
        });
    else return args;
}

export function parseCreateCommentEditOptionsSchemaWithPKCErrorIfItFails(args: z.infer<typeof CreateCommentEditOptionsSchema>) {
    const parseRes = CreateCommentEditOptionsWithRefinementSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMENT_EDIT_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CreateCommentEditOptions"
        });
    else return args;
}

export function parseCommentEditPubsubMessagePublicationSchemaWithPKCErrorIfItFails(
    args: z.infer<typeof CommentEditPubsubMessagePublicationSchema>
) {
    const parseRes = CommentEditPubsubMessagePublicationWithFlexibleAuthorSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMENT_EDIT_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CommentEditPubsubMessagePublication"
        });
    else return args;
}

export function parseCreateCommunityFunctionArgumentsSchemaWithPKCErrorIfItFails(
    args: z.infer<typeof CreateCommunityFunctionArgumentsSchema>
) {
    const parseRes = CreateCommunityFunctionArgumentsSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args
        });
    else return args;
}

export function parsePKCUserOptionsSchemaWithPKCErrorIfItFails(args: any): z.infer<typeof PKCUserOptionsSchema> {
    // normally we don't change args, but here we should use parseRes.data because PKCUserOptionsSchema sets a lot of defaults
    const parseRes = PKCUserOptionsSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_PKC_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args
        });
    else return parseRes.data;
}

export function parseCreateRpcCommunityFunctionArgumentSchemaWithPKCErrorIfItFails(
    args: z.infer<typeof CreateRpcCommunityFunctionArgumentSchema>
) {
    const parseRes = CreateRpcCommunityFunctionArgumentSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMUNITY_WITH_RPC_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args
        });
    else return args;
}

export function parseCommentPubsubMessagePublicationWithPKCErrorIfItFails(args: z.infer<typeof CommentPubsubMessagePublicationSchema>) {
    _throwIfCrosspostChainExceedsMaxDepth(args, { args, type: "CommentPubsubMessagePublication" });
    const parseRes = _safeParseWithoutLettingNonZodThrowsEscape(
        CommentPubsubMessageWithFlexibleAuthorRefinementSchema,
        args,
        "ERR_INVALID_CREATE_COMMENT_ARGS_SCHEMA",
        { args, type: "CommentPubsubMessagePublication" }
    );
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMENT_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CommentPubsubMessagePublication"
        });
    else return args;
}

export function parseCreateCommentOptionsSchemaWithPKCErrorIfItFails(args: z.infer<typeof CreateCommentOptionsSchema>) {
    // On the publish side too, so an author building a chain too deep for any client to load finds
    // out locally instead of after burning a challenge.
    _throwIfCrosspostChainExceedsMaxDepth(args, { args, type: "CreateCommentOptions" });
    const parseRes = CreateCommentOptionsWithRefinementSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_CREATE_COMMENT_ARGS_SCHEMA", {
            zodError: parseRes.error,
            args,
            type: "CreateCommentOptions"
        });
    else return args;
}

export function parseCommunityAddressWithPKCErrorIfItFails(args: string) {
    const parseRes = CommunityAddressSchema.safeParse(args);
    if (!parseRes.success)
        throw new PKCError("ERR_INVALID_COMMUNITY_ADDRESS_SCHEMA", {
            zodError: parseRes.error,
            args
        });
    else return args;
}

export type SchemaRowParserOptions = {
    prefix?: string;
    coerceBooleans?: boolean;
    parseJsonStrings?: boolean;
    loose?: boolean;
    validate?: boolean;
};

type ObjectSchema = ZodObject<any, any>;
type SchemaShape = Record<string, ZodType>;

export interface SchemaRowParserResult<Schema extends ObjectSchema> {
    data: z.output<Schema>;
    extras: Record<string, unknown>;
}

export function createSchemaRowParser<Schema extends ObjectSchema>(
    schema: Schema,
    options: SchemaRowParserOptions = {}
): (row: unknown) => SchemaRowParserResult<Schema> {
    const { prefix, coerceBooleans = true, parseJsonStrings = true, loose = true, validate = true } = options;
    const prefixLength = prefix?.length ?? 0;
    const parsedSchema = loose && typeof (schema as any).loose === "function" ? (schema as any).loose() : schema;
    const shape = schema.shape as SchemaShape;
    const schemaKeys = new Set(Object.keys(shape));
    const booleanKeys = coerceBooleans ? collectBooleanKeys(shape) : new Set<string>();
    const jsonKeys = parseJsonStrings ? collectJsonKeys(shape) : new Set<string>();

    return (row) => {
        if (typeof row !== "object" || row === null) {
            throw new TypeError(`Expected row to be an object, received ${typeof row}`);
        }

        const record = row as Record<string, unknown>;
        const schemaInput: Record<string, any> = {};
        const extras: Record<string, any> = {};

        for (const [rawKey, rawValue] of Object.entries(record)) {
            if (prefix && !rawKey.startsWith(prefix)) continue;
            const key = prefix ? rawKey.slice(prefixLength) : rawKey;
            const value = normalizeValue(rawValue, key, booleanKeys, jsonKeys, coerceBooleans, parseJsonStrings, prefix);
            if (schemaKeys.has(key)) schemaInput[key] = value;
            else extras[key] = value;
        }

        if (validate) {
            const data = parsedSchema.parse(schemaInput) as z.output<Schema>;
            return { data, extras };
        }

        return { data: schemaInput as z.output<Schema>, extras };
    };
}

function normalizeValue(
    value: unknown,
    key: string,
    booleanKeys: Set<string>,
    jsonKeys: Set<string>,
    coerceBooleans: boolean,
    parseJsonStrings: boolean,
    prefix?: string
): any {
    if (value === null || value === undefined) return undefined;
    let current: any = value;

    if (coerceBooleans && booleanKeys.has(key)) current = coerceBoolean(current);
    if (parseJsonStrings && jsonKeys.has(key)) current = coerceJson(current, key, prefix);

    return current;
}

// The per-column coercions createSchemaRowParser applies, exposed so a compiled positional mapper (db-row-parser.ts,
// createPositionalCommentRowMapper) reproduces them column for column without the generic per-row key walk.
export function collectSchemaRowCoercions(shape: SchemaShape): { booleanKeys: Set<string>; jsonKeys: Set<string> } {
    return { booleanKeys: collectBooleanKeys(shape), jsonKeys: collectJsonKeys(shape) };
}

export function coerceSchemaRowBoolean(value: unknown): any {
    return coerceBoolean(value);
}

export function coerceSchemaRowJson(value: unknown, key: string, prefix?: string): any {
    return coerceJson(value, key, prefix);
}

function coerceBoolean(value: unknown): any {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") {
        if (value === 0) return false;
        if (value === 1) return true;
        return value;
    }
    if (typeof value === "bigint") {
        if (value === 0n) return false;
        if (value === 1n) return true;
        return value;
    }
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === "0") return false;
        if (normalized === "1") return true;
        if (normalized === "true") return true;
        if (normalized === "false") return false;
    }
    return value;
}

function coerceJson(value: unknown, key: string, prefix?: string): any {
    if (typeof value !== "string") return value;
    const trimmed = value.trim();
    if (trimmed.length === 0) return value;
    try {
        return JSON.parse(trimmed);
    } catch (error) {
        if (error && typeof error === "object") {
            (error as any).details = {
                ...(error as any).details,
                key: prefix ? `${prefix}${key}` : key,
                value: trimmed
            };
        }
        throw error;
    }
}

function collectBooleanKeys(shape: SchemaShape): Set<string> {
    const keys = new Set<string>();
    for (const [key, childSchema] of Object.entries(shape)) if (isBooleanLike(childSchema)) keys.add(key);
    return keys;
}

function collectJsonKeys(shape: SchemaShape): Set<string> {
    const keys = new Set<string>();
    for (const [key, childSchema] of Object.entries(shape)) if (isJsonLike(childSchema)) keys.add(key);
    return keys;
}

function isBooleanLike(schema: ZodType): boolean {
    const base = unwrapSchema(schema);
    const def: any = base?.def;
    if (!def) return false;
    const type = def.type;
    if (type === "boolean") return true;
    if (type === "literal") return typeof def.value === "boolean";
    if (type === "union") return (def.options as ZodType[]).every((option) => isBooleanLike(option));
    if (type === "intersection") {
        const { left, right } = def;
        return isBooleanLike(left) && isBooleanLike(right);
    }
    return false;
}

function isJsonLike(schema: ZodType): boolean {
    const base = unwrapSchema(schema);
    const def: any = base?.def;
    if (!def) return false;
    const type = def.type;
    if (jsonTypeNames.has(type)) return true;
    if (type === "union") {
        const { options } = def as { options: ZodType[] };
        return options.every((option: ZodType) => isJsonLike(option) || isNullish(option));
    }
    if (type === "intersection") {
        const { left, right } = def;
        return isJsonLike(left) || isJsonLike(right);
    }
    if (type === "lazy") return true;
    return false;
}

const jsonTypeNames = new Set(["object", "array", "tuple", "record", "map", "set"]);

function isNullish(schema: ZodType): boolean {
    const base = unwrapSchema(schema);
    const def: any = base?.def;
    if (!def) return false;
    if (def.type === "null") return true;
    if (def.type === "literal") return def.value === null;
    return false;
}

function unwrapSchema(schema: ZodType, seen = new Set<ZodType>()): ZodType {
    if (seen.has(schema)) return schema;
    seen.add(schema);
    const def: any = schema?.def;
    if (!def || !def.type) return schema;
    switch (def.type) {
        case "optional":
        case "nullable":
        case "default":
        case "catch":
        case "readonly":
            return unwrapSchema(def.innerType, seen);
        case "effects":
            return unwrapSchema(def.schema, seen);
        case "lazy":
            return unwrapSchema(def.getter(), seen);
        case "pipe":
            return unwrapSchema(def.out, seen);
        case "brand":
            return unwrapSchema(def.type, seen);
        default:
            return schema;
    }
}
