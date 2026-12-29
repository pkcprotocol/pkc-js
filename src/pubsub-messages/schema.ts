import { z } from "zod";
import {
    ChallengeAnswersByIndexSchema,
    CreatePublicationUserOptionsSchema,
    PKCTimestampSchema,
    ProtocolVersionSchema,
    UserAgentSchema
} from "../schema/schema.js";
import { VotePubsubMessagePublicationSchema } from "../publications/vote/schema.js";
import { CommentEditPubsubMessagePublicationWithFlexibleAuthorSchema } from "../publications/comment-edit/schema.js";
import {
    CommentIpfsSchema,
    CommentPubsubMessageWithFlexibleAuthorRefinementSchema,
    CommentUpdateForChallengeVerificationSchema
} from "../publications/comment/schema.js";
import { ChallengeFileSchema, ChallengeFromGetChallengeSchema } from "../community/schema.js";
import { keys, omit } from "remeda";
import { CommentModerationPubsubMessagePublicationSchema } from "../publications/comment-moderation/schema.js";
import { CommunityEditPubsubMessagePublicationSchema } from "../publications/community-edit/schema.js";
import { CommunityQueryPubsubMessagePublicationSchema } from "../publications/community-query/schema.js";
import { Uint8ArraySchema, nonNegativeIntStringSchema } from "../schema.js";

const AcceptedChallengeTypeSchema = z.string().min(1);

export const PubsubMessageSignatureSchema = z
    .object({
        signature: Uint8ArraySchema, // (byte string in cbor)
        publicKey: Uint8ArraySchema, // (byte string in cbor) 32 bytes
        type: z.string().min(1),
        signedPropertyNames: z.string().array()
    })
    .strict();

const PubsubMessageBaseSchema = z.object({
    challengeRequestId: Uint8ArraySchema, // (byte string in cbor) // multihash of pubsubmessage.signature.publicKey, each challengeRequestMessage must use a new public key
    signature: PubsubMessageSignatureSchema,
    protocolVersion: ProtocolVersionSchema,
    userAgent: UserAgentSchema,
    timestamp: PKCTimestampSchema
});

export const EncryptedSchema = z
    .object({
        // examples available at https://github.com/pkc/pkc-js/blob/master/docs/encryption.md
        ciphertext: Uint8ArraySchema,
        iv: Uint8ArraySchema,
        tag: Uint8ArraySchema,
        type: z.string().min(1)
    })
    .strict();

// publication with community author that are added by community when they respond to publication, or emit an event

// Challenge Request message

export const ChallengeRequestMessageSchema = PubsubMessageBaseSchema.extend({
    type: z.literal("CHALLENGEREQUEST"),
    encrypted: EncryptedSchema, // Will decrypt to DecryptedChallengeRequestSchema
    acceptedChallengeTypes: AcceptedChallengeTypeSchema.array().optional()
}).strict();

export const DecryptedChallengeRequestPublicationSchema = z.object({
    comment: CommentPubsubMessageWithFlexibleAuthorRefinementSchema.optional(),
    vote: VotePubsubMessagePublicationSchema.loose().optional(),
    commentEdit: CommentEditPubsubMessagePublicationWithFlexibleAuthorSchema.loose().optional(),
    commentModeration: CommentModerationPubsubMessagePublicationSchema.loose().optional(),
    communityEdit: CommunityEditPubsubMessagePublicationSchema.loose().optional(),
    communityQuery: CommunityQueryPubsubMessagePublicationSchema.loose().optional()
});

// ChallengeRequestMessage.encrypted.ciphertext decrypts to JSON, with these props
export const DecryptedChallengeRequestSchema = DecryptedChallengeRequestPublicationSchema.merge(
    CreatePublicationUserOptionsSchema.shape.challengeRequest.unwrap()
);

export const ChallengeRequestMessageSignedPropertyNames = keys(omit(ChallengeRequestMessageSchema.shape, ["signature"]));
// Challenge message

export const ChallengeInChallengePubsubMessageSchema = z
    .object({
        challenge: z.string(),
        type: z.lazy(() => ChallengeFromGetChallengeSchema.shape.type),
        caseInsensitive: z.lazy(() => ChallengeFileSchema.shape.caseInsensitive)
    })
    .strict();

export const ChallengeMessageSchema = PubsubMessageBaseSchema.extend({
    type: z.literal("CHALLENGE"),
    encrypted: EncryptedSchema // Will decrypt to DecryptedChallengeSchema
}).strict();

export const DecryptedChallengeSchema = z
    .object({
        // challenge index => challenge. Only the challenges that still need an answer, so the keys can be sparse.
        challenges: z
            .record(nonNegativeIntStringSchema, ChallengeInChallengePubsubMessageSchema)
            .refine((challenges) => Object.keys(challenges).length > 0, "a CHALLENGE must contain at least one challenge")
    })
    .strict();
export const ChallengeMessageSignedPropertyNames = keys(omit(ChallengeMessageSchema.shape, ["signature"]));

// Challenge answer

export const ChallengeAnswerMessageSchema = PubsubMessageBaseSchema.extend({
    type: z.literal("CHALLENGEANSWER"),
    encrypted: EncryptedSchema // Will decrypt to DecryptedChallengeAnswerSchema
}).strict();

export const DecryptedChallengeAnswerSchema = z
    .object({
        challengeAnswers: ChallengeAnswersByIndexSchema // keyed by the challenge index of each CHALLENGE entry, for example { "0": "2+2=4", "2": "1+7=8" }
    })
    .strict();

export const ChallengeAnswerMessageSignedPropertyNames = keys(omit(ChallengeAnswerMessageSchema.shape, ["signature"]));

// Challenge Verification

export const ChallengeVerificationMessageSchema = PubsubMessageBaseSchema.extend({
    type: z.literal("CHALLENGEVERIFICATION"),
    challengeSuccess: z.boolean(),
    challengeErrors: z.record(nonNegativeIntStringSchema, z.string()).optional(), // challenge index => challenge error
    reason: z.string().optional(),
    encrypted: EncryptedSchema.optional() // Will decrypt to DecryptedChallengeVerificationSchema
}).strict();

export const DecryptedChallengeVerificationSchema = z
    .object({
        comment: CommentIpfsSchema.loose(),
        commentUpdate: CommentUpdateForChallengeVerificationSchema.loose()
    })
    .strict();

// An `encrypted` envelope carried inside JSON, so its bytes are base64 strings
export const EncryptedEncodedSchema = z
    .object({
        ciphertext: z.string().min(1),
        iv: z.string().min(1),
        tag: z.string().min(1),
        type: z.string().min(1)
    })
    .strict();

// What `encrypted` decrypts to in the verification of a communityQuery (issue #717). `queryResult` is encrypted once
// more, to the key made for that one query (`communityQuery.encryption.publicKey`), so only its maker can read the answer.
// Whoever merely runs the exchange with its own pubsub key, such as an RPC server, forwards it unread. It decrypts to
// the result of the query that was asked, ModQueueQueryResultSchema for `modQueue`
export const DecryptedCommunityQueryChallengeVerificationSchema = z
    .object({
        queryResult: EncryptedEncodedSchema
    })
    .strict();

export const ChallengeVerificationMessageSignedPropertyNames = keys(omit(ChallengeVerificationMessageSchema.shape, ["signature"]));

// Handling challenges for community
