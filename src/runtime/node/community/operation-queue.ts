// One operation at a time, in the order they were called (issue #654). A LocalCommunity runs its start(), update(),
// stop(), edit() and delete() through one of these, so each of them finds the instance as the one before left it.
//
// What the queue holds is the order. Whether an operation may be called at all (a start() of a community that is
// already starting) is decided by its caller before it queues, with has().
//
// An operation that calls another one of the same instance from inside its own run must call that one's unqueued form:
// queued, it would wait for the operation that is calling it.

export type LocalCommunityOperationKind = "start" | "update" | "stop" | "edit" | "delete";

export type OperationHandle = {
    // Stops has() from counting this operation, while it keeps its place in the queue. For a start() that has failed
    // and is tearing down: the start is over, so another one may be called, and it runs after the teardown.
    giveUpKind: () => void;
};

export class OperationQueue<Kind extends string> {
    private _lastSettled: Promise<void> = Promise.resolve();
    private _runningOrWaiting = 0;
    private _countByKind = new Map<Kind, number>();

    // Whether an operation of this kind is running or waiting to run
    has(kind: Kind): boolean {
        return (this._countByKind.get(kind) ?? 0) > 0;
    }

    // Runs `operation` once every operation called before it has settled, whether it resolved or rejected. With nothing
    // running or waiting it starts in the caller's own turn, as a call without a queue would.
    run<T>(kind: Kind, operation: (handle: OperationHandle) => Promise<T>): Promise<T> {
        this._countByKind.set(kind, (this._countByKind.get(kind) ?? 0) + 1);
        let counted = true;
        const giveUpKind = () => {
            if (!counted) return;
            counted = false;
            const left = (this._countByKind.get(kind) ?? 1) - 1;
            if (left > 0) this._countByKind.set(kind, left);
            else this._countByKind.delete(kind);
        };
        const start = async () => operation({ giveUpKind }); // async, so a throw before its first await rejects too
        const result = this._runningOrWaiting === 0 ? start() : this._lastSettled.then(start);
        this._runningOrWaiting++;
        const settle = () => {
            giveUpKind();
            this._runningOrWaiting--;
        };
        this._lastSettled = result.then(settle, settle);
        return result;
    }
}
