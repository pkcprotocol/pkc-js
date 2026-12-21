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

// One query per publication: `name` picks it and `options` carries what that query takes, absent when it takes nothing.
// A query is never an empty object, so it survives removeNullUndefinedEmptyObjectsValuesRecursively, which strips empty
// objects from every record before it is signed (an empty `options` is stripped too, and reads as no options).
// `name` is any string and `options` is loose: a query or an option a later version adds must still parse here, so that
// the community is the one to refuse it, with a reason that names the query
export const CommunityQuerySchema = z.strictObject({
    name: z.string().min(1),
    options: z.looseObject({}).optional()
});

export const CreateCommunityQueryPublicationOptionsSchema = CreatePublicationUserOptionsSchema.extend({
    query: CommunityQuerySchema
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
        "result"
    ],
    keys(CommunityQueryPubsubMessagePublicationSchema.shape)
);

// What the community answers, once `queryResult` of the challenge verification is decrypted with the key that signed
// the query. Its shape depends on the query that was asked

// The private mod queue. `stateId` names the state of the queue this answer describes: the same value the community
// publishes as `queries.modQueue.stateId` once its record catches up. `key` opens the pages `pageCids` point to. Both are
// absent when the queue is empty and there is no page, the way a record has no `modQueue` while a public queue is empty
export const ModQueueQueryResultSchema = z.looseObject({
    stateId: z.string().min(1),
    pageCids: z.record(z.string().min(1), CidStringSchema).optional(),
    key: z.string().min(1).optional() // base64 of the 32 bytes AES-256-GCM key
});
