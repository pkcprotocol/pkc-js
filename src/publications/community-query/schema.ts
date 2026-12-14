import { z } from "zod";
import {
    CidStringSchema,
    CreatePublicationUserOptionsSchema,
    JsonSignatureSchema,
    PublicationBaseBeforeSigning,
    hasAtLeastOneCommunityIdentifier,
    atLeastOneCommunityIdentifierMessage
} from "../../schema/schema.js";
import { difference, keys, mapToObj, omit } from "remeda";
import { keysToOmitFromSignedPropertyNames } from "../../signer/constants.js";

// query name => `true`, or the options of that query once a query has any. A query without options is `true` and not
// `{}` because an empty object does not survive on the wire: every record is stripped of them before it is signed
// (removeNullUndefinedEmptyObjectsValuesRecursively), so `{ modQueue: {} }` would be signed and sent as no query at all.
// Loose on both levels: a query name or an option a later version adds must still parse here, so that the community is
// the one to refuse it, with a reason that names the query
export const CommunityQueryOptionsSchema = z
    .literal(true)
    .or(z.looseObject({}).refine((options) => Object.keys(options).length > 0, "the options of a query cannot be empty, use true"));

export const CommunityQueriesSchema = z
    .record(z.string().min(1), CommunityQueryOptionsSchema)
    .refine((queries) => Object.keys(queries).length > 0, "a communityQuery must contain at least one query");

export const CreateCommunityQueryPublicationOptionsSchema = CreatePublicationUserOptionsSchema.extend({
    queries: CommunityQueriesSchema
}).strict();

export const CreateCommunityQueryPublicationOptionsWithRefinementSchema = CreateCommunityQueryPublicationOptionsSchema.refine(
    hasAtLeastOneCommunityIdentifier,
    atLeastOneCommunityIdentifierMessage
);

export const CommunityQueryPublicationSignedPropertyNames = keys(
    omit(CreateCommunityQueryPublicationOptionsSchema.shape, keysToOmitFromSignedPropertyNames)
);

const communityQueryPublicationPickOptions = <Record<(typeof CommunityQueryPublicationSignedPropertyNames)[number] | "signature", true>>(
    mapToObj([...CommunityQueryPublicationSignedPropertyNames, "signature"], (x) => [x, true])
);

// Will be used by the community when parsing request.communityQuery
export const CommunityQueryPubsubMessagePublicationSchema = CreateCommunityQueryPublicationOptionsSchema.merge(PublicationBaseBeforeSigning)
    .extend({
        signature: JsonSignatureSchema,
        author: PublicationBaseBeforeSigning.shape.author.unwrap().loose().optional()
    })
    .pick(communityQueryPublicationPickOptions)
    .strict();

export const CommunityQueryPublicationChallengeRequestToEncryptSchema = CreateCommunityQueryPublicationOptionsSchema.shape.challengeRequest
    .unwrap()
    .extend({
        communityQuery: CommunityQueryPubsubMessagePublicationSchema.loose()
    });

export const CommunityQueryPublicationPubsubReservedFields = difference(
    [
        ...keys(CommunityQueryPublicationChallengeRequestToEncryptSchema.shape),
        "shortCommunityAddress",
        "communityAddress",
        "communityPublicKey",
        "communityName",
        "state",
        "publishingState",
        "signer",
        "clients",
        "nameResolved",
        "results"
    ],
    keys(CommunityQueryPubsubMessagePublicationSchema.shape)
);

// What the community answers, per query, once `queryResults` of the challenge verification is decrypted with the key
// that signed the query

// The private mod queue. `stateId` names the state of the queue this answer describes: the same value the community
// publishes as `queries.modQueue.stateId` once its record catches up. `key` opens the pages `pageCids` point to. Both are
// absent when the queue is empty and there is no page, the way a record has no `modQueue` while a public queue is empty
export const ModQueueQueryResultSchema = z.looseObject({
    stateId: z.string().min(1),
    pageCids: z.record(z.string().min(1), CidStringSchema).optional(),
    key: z.string().min(1).optional() // base64 of the 32 bytes AES-256-GCM key
});

export const CommunityQueryResultsSchema = z.looseObject({
    modQueue: ModQueueQueryResultSchema.optional()
});
