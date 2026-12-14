import { keys } from "remeda";
import { PKCError } from "../../../../pkc-error.js";
import type { CommunityQueryPubsubMessagePublication, CommunityQueryResultsWire } from "../../../../publications/community-query/types.js";
import type { LocalCommunity } from "../local-community.js";
import type { AuthorIdentityMatcher } from "./author-identity.js";
import { matchPublicationAuthorAgainstRoles, modQueueQueryRoles } from "./publication-validation.js";

// Answers every query of a communityQuery that passed validation and the challenges (issue #717). Validation already
// refused a query this community does not answer or one the signer has no role for. Both are checked again here,
// because an interactive challenge can keep the exchange open for minutes, and a role removed or a queue made public in
// the meantime must not be answered. A throw from here reaches the publisher as the reason of a failed verification.
export async function answerCommunityQuery({
    community,
    communityQuery,
    authorIdentityMatcher
}: {
    community: LocalCommunity;
    communityQuery: CommunityQueryPubsubMessagePublication;
    authorIdentityMatcher: AuthorIdentityMatcher;
}): Promise<CommunityQueryResultsWire> {
    const results: CommunityQueryResultsWire = {};
    for (const queryName of keys(communityQuery.queries)) {
        const rolesAllowedToAsk = queryName === "modQueue" ? modQueueQueryRoles(community) : undefined;
        if (!rolesAllowedToAsk) throw new PKCError("ERR_COMMUNITY_QUERY_NAME_IS_NOT_SUPPORTED", { queryName });
        const roleMatch = await matchPublicationAuthorAgainstRoles({
            community,
            rolesToCheckAgainst: rolesAllowedToAsk,
            authorIdentityMatcher
        });
        if (!roleMatch.matched) throw new PKCError("ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE", { queryName });
        results.modQueue = await community._privateModQueue.answer();
    }
    return results;
}
