import { PKCError } from "../../../../pkc-error.js";
import type { CommunityQueryPubsubMessagePublication, CommunityQueryResultWire } from "../../../../publications/community-query/types.js";
import type { LocalCommunity } from "../local-community.js";
import type { AuthorIdentityMatcher } from "./author-identity.js";
import { matchPublicationAuthorAgainstRoles, modQueueQueryRoles } from "./publication-validation.js";

// Answers the query of a communityQuery that passed validation and the challenges (issue #717). Validation already
// refused a query this community does not answer or one the signer has no role for. Both are checked again, because an
// interactive challenge can keep the exchange open for minutes and the answer then waits its turn behind other queries:
// a role removed or a queue made public in the meantime must not be answered. A throw from here reaches the publisher
// as the reason of a failed verification.
export async function answerCommunityQuery({
    community,
    communityQuery,
    authorIdentityMatcher
}: {
    community: LocalCommunity;
    communityQuery: CommunityQueryPubsubMessagePublication;
    authorIdentityMatcher: AuthorIdentityMatcher;
}): Promise<CommunityQueryResultWire> {
    const queryName = communityQuery.query.name;
    const refuseIfMayNotAsk = async (): Promise<void> => {
        const rolesAllowedToAsk = queryName === "modQueue" ? modQueueQueryRoles(community) : undefined;
        if (!rolesAllowedToAsk) throw new PKCError("ERR_COMMUNITY_QUERY_NAME_IS_NOT_SUPPORTED", { queryName });
        const roleMatch = await matchPublicationAuthorAgainstRoles({
            community,
            rolesToCheckAgainst: rolesAllowedToAsk,
            authorIdentityMatcher
        });
        if (!roleMatch.matched) throw new PKCError("ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE", { queryName });
    };
    // Checked when the query's turn comes and again once the pages are there, see PrivateModQueue.answer()
    return community._privateModQueue.answer({ refuseIfMayNoLongerAsk: refuseIfMayNotAsk });
}
