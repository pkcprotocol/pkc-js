import { PKCError } from "../../../../pkc-error.js";
import type { LocalCommunity } from "../local-community.js";

// A challenge exchange that is still being decided: its challenges are running, or the community is waiting for the
// author's answer. An exchange that has its verdict (its publication is being stored, its verification published) is
// not one of these any more.
export type ChallengeExchangeBeingDecided = {
    // Aborted to end the exchange. getChallengeVerification() rejects with its reason, and each challenge receives it.
    abortController: AbortController;
    // Settles once the request's handler has unwound, so after the exchange's verification went out
    ended: Promise<void>;
};

export type ChallengeExchangeEndReason =
    | "ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE"
    | "ERR_COMMUNITY_STOPPED_DURING_CHALLENGE_EXCHANGE";

// Ends every challenge exchange of the community that is still being decided (issue #656). Each of them fails with
// `reason`, which its author receives in the failed challenge verification: no challenge of it is called from here on,
// and what a challenge that is already running returns is dropped.
//
// An edit ends them because an exchange holds on to the community it started on: its challenges are indexed into the
// settings.challenges list of that moment, and each receives the community, which it may have read anything from. A
// stop ends them because nothing is left to decide them, and their authors would otherwise wait out their timeout.
//
// Returns, for each exchange it ended, the promise that settles once its failed verification went out. A caller that
// is about to take the community down waits for these.
export function endChallengeExchangesBeingDecided(community: LocalCommunity, reason: ChallengeExchangeEndReason): Promise<void>[] {
    const exchanges = [...community._challengeExchangesBeingDecided.values()];
    if (exchanges.length === 0) return [];
    community._challengeExchangesBeingDecided.clear();
    community._log(
        `endChallengeExchangesBeingDecided: Ending ${exchanges.length} challenge exchange(s) of community (${community.address}) that were still being decided:`,
        reason
    );
    for (const { abortController } of exchanges) abortController.abort(new PKCError(reason, { communityAddress: community.address }));
    return exchanges.map(({ ended }) => ended);
}
