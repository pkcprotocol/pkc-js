import { z } from "zod";
import {
    CommunityQueryPublicationChallengeRequestToEncryptSchema,
    CommunityQueryPublicationSignedPropertyNames,
    CommunityQueryPubsubMessagePublicationSchema,
    CreateCommunityQueryPublicationOptionsSchema,
    ModQueueQueryResultSchema
} from "./schema.js";
import type { JsonSignature, SignerType } from "../../signer/types.js";
import type { JsonOfClass, RuntimeAuthorWithCommentUpdateType } from "../../types.js";
import type CommunityQuery from "./community-query.js";

export type CreateCommunityQueryPublicationOptions = z.infer<typeof CreateCommunityQueryPublicationOptionsSchema>;

export type CommunityQueryChallengeRequestToEncryptType = z.infer<typeof CommunityQueryPublicationChallengeRequestToEncryptSchema>;

export type CommunityQueryJson = JsonOfClass<CommunityQuery>;

export interface CommunityQueryPublicationOptionsToSign extends Omit<CommunityQueryPubsubMessagePublication, "signature"> {
    signer: SignerType;
    communityAddress: string;
}

export interface CommunityQueryPublicationSignature extends JsonSignature {
    signedPropertyNames: typeof CommunityQueryPublicationSignedPropertyNames;
}

export type CommunityQueryPubsubMessagePublication = z.infer<typeof CommunityQueryPubsubMessagePublicationSchema>;

export interface CommunityQueryPublicationPubsubMessageWithCommunityAuthor extends CommunityQueryPubsubMessagePublication {
    author: RuntimeAuthorWithCommentUpdateType;
}

export type ModQueueQueryResult = z.infer<typeof ModQueueQueryResultSchema>;

// The wire form of the answer, as the community encrypts it to the key of the query. One member per query name
export type CommunityQueryResultWire = ModQueueQueryResult;

// The answer as the query keeps it in `raw.queryResult`: without the key of the pages, which stays in memory only
export type CommunityQueryResultWithoutKey = {
    [K in keyof CommunityQueryResultWire as K extends "key" ? never : K]: CommunityQueryResultWire[K];
};
