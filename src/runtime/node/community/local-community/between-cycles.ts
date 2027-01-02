// What a started community does between two publish cycles, and when its next cycle is due (issue #643).
//
// A community used to run a whole cycle every publishInterval, whether or not anything had happened: at 10,000
// started communities that was all of what an idle node cost. Every write that needs a record asks for one (it sets
// _communityUpdateTrigger, which wakes the publish loop), so a cycle that nobody asked for has work only when time
// gave it some. The loop therefore runs a cycle when a record was asked for or when a step is due, and between
// cycles it wakes every publishInterval for the checks below alone.
//
// The steps of a cycle that depend on time, and what each is due by:
//   - the record every 15 minutes: msUntilLastPublishIsTooOld (ipns-publishing.ts);
//   - the purge of disapproved comments, posts moving to the next postUpdates bucket, replies leaving the window of
//     a time-windowed reply sort: nextTimeDrivenStepDueAtMs below, from one query each in the DB handler;
//   - the hourly re-provides, the repo GC and the re-provide after an address change are not asked: the record every
//     15 minutes runs the whole cycle, which looks at each of them, and none of them is hurt by 15 minutes.
// A step whose due time is computed wrong is therefore late by 15 minutes at most.
//
// One more thing gets a cycle without a request: comments the last cycle left flagged for an update. A publication
// stored while a cycle runs, after the cycle read which comments to update, sets a trigger that is already set and
// that the cycle then consumes; and a cycle that finds a postUpdates bucket gone from MFS marks its posts to be
// written again. Both are rows in the DB and neither asks for a record. The cycle every publishInterval used to find
// them, so the loop asks the DB after each cycle whether any comment is flagged, and if so runs the next cycle one
// publishInterval later, as before. A wake for the checks alone still reads no DB.
import { scalableRecordsOf } from "./scalable-records.js";
import type { LocalCommunity } from "../local-community.js";
import { syncWithRegistries } from "./registry-sync.js";

// What cannot wait for the next cycle and is not announced by a write: the challenge or page sort packages may have
// been replaced in the registry. It is looked at every publishInterval, as it was when every wake was a whole cycle,
// and may ask for a record, which wakes the loop for a cycle. The pubsub subscription is looked at too, as on every
// cycle, but that asks the node nothing: it compares the topic wanted with the one subscribed, and a subscription the
// node lost is subscribed again by the pubsub client (issue #644). Neither reads the community's DB.
export async function runChecksOfSleepingCommunity(community: LocalCommunity): Promise<void> {
    await community._listenToIncomingRequests();
    await syncWithRegistries(community);
}

// When the earliest of the DB-driven steps next has work, in ms since the epoch, or undefined when none of them
// will without a write. Read after a cycle, which has done whatever was due until then. A time in the past means
// the cycle left work behind.
export function nextTimeDrivenStepDueAtMs(community: LocalCommunity): number | undefined {
    const dueAtSeconds: number[] = [];
    const add = (dueAt: number | undefined) => {
        if (typeof dueAt === "number") dueAtSeconds.push(dueAt);
    };
    const retentionSeconds = community.settings?.purgeDisapprovedCommentsOlderThan;
    if (typeof retentionSeconds === "number") add(community._dbHandler.queryNextDisapprovedCommentPurgeAt(retentionSeconds));
    const scalable = scalableRecordsOf(community);
    if (scalable) add(scalable.postBucketsNextCheckAtSeconds());
    else if (community.postUpdates) add(community._dbHandler.queryNextPostUpdatesBucketChangeAt(community._postUpdatesBuckets));
    add(community._dbHandler.queryNextWindowedReplySortChangeAt());
    // Due now, which the loop turns into one publishInterval from now. Not asked when a record was requested since:
    // the cycle that follows looks for itself, and this is asked again after it.
    if (
        !community._communityUpdateTrigger &&
        (scalableRecordsOf(community)?.hasQueuedComments() ?? community._dbHandler.queryHasCommentsToBeUpdated())
    )
        add(0);
    return dueAtSeconds.length > 0 ? Math.min(...dueAtSeconds) * 1000 : undefined;
}
