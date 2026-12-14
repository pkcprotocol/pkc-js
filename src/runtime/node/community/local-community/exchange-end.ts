import { PKCError } from "../../../../pkc-error.js";
import type { LocalCommunity } from "../local-community.js";

// A challenge exchange that is still being decided: its challenges are running, or the community is waiting for the
// author's answer. An exchange that has its verdict (its publication is being stored, its verification published) is
// not one of these any more.
export type ChallengeExchangeBeingDecided = {
    // Aborted to end the exchange. getChallengeVerification() rejects with its reason, and each challenge receives it.
    abortController: AbortController;
};

export type ChallengeExchangeEndReason =
    | "ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE"
    | "ERR_COMMUNITY_STOPPED_DURING_CHALLENGE_EXCHANGE";

// A challenge request whose handler is still running: from the moment the request arrives until everything its
// exchange sends has gone out. It is being validated, waiting for another request of the same signed publication
// (issue #228), having its challenges decided, or having its verdict stored and published.
export type ChallengeRequestBeingHandled = {
    // The topic the community ran its challenge exchange on when the request arrived, undefined when the exchange was
    // off (settings.disablePubsubChallengeExchange). Everything the exchange publishes goes out on it.
    pubsubTopic: string | undefined;
    // The exchange passed and its publication is a CommunityEdit, which is being stored. A stop does not wait for such
    // a request: storing a CommunityEdit calls edit(), which waits in the operation queue behind that very stop. Any
    // other accepted publication is stored straight into the DB, which the stop closes, so the stop waits for it: a
    // stop that did not lost the publication to the closed DB and told its author after stop() resolved (issue #721).
    acceptedCommunityEdit: boolean;
    // Settles once the handler has unwound. Never rejects.
    handled: Promise<void>;
};

// Ends every challenge exchange of the community that is still being decided (issue #656). Each of them fails with
// `reason`, which its author receives in the failed challenge verification: no challenge of it is called from here on,
// and what a challenge that is already running returns is dropped.
//
// An edit ends them because an exchange holds on to the community it started on: its challenges are indexed into the
// settings.challenges list of that moment, and each receives the community, which it may have read anything from. A
// stop ends them because nothing is left to decide them, and their authors would otherwise wait out their timeout.
//
// The failed verifications go out from each exchange's own handler, after this returns. A stop waits for those
// handlers (waitForChallengeRequestsBeingHandled). An edit does not: the community stays up to tell the authors.
export function endChallengeExchangesBeingDecided(community: LocalCommunity, reason: ChallengeExchangeEndReason): void {
    const exchanges = [...community._challengeExchangesBeingDecided.values()];
    if (exchanges.length === 0) return;
    community._challengeExchangesBeingDecided.clear();
    community._log(
        `endChallengeExchangesBeingDecided: Ending ${exchanges.length} challenge exchange(s) of community (${community.address}) that were still being decided:`,
        reason
    );
    for (const { abortController } of exchanges) abortController.abort(new PKCError(reason, { communityAddress: community.address }));
}

// Waits until the community is handling no challenge request any more, for at most
// community._maxMsStopWaitsForChallengeRequests. Called by a stop, which has failed each exchange still being decided
// (see stopCommunity), so what is waited for is their failed verifications going out, and the accepted publications
// being stored and verified. A request that arrives during the wait is waited for too. An accepted CommunityEdit is
// not (see ChallengeRequestBeingHandled.acceptedCommunityEdit).
export async function waitForChallengeRequestsBeingHandled(community: LocalCommunity): Promise<void> {
    const toWaitFor = () =>
        [...(community._challengeRequestsBeingHandled?.values() ?? [])].filter((request) => !request.acceptedCommunityEdit);
    const deadline = Date.now() + community._maxMsStopWaitsForChallengeRequests;
    for (let waitingFor = toWaitFor(); waitingFor.length > 0; waitingFor = toWaitFor()) {
        const msLeft = deadline - Date.now();
        if (msLeft <= 0) {
            community._log.error(
                `waitForChallengeRequestsBeingHandled: ${waitingFor.length} challenge request(s) of community (${community.address}) are still being handled after ${community._maxMsStopWaitsForChallengeRequests}ms, not waiting for them any longer`
            );
            return;
        }
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, msLeft);
            Promise.all(waitingFor.map((request) => request.handled)).then(() => {
                clearTimeout(timer);
                resolve();
            });
        });
    }
}
