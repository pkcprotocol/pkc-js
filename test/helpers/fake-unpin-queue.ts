// The unpin queue of a community is a table of its database (unreferencedPins, issue #671), reached through its
// DbHandler. Unit tests that hand the cleanup functions a hand-built community give it this in-memory stand-in
// for the handler's queue methods, with the same rules as the table.
const AFTER_THE_NEXT_PUBLISH = Number.MAX_SAFE_INTEGER; // superseded before the record that drops it was published

export function createFakeUnpinQueue() {
    const unpinAfterByCid = new Map<string, number | null>(); // null: pinned, not named by a stored row or record yet
    const queued = () => [...unpinAfterByCid].filter((entry): entry is [string, number] => entry[1] !== null);
    return {
        unpinAfterByCid,
        recordPinsAboutToBeMade(cids: Iterable<string>) {
            // a superseded cid keeps the end of its grace period, one left by an earlier cycle stops being due
            for (const cid of cids) unpinAfterByCid.set(cid, unpinAfterByCid.get(cid) || null);
        },
        forgetPinsNowReferenced(cids: Iterable<string>) {
            for (const cid of cids) unpinAfterByCid.delete(cid);
        },
        queueCidsForUnpin(cids: Iterable<string>, unpinAfterMs: number = Date.now() + 30 * 60 * 1000) {
            for (const cid of cids) unpinAfterByCid.set(cid, Math.min(unpinAfterByCid.get(cid) ?? unpinAfterMs, unpinAfterMs));
        },
        queueCidsSupersededBeforePublish(cids: Iterable<string>) {
            for (const cid of cids)
                unpinAfterByCid.set(cid, Math.min(unpinAfterByCid.get(cid) ?? AFTER_THE_NEXT_PUBLISH, AFTER_THE_NEXT_PUBLISH));
        },
        holdCidsOfARecordWhosePublishErrored(cids: Iterable<string>) {
            // replaces an earlier time: the record readers may be pointed at can name a block superseded before
            for (const cid of cids) unpinAfterByCid.set(cid, AFTER_THE_NEXT_PUBLISH);
        },
        startGraceOfCidsSupersededBeforePublish(unpinAfterMs: number = Date.now() + 30 * 60 * 1000) {
            for (const [cid, unpinAfter] of unpinAfterByCid)
                if (unpinAfter === AFTER_THE_NEXT_PUBLISH) unpinAfterByCid.set(cid, unpinAfterMs);
        },
        queuePinsLeftUnreferenced() {
            const left = [...unpinAfterByCid].filter(([, unpinAfter]) => unpinAfter === null);
            for (const [cid] of left) unpinAfterByCid.set(cid, 0);
            return left.length;
        },
        queryCidsQueuedForUnpin(dueByMs?: number, { includeAwaitingPublish = false }: { includeAwaitingPublish?: boolean } = {}) {
            const until = dueByMs ?? (includeAwaitingPublish ? AFTER_THE_NEXT_PUBLISH : AFTER_THE_NEXT_PUBLISH - 1);
            return queued()
                .filter(([, unpinAfter]) => unpinAfter <= until)
                .map(([cid]) => cid);
        },
        countCidsQueuedForUnpin({ includeAwaitingPublish = false }: { includeAwaitingPublish?: boolean } = {}) {
            const until = includeAwaitingPublish ? AFTER_THE_NEXT_PUBLISH : AFTER_THE_NEXT_PUBLISH - 1;
            return queued().filter(([, unpinAfter]) => unpinAfter <= until).length;
        },
        removeUnpinnedCidsFromQueue(cids: Iterable<string>) {
            for (const cid of cids) if (unpinAfterByCid.get(cid) !== null) unpinAfterByCid.delete(cid);
        }
    };
}
