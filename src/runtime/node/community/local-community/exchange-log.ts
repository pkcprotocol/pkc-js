import type { Logger } from "@pkcprotocol/pkc-logger";
import { omitEmptyLogTags } from "../../../../log-tags.js";
import type { LocalCommunity } from "../local-community.js";
import type { PublicationFromDecryptedChallengeRequest } from "../../../../pubsub-messages/types.js";

// The child a server-side challenge exchange logs through (issue #493). handleChallengeRequest creates it once the
// publication is decrypted, tagged { signature } under the community's { publicKey }, and files it under the
// challengeRequestId with the same ttl as the other exchange caches, so the answer and verification handlers (separate
// pubsub callbacks) and the challenge's getChallenge() log through the same tags. Before the request is decrypted, or
// once the entry expired, the community's own logger is used.
export function challengeExchangeLog(
    community: Pick<LocalCommunity, "_log" | "_challengeExchangeLogs">,
    challengeRequestId: { toString(): string }
): Logger {
    return community._challengeExchangeLogs?.get(challengeRequestId.toString()) ?? community._log;
}

// The exchange child's own tags (issues #493, #539): the publication's signature and its author's key, the commentCid
// a vote, edit or moderation targets, and the cid of a comment once the community stored it. The community's
// publicKey and name come from the parent. setTags replaces the whole record, so every caller builds it here.
export function challengeExchangeLogTags({
    publication,
    cid
}: {
    publication: PublicationFromDecryptedChallengeRequest;
    cid?: string;
}): Record<string, string | undefined> {
    // Read from a request that is not validated yet, where any of these can be an empty string: see omitEmptyLogTags
    return omitEmptyLogTags({
        signature: publication.signature.signature,
        authorPublicKey: publication.signature.publicKey,
        commentCid: "commentCid" in publication && typeof publication.commentCid === "string" ? publication.commentCid : undefined,
        cid
    });
}

// Adds the cid to an exchange's tags once its comment is stored (or found stored, for an idempotent duplicate), so the
// rest of the exchange's lines are reachable by cid. Reads the map directly: the fallback of challengeExchangeLog() is
// the community's own logger, whose tags must never be replaced by one exchange's.
export function tagChallengeExchangeLogWithCid({
    community,
    challengeRequestId,
    publication,
    cid
}: {
    community: Pick<LocalCommunity, "_challengeExchangeLogs">;
    challengeRequestId: { toString(): string };
    publication: PublicationFromDecryptedChallengeRequest;
    cid: string;
}): void {
    community._challengeExchangeLogs?.get(challengeRequestId.toString())?.setTags(challengeExchangeLogTags({ publication, cid }));
}
