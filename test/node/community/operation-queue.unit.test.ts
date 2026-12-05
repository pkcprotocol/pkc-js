// The per-instance queue that start(), update(), stop(), edit() and delete() of a LocalCommunity run through (issue #654).
// Pure: no community, no DB, no network.
import { describe, expect, it } from "vitest";
import { OperationQueue } from "../../../dist/node/runtime/node/community/operation-queue.js";

type Kind = "start" | "stop" | "edit";

const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

// lets every promise callback that is already due run
const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("OperationQueue", () => {
    it("runs an operation at once, in the caller's own turn, when nothing is running or waiting", () => {
        const queue = new OperationQueue<Kind>();
        let ran = false;
        void queue.run("start", async () => {
            ran = true;
        });
        expect(ran).to.equal(true);
    });

    it("runs operations one at a time, in the order they were called", async () => {
        const queue = new OperationQueue<Kind>();
        const events: string[] = [];
        const firstHeld = deferred();
        const first = queue.run("edit", async () => {
            events.push("first starts");
            await firstHeld.promise;
            events.push("first ends");
        });
        const second = queue.run("edit", async () => {
            events.push("second starts");
        });
        const third = queue.run("stop", async () => {
            events.push("third starts");
        });

        await flushMicrotasks();
        expect(events).to.deep.equal(["first starts"]);

        firstHeld.resolve();
        await Promise.all([first, second, third]);
        expect(events).to.deep.equal(["first starts", "first ends", "second starts", "third starts"]);
    });

    it("resolves each call with its own operation's result", async () => {
        const queue = new OperationQueue<Kind>();
        const results = await Promise.all([queue.run("edit", async () => "a"), queue.run("edit", async () => "b")]);
        expect(results).to.deep.equal(["a", "b"]);
    });

    it("runs the next operation after one that rejects, and rejects only that one's caller", async () => {
        const queue = new OperationQueue<Kind>();
        const failing = queue.run("edit", async () => {
            throw new Error("the edit is refused");
        });
        const next = queue.run("edit", async () => "applied");

        await expect(failing).rejects.toThrow("the edit is refused");
        expect(await next).to.equal("applied");
    });

    it("rejects the caller of an operation that throws before its first await", async () => {
        const queue = new OperationQueue<Kind>();
        const throwing = queue.run("start", (() => {
            throw new Error("thrown in the caller's turn");
        }) as () => Promise<void>);
        await expect(throwing).rejects.toThrow("thrown in the caller's turn");
        expect(await queue.run("start", async () => "next")).to.equal("next");
    });

    it("has(kind) is true for an operation that is running or waiting, and false once it settled", async () => {
        const queue = new OperationQueue<Kind>();
        const editHeld = deferred();
        expect(queue.has("edit")).to.equal(false);

        const edit = queue.run("edit", () => editHeld.promise);
        const stop = queue.run("stop", async () => {});
        expect(queue.has("edit")).to.equal(true); // running
        expect(queue.has("stop")).to.equal(true); // waiting
        expect(queue.has("start")).to.equal(false);

        editHeld.resolve();
        await Promise.all([edit, stop]);
        expect(queue.has("edit")).to.equal(false);
        expect(queue.has("stop")).to.equal(false);
    });

    it("has(kind) is false again after an operation rejected", async () => {
        const queue = new OperationQueue<Kind>();
        await queue
            .run("start", async () => {
                throw new Error("start failed");
            })
            .catch(() => {});
        expect(queue.has("start")).to.equal(false);
    });

    it("counts two operations of one kind separately", async () => {
        const queue = new OperationQueue<Kind>();
        const firstHeld = deferred();
        const secondHeld = deferred();
        const first = queue.run("edit", () => firstHeld.promise);
        const second = queue.run("edit", () => secondHeld.promise);

        firstHeld.resolve();
        await first;
        expect(queue.has("edit")).to.equal(true); // the second is still there

        secondHeld.resolve();
        await second;
        expect(queue.has("edit")).to.equal(false);
    });

    it("an operation that gives up its kind is no longer counted by has(kind), and still holds the queue", async () => {
        const queue = new OperationQueue<Kind>();
        const events: string[] = [];
        const teardownHeld = deferred();
        const failingStart = queue.run("start", async ({ giveUpKind }) => {
            giveUpKind();
            events.push("start gave up its kind");
            await teardownHeld.promise;
            events.push("start ends");
        });
        expect(queue.has("start")).to.equal(false);

        // what a start() called from a "stopped" listener of that failed start's teardown does
        const nextStart = queue.run("start", async () => {
            events.push("next start starts");
        });
        expect(queue.has("start")).to.equal(true);
        await flushMicrotasks();
        expect(events).to.deep.equal(["start gave up its kind"]);

        teardownHeld.resolve();
        await Promise.all([failingStart, nextStart]);
        expect(events).to.deep.equal(["start gave up its kind", "start ends", "next start starts"]);
        expect(queue.has("start")).to.equal(false);
    });

    it("an operation called from the first turn of one that started at once waits for it", async () => {
        // update() emits its "updating" statechange before its first await, and a listener of it may call stop()
        const queue = new OperationQueue<Kind>();
        const events: string[] = [];
        let nested!: Promise<void>;
        const outer = queue.run("start", async () => {
            nested = queue.run("stop", async () => {
                events.push("nested starts");
            });
            events.push("outer goes on");
            await flushMicrotasks();
            events.push("outer ends");
        });
        expect(queue.has("stop")).to.equal(true);
        await Promise.all([outer, nested]);
        expect(events).to.deep.equal(["outer goes on", "outer ends", "nested starts"]);
    });

    it("an operation called from inside another one waits for it, so it must not be awaited there", async () => {
        const queue = new OperationQueue<Kind>();
        const events: string[] = [];
        let nested!: Promise<void>;
        await queue.run("stop", async () => {
            // a listener's call: not awaited by the operation that is running
            nested = queue.run("start", async () => {
                events.push("nested starts");
            });
            await flushMicrotasks();
            events.push("outer ends");
        });
        await nested;
        expect(events).to.deep.equal(["outer ends", "nested starts"]);
    });
});
