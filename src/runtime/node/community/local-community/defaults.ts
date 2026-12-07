import { v4 as uuidV4 } from "uuid";
import type { CommunityChallengeSetting } from "../../../../community/types.js";
import type { CommentsTableRow, CommentUpdatesTableRowInsert, CommentUpdateType } from "../../../../publications/comment/types.js";
import { messages } from "../../../../errors.js";

export type CommentUpdateToWriteToDbAndPublishToIpfs = {
    newCommentUpdate: CommentUpdateType;
    newCommentUpdateToWriteToDb: CommentUpdatesTableRowInsert;
    localMfsPath: string | undefined;
    pendingApproval: CommentsTableRow["pendingApproval"];
};

export const DUPLICATE_PUBLICATION_ERRORS = new Set<string>([
    messages.ERR_DUPLICATE_COMMENT,
    messages.ERR_DUPLICATE_COMMENT_EDIT,
    messages.ERR_DUPLICATE_COMMENT_MODERATION
]);

// How long a challenge exchange may stay open before the community stops tracking it: the ttl
// of every per-exchange cache (ongoing exchanges, answer promises, replay budget) and the bound on
// waiting for an author's challenge answer, so a request parked behind an in-flight exchange for
// the same signed publication (issue #228) is never parked forever.
export const CHALLENGE_EXCHANGE_TTL_MS = 10 * 60 * 1000;

// How long a stop of the community waits for the challenge requests it is still handling, each of which it has just
// failed (issue #656): for their failed verifications to go out, so their authors are told. Publishing one takes a few
// ms. The limit is for a pubsub provider that never answers the publish: without it the stop, and every operation in
// the queue behind it, waited for as long as the client library kept that call open. A stop waits twice (see
// stopCommunity), each time for at most this long.
export const MAX_MS_STOP_WAITS_FOR_CHALLENGE_REQUESTS = 5 * 1000;

// A publisher that has heard neither a challenge nor a verification gives up 120 s after its last
// request (it re-sends once, 10 s after the first). A getChallenge() still running after this long is
// eating most of that window, and the time the request waited before getChallenge() started is not
// even counted here (issue #362). See "Time budget" in docs/protocol/challenge-authoring.md.
export const SLOW_GET_CHALLENGE_WARNING_MS = 60 * 1000;

export const defaultChallengeQuestionText =
    "What is the answer to this community's challenge? (check community.settings.challenges to see the answer, or set your own challenge)";

export function generateDefaultChallenges(answer?: string): CommunityChallengeSetting[] {
    return [
        {
            name: "question",
            options: {
                question: defaultChallengeQuestionText,
                answer: answer ?? uuidV4()
            }
        }
    ];
}

export function isDefaultChallengeStructure(challenges: CommunityChallengeSetting[] | undefined): boolean {
    if (!challenges || challenges.length !== 1) return false;
    const c = challenges[0];
    return (
        c.name === "question" &&
        c.options?.question === defaultChallengeQuestionText &&
        typeof c.options?.answer === "string" &&
        c.options.answer.length > 0
    );
}
