import { z } from "zod";
import {
    CommunityQueryPublicationChallengeRequestToEncryptSchema,
    CommunityQueryPublicationSignedPropertyNames,
    CommunityQueryPubsubMessagePublicationSchema,
    CommunityQueryResultsSchema,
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

// The wire form of the answers, as the community encrypts them to the signer of the query
export type CommunityQueryResultsWire = z.infer<typeof CommunityQueryResultsSchema>;
