// Overlapping start(), stop(), update() and edit() calls on a LocalCommunity (lifecycle.ts, editing.ts).
// Offline: a real LocalCommunity with its real DB and start lock under .tmp/, and fake kubo and pubsub clients, so start()
// and stop() run their own code and each test can hold one of their awaits open. The three mocks below replace the only
// calls that would otherwise reach kubo: importing the signer's key, providing the pubsub topics' routing blocks, and the
// publish cycle, which fails like a cycle against an unreachable kubo unless a test holds it open.
//
// describeSkipIfRpc: with USE_RPC=1 the PKC is an RPC client, and createCommunity() returns a community that runs on the
// RPC server, without the in-process DB, start lock and fake kubo and pubsub clients these tests drive.
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { v4 as uuidV4 } from "uuid";
import { mockPKCV2 } from "../../../../dist/node/test/test-util.js";
import { syncIpnsWithDb } from "../../../../dist/node/runtime/node/community/local-community/ipns-publishing.js";
import { providePubsubTopicRoutingCidsIfNeeded } from "../../../../dist/node/runtime/node/community/local-community/pubsub.js";
import { communityChallengePubsubTopic } from "../../../../dist/node/runtime/node/community/local-community/comment-updates.js";
import { isCommunityStartLocked } from "../../../../dist/node/runtime/node/community/communities-registry.js";
import { findUpdatingCommunity } from "../../../../dist/node/pkc/tracked-instance-registry-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import type { PKC } from "../../../../dist/node/pkc/pkc.js";
import type { PKCError } from "../../../../dist/node/pkc-error.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { ChallengeFileInput } from "../../../../dist/node/community/types.js";

vi.mock("../../../../dist/node/runtime/node/util.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../../dist/node/runtime/node/util.js")>()),
    importSignerIntoKuboNode: vi.fn(async () => undefined)
}));
vi.mock("../../../../dist/node/runtime/node/community/local-community/pubsub.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../../dist/node/runtime/node/community/local-community/pubsub.js")>()),
    providePubsubTopicRoutingCidsIfNeeded: vi.fn(async () => undefined)
}));
vi.mock("../../../../dist/node/runtime/node/community/local-community/ipns-publishing.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../../dist/node/runtime/node/community/local-community/ipns-publishing.js")>()),
    syncIpnsWithDb: vi.fn(async () => {
        throw new Error("offline test: kubo is unreachable");
    })
}));

type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Every method a test does not stub throws at once, so nothing here waits on a network retry
const offlineClient = (name: string, stubs: object): unknown =>
    new Proxy(stubs, {
        get(target, prop) {
            if (typeof prop !== "string" || prop === "then") return undefined;
            if (prop in target) return (target as Record<string, unknown>)[prop];
            return offlineClient(`${name}.${prop}`, () => {
                throw new Error(`offline test: ${name}.${prop} is not available`);
            });
        }
    });

type OfflineCommunity = {
    pkc: PKC;
    community: LocalCommunity;
    kuboFiles: { stat: (path: string) => Promise<unknown> };
    subscribedTopics: () => string[];
    isStartLocked: () => Promise<boolean>;
};

const START_FAILURE = "offline test: start() fails after entering the started state";

// Makes the next start() fail once it is in the started state and holds the start lock, before it subscribes to challenge
// requests; it waits for `release` first
function failStartAfterItEnteredTheStartedState(): { held: Deferred; release: Deferred } {
    const held = deferred();
    const release = deferred();
    vi.mocked(providePubsubTopicRoutingCidsIfNeeded).mockImplementationOnce(async () => {
        held.resolve();
        await release.promise;
        throw new Error(START_FAILURE);
    });
    return { held, release };
}

// How many times stop() ran the running-community teardown, counted by its release of the start lock
function countStartUnlocks(community: LocalCommunity): () => number {
    let unlocks = 0;
    const unlockCommunityStart = community._dbHandler.unlockCommunityStart.bind(community._dbHandler);
    community._dbHandler.unlockCommunityStart = async (...args: Parameters<typeof unlockCommunityStart>) => {
        unlocks++;
        return unlockCommunityStart(...args);
    };
    return () => unlocks;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createOfflineCommunity(): Promise<OfflineCommunity> {
    const dataPath = path.join(process.cwd(), ".tmp", `lifecycle-races-${uuidV4()}`);
    fs.mkdirSync(dataPath, { recursive: true });
    const kuboUrl = "http://127.0.0.1:1/api/v0"; // never contacted: both clients are replaced below
    const pkc = await mockPKCV2({
        pkcOptions: { dataPath, kuboRpcClientsOptions: [kuboUrl], pubsubKuboRpcClientsOptions: [kuboUrl], httpRoutersOptions: [] }
    });
    const subscriptions = new Map<string, Set<unknown>>();
    const pubsub = {
        ls: async () => [...subscriptions.keys()],
        subscribe: async (topic: string, handler: unknown) => {
            if (!subscriptions.has(topic)) subscriptions.set(topic, new Set());
            subscriptions.get(topic)!.add(handler);
        },
        unsubscribe: async (topic: string, handler?: unknown) => {
            const handlers = subscriptions.get(topic);
            if (handlers && handler) handlers.delete(handler);
            if (!handlers?.size || !handler) subscriptions.delete(topic);
        },
        publish: async (): Promise<void> => {}
    };
    for (const client of Object.values(pkc.clients.pubsubKuboRpcClients))
        (client as unknown as { _client: unknown })._client = offlineClient("pubsub-kubo", { pubsub: offlineClient("pubsub", pubsub) });
    // the postUpdates folder exists, so start() does not rewrite every CommentUpdate
    const kuboFiles = { stat: async (_path: string): Promise<unknown> => ({ blocks: 0, size: 0, cumulativeSize: 0, type: "directory" }) };
    for (const client of Object.values(pkc.clients.kuboRpcClients))
        (client as unknown as { _client: unknown })._client = offlineClient("kubo", { files: offlineClient("files", kuboFiles) });

    const community = (await pkc.createCommunity({})) as LocalCommunity;
    community.on("error", () => {}); // the failing publish cycles emit errors; a test that cares checks state instead
    cleanups.push(async () => {
        await pkc.destroy();
        fs.rmSync(dataPath, { recursive: true, force: true });
    });
    return {
        pkc,
        community,
        kuboFiles,
        subscribedTopics: () => [...subscriptions.keys()],
        isStartLocked: () => isCommunityStartLocked({ dataPath, communityAddress: community.address })
    };
}

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("stop() while start() is in flight", () => {
    it("tears down what start() set up: the stopped community keeps no challenge subscription, start lock or publish loop", async () => {
        const { community, kuboFiles, subscribedTopics, isStartLocked } = await createOfflineCommunity();
        const challengeTopic = communityChallengePubsubTopic(community);
        expect(challengeTopic).to.be.a("string");

        // Hold start() at the kubo call that checks the postUpdates folder: it is in the started state and holds the lock,
        // and has not subscribed to challenge requests yet
        const startHeld = deferred();
        const releaseStart = deferred();
        const stat = kuboFiles.stat;
        kuboFiles.stat = async (path) => {
            startHeld.resolve();
            await releaseStart.promise;
            return stat(path);
        };

        const startPromise = community.start();
        await startHeld.promise;
        expect(community.state).to.equal("started");

        const stopPromise = community.stop();
        // Gives a stop() that does not wait for start() the time to finish its teardown (it takes a few ms here) before
        // start() resumes. A stop() that waits for start() waits whatever this delay is.
        await Promise.race([stopPromise, sleep(500)]);
        releaseStart.resolve();
        const [startResult, stopResult] = await Promise.allSettled([startPromise, stopPromise]);

        expect(stopResult.status).to.equal("fulfilled");
        expect(startResult.status).to.equal("fulfilled");
        expect(community.state).to.equal("stopped");
        expect(subscribedTopics()).to.not.include(challengeTopic);
        expect(await isStartLocked()).to.equal(false);
        expect(community._publishLoopPromise).to.equal(undefined);
    });

    it("waits for a start() that then fails, and leaves the teardown to the failed start(): it runs once", async () => {
        const { community, subscribedTopics, isStartLocked } = await createOfflineCommunity();
        const challengeTopic = communityChallengePubsubTopic(community);
        const { held, release } = failStartAfterItEnteredTheStartedState();
        const countUnlocks = countStartUnlocks(community);

        const startPromise = community.start();
        await held.promise;
        expect(community.state).to.equal("started");

        const stopPromise = community.stop();
        await Promise.race([stopPromise, sleep(500)]); // room for a stop() that does not wait for start()
        release.resolve();
        const [startResult, stopResult] = await Promise.allSettled([startPromise, stopPromise]);

        expect(startResult.status).to.equal("rejected");
        expect(((startResult as PromiseRejectedResult).reason as Error).message).to.equal(START_FAILURE);
        expect(stopResult.status).to.equal("fulfilled");
        expect(community.state).to.equal("stopped");
        expect(countUnlocks()).to.equal(1); // the failed start()'s own stop(); the stop() that waited found nothing to tear down
        expect(subscribedTopics()).to.not.include(challengeTopic);
        expect(await isStartLocked()).to.equal(false);
    });

    it("still waits for a start() that a 'stopped' listener begins during a failed start()'s teardown", async () => {
        const { community, kuboFiles, subscribedTopics, isStartLocked } = await createOfflineCommunity();
        const challengeTopic = communityChallengePubsubTopic(community);
        const { release: releaseFirstStart } = failStartAfterItEnteredTheStartedState();
        releaseFirstStart.resolve(); // the first start() fails as soon as it is in the started state

        let restart: Promise<void> | undefined;
        community.on("statechange", (state) => {
            if (state === "stopped" && !restart) restart = community.start();
        });
        // Hold the restart where the first test holds start(): started, locked, not subscribed yet
        const restartHeld = deferred();
        const releaseRestart = deferred();
        const stat = kuboFiles.stat;
        kuboFiles.stat = async (path) => {
            restartHeld.resolve();
            await releaseRestart.promise;
            return stat(path);
        };

        await expect(community.start()).rejects.toThrow(START_FAILURE);
        expect(restart).to.not.equal(undefined);
        await restartHeld.promise;
        expect(community.state).to.equal("started");

        const stopPromise = community.stop();
        await Promise.race([stopPromise, sleep(500)]); // room for a stop() that does not wait for the restart
        releaseRestart.resolve();
        const [restartResult, stopResult] = await Promise.allSettled([restart!, stopPromise]);

        expect(restartResult.status).to.equal("fulfilled");
        expect(stopResult.status).to.equal("fulfilled");
        expect(community.state).to.equal("stopped");
        expect(subscribedTopics()).to.not.include(challengeTopic);
        expect(await isStartLocked()).to.equal(false);
        expect(community._publishLoopPromise).to.equal(undefined);
    });

    it("that waits for a failing start() also stops the start() a 'stopped' listener begins during its teardown", async () => {
        const { community, subscribedTopics, isStartLocked } = await createOfflineCommunity();
        const challengeTopic = communityChallengePubsubTopic(community);
        const { held, release } = failStartAfterItEnteredTheStartedState();

        let restart: Promise<void> | undefined;
        community.on("statechange", (state) => {
            if (state === "stopped" && !restart) restart = community.start();
        });

        const startPromise = community.start();
        await held.promise;
        const stopPromise = community.stop(); // called before the restart, so it stops it too
        await Promise.race([stopPromise, sleep(500)]);
        release.resolve();
        const [startResult, stopResult] = await Promise.allSettled([startPromise, stopPromise]);

        expect(startResult.status).to.equal("rejected");
        expect(stopResult.status).to.equal("fulfilled");
        expect(restart).to.not.equal(undefined);
        await restart; // stop() waited for it, so it has settled
        expect(community.state).to.equal("stopped");
        expect(subscribedTopics()).to.not.include(challengeTopic);
        expect(await isStartLocked()).to.equal(false);
        expect(community._publishLoopPromise).to.equal(undefined);
    });
});

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("stop() while another stop() is tearing down", () => {
    it("waits for that teardown instead of running a second one at the same time", async () => {
        const { community, isStartLocked } = await createOfflineCommunity();
        await community.start();
        const countUnlocks = countStartUnlocks(community);

        const results = await Promise.allSettled([community.stop(), community.stop()]);

        expect(results.map((result) => result.status)).to.deep.equal(["fulfilled", "fulfilled"]);
        expect(countUnlocks()).to.equal(1);
        expect(community.state).to.equal("stopped");
        expect(await isStartLocked()).to.equal(false);
    });

    it("waits for a failed start()'s own teardown, then stops the start() a 'stopped' listener begins after it", async () => {
        const { community, subscribedTopics, isStartLocked } = await createOfflineCommunity();
        const challengeTopic = communityChallengePubsubTopic(community);
        const { release: releaseFirstStart } = failStartAfterItEnteredTheStartedState();
        releaseFirstStart.resolve(); // the first start() fails as soon as it is in the started state

        let restart: Promise<void> | undefined;
        community.on("statechange", (state) => {
            if (state === "stopped" && !restart) {
                restart = community.start();
                restart.catch(() => {}); // checked below
            }
        });
        // Hold the failed start()'s own teardown where it releases the start lock
        const teardownHeld = deferred();
        const releaseTeardown = deferred();
        const unlockCommunityStart = community._dbHandler.unlockCommunityStart.bind(community._dbHandler);
        let held = false;
        community._dbHandler.unlockCommunityStart = async (...args: Parameters<typeof unlockCommunityStart>) => {
            if (!held) {
                held = true;
                teardownHeld.resolve();
                await releaseTeardown.promise;
            }
            return unlockCommunityStart(...args);
        };

        const startPromise = community.start();
        await teardownHeld.promise;
        const stopPromise = community.stop();
        // Room for a stop() that does not wait to finish its own teardown, whose "stopped" begins the restart, before the
        // held teardown resumes and releases the restart's lock and DB
        await Promise.race([stopPromise, sleep(500)]);
        releaseTeardown.resolve();
        const [startResult, stopResult] = await Promise.allSettled([startPromise, stopPromise]);

        expect(startResult.status).to.equal("rejected");
        expect(stopResult.status).to.equal("fulfilled");
        expect(restart).to.not.equal(undefined);
        const [restartResult] = await Promise.allSettled([restart!]);
        expect(restartResult.status).to.equal("fulfilled");
        expect(community.state).to.equal("stopped");
        expect(subscribedTopics()).to.not.include(challengeTopic);
        expect(await isStartLocked()).to.equal(false);
        expect(community._publishLoopPromise).to.equal(undefined);
    });
});

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("start() while stop() is in flight", () => {
    it("is refused without touching the stop: stop() still finishes once the publish cycle it waits for ends", async () => {
        const { community } = await createOfflineCommunity();

        // Hold the first publish cycle open, so stop() is waiting for the publish loop when start() is called
        const cycleHeld = deferred();
        const releaseCycle = deferred();
        vi.mocked(syncIpnsWithDb).mockImplementationOnce(async () => {
            cycleHeld.resolve();
            await releaseCycle.promise;
        });
        await community.start();
        await cycleHeld.promise;

        const stopPromise = community.stop();
        let stopFinished = false;
        stopPromise.then(() => (stopFinished = true)).catch(() => {});
        try {
            await expect(community.start()).rejects.toMatchObject({ code: "ERR_COMMUNITY_ALREADY_STARTED" });
            releaseCycle.resolve();
            // The loop checks for a stop every 100ms; publishInterval here is 1s, so 3s is well past the next check
            await Promise.race([stopPromise, sleep(3000)]);
            expect(stopFinished).to.equal(true);
            expect(community.state).to.equal("stopped");
        } finally {
            releaseCycle.resolve();
            if (!stopFinished) await community.stop(); // sets the flag again, which releases the first stop() too
            await stopPromise;
        }
    });
});

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("stop() while a publish cycle is still running", () => {
    it("leaves the challenge topic, though the cycle checks its subscription after the stop began", async () => {
        const { community, subscribedTopics } = await createOfflineCommunity();
        const challengeTopic = communityChallengePubsubTopic(community);

        // Hold the first publish cycle open before the step every cycle begins with: making sure the community is still
        // subscribed to its challenge topic
        const cycleHeld = deferred();
        const releaseCycle = deferred();
        vi.mocked(syncIpnsWithDb).mockImplementationOnce(async (cycleCommunity) => {
            cycleHeld.resolve();
            await releaseCycle.promise;
            await cycleCommunity._listenToIncomingRequests();
        });
        await community.start();
        await cycleHeld.promise;
        expect(subscribedTopics()).to.include(challengeTopic);

        const stopPromise = community.stop();
        // Room for a stop() that leaves the topic before its publish loop has ended. The cycle then found the topic gone
        // and joined it again, with the handler of an instance that was stopped a moment later. The next instance of the
        // community to start (each start() over RPC makes one) found the topic subscribed and did not add its own
        // handler, so the community answered no publication.
        await Promise.race([stopPromise, sleep(500)]);
        releaseCycle.resolve();
        await stopPromise;

        expect(community.state).to.equal("stopped");
        expect(subscribedTopics()).to.not.include(challengeTopic);
    });
});

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("stop() while update() loads the community the first time", () => {
    it("leaves the stopped instance out of the updating registry", async () => {
        const { pkc, community } = await createOfflineCommunity();

        // Hold update()'s first updateOnce at its first DB read, before it decides to track or mirror
        const updateHeld = deferred();
        const releaseUpdate = deferred();
        const updateStartedValue = community._updateStartedValue.bind(community);
        let held = false;
        community._updateStartedValue = async () => {
            if (!held) {
                held = true;
                updateHeld.resolve();
                await releaseUpdate.promise;
            }
            return updateStartedValue();
        };

        const updatePromise = community.update();
        await updateHeld.promise;
        expect(community.state).to.equal("updating");

        const stopPromise = community.stop();
        // Same as above: room for a stop() that does not wait for update() to finish first
        await Promise.race([stopPromise, sleep(500)]);
        releaseUpdate.resolve();
        await Promise.all([updatePromise, stopPromise]);

        expect(community.state).to.equal("stopped");
        expect(findUpdatingCommunity(pkc, { publicKey: community.publicKey, name: community.name })).to.equal(undefined);
        expect(community._updateLoopPromise).to.equal(undefined);
        expect(community._mirroredStartedOrUpdatingCommunity).to.equal(undefined);
    });

    it("also when an 'updating' statechange listener calls stop() before update() has awaited anything", async () => {
        const { pkc, community } = await createOfflineCommunity();
        let stopPromise: Promise<void> | undefined;
        community.on("statechange", (state) => {
            if (state === "updating" && !stopPromise) stopPromise = community.stop();
        });

        await community.update();
        expect(stopPromise).to.not.equal(undefined);
        await stopPromise;

        expect(community.state).to.equal("stopped");
        expect(findUpdatingCommunity(pkc, { publicKey: community.publicKey, name: community.name })).to.equal(undefined);
        expect(community._updateLoopPromise).to.equal(undefined);
        expect(community._dbHandler._db?.open ?? false).to.equal(false);
    });
});

// Holds each start() at lockCommunityStart until both calls are there, or until one of them settled without reaching it
function holdLockUntilBothArrive(instances: LocalCommunity[], starts: () => Promise<unknown>[]) {
    let arrived = 0;
    const bothArrived = deferred();
    for (const instance of instances) {
        const lockCommunityStart = instance._dbHandler.lockCommunityStart.bind(instance._dbHandler);
        instance._dbHandler.lockCommunityStart = async (...args: Parameters<typeof lockCommunityStart>) => {
            if (++arrived === 2) bothArrived.resolve();
            await bothArrived.promise;
            return lockCommunityStart(...args);
        };
    }
    const promises = starts();
    for (const promise of promises) promise.then(bothArrived.resolve, bothArrived.resolve);
    return Promise.allSettled(promises);
}

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("start() calls that race for the start lock", () => {
    it("two instances: the one that loses does not release the lock the winner holds", async () => {
        const { pkc, community, isStartLocked } = await createOfflineCommunity();
        const sameCommunity = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
        sameCommunity.on("error", () => {});
        expect(sameCommunity).to.not.equal(community);
        await sameCommunity.initDbHandlerIfNeeded();

        const results = await holdLockUntilBothArrive([community, sameCommunity], () => [community.start(), sameCommunity.start()]);

        const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        expect(rejected.length).to.equal(1);
        expect((rejected[0].reason as PKCError).code).to.equal("ERR_COMMUNITY_ALREADY_STARTED");
        const winner = results[0].status === "fulfilled" ? community : sameCommunity;
        const loser = winner === community ? sameCommunity : community;
        expect(winner.state).to.equal("started");
        expect(loser.state).to.equal("stopped");
        // initBeforeStarting() opened the loser's DB; a stopped community keeps no connection (an open one also blocks
        // deleting the file on Windows)
        expect(loser._dbHandler._db?.open ?? false).to.equal(false);
        expect(await isStartLocked()).to.equal(true);
        await winner._updateStartedValue();
        expect(winner.started).to.equal(true);
        await winner.stop();
    });

    it("one instance called twice: the second call does not tear down the first", async () => {
        const { community, isStartLocked } = await createOfflineCommunity();

        const results = await holdLockUntilBothArrive([community], () => [community.start(), community.start()]);

        expect(results.map((result) => result.status).sort()).to.deep.equal(["fulfilled", "rejected"]);
        const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected")!;
        expect((rejected.reason as PKCError).code).to.equal("ERR_COMMUNITY_ALREADY_STARTED");
        expect(community.state).to.equal("started");
        expect(await isStartLocked()).to.equal(true);
        expect(community._publishLoopPromise).to.not.equal(undefined);
        await community.stop();
    });
});

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("edit() on a started community", () => {
    it("is in the DB once edit() resolves, while every publish cycle fails", async () => {
        const { community } = await createOfflineCommunity();
        await community.start(); // the publish cycles fail as if kubo were down, so none of them writes the record
        const title = `edited ${uuidV4()}`;
        await community.edit({ title });
        expect(community.title).to.equal(title);

        // What a restart after a crash here would load
        const storedState = await community._getDbInternalState();
        expect(storedState.title).to.equal(title);
        await community.stop();
    });

    it("stays in the DB when stop() is called the moment the edit has stored itself: stop() builds its record after the edit", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();
        const title = `edited ${uuidV4()}`;

        // Call stop() once edit() has stored the edit, before edit() runs on. stop() used to build the whole record before
        // its own write, without the edit, and wrote it over the edit.
        const dbHandler = community._dbHandler;
        const runInWriteTransaction = dbHandler.runInWriteTransaction.bind(dbHandler);
        const editStored = deferred();
        let editSeen = false;
        dbHandler.runInWriteTransaction = <T>(write: () => T): T => {
            const result = runInWriteTransaction(write);
            if (!editSeen) {
                editSeen = true;
                editStored.resolve(); // the test resumes before edit() does: it was queued first
            }
            return result;
        };

        const editPromise = community.edit({ title });
        await editStored.promise;
        const stopPromise = community.stop();
        await Promise.all([editPromise, stopPromise]);
        expect(community.state).to.equal("stopped");
        expect(community.title).to.equal(title);

        // What the next start() would load
        await dbHandler.initDbIfNeeded();
        try {
            expect((await community._getDbInternalState()).title).to.equal(title);
        } finally {
            dbHandler.destoryConnection();
        }
    });

    it("stays in the DB when a write of the whole record was queued the moment the edit stored itself", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();
        const title = `edited ${uuidV4()}`;

        // A publish cycle writes the whole record, built from the instance inside its write transaction. Queue such a
        // write right before edit() stores the edit: its transaction then runs after the edit's, and before edit()
        // resumes and applies the edit to the instance. It used to build the record without the edit and write it
        // over the edit.
        const dbHandler = community._dbHandler;
        const runInWriteTransaction = dbHandler.runInWriteTransaction.bind(dbHandler);
        let wholeRecordWrite: Promise<unknown> | undefined;
        let titleWhenWholeRecordWasBuilt: string | undefined;
        const initDbIfNeeded = dbHandler.initDbIfNeeded.bind(dbHandler);
        dbHandler.runInWriteTransaction = <T>(write: () => T): T => {
            if (!wholeRecordWrite) {
                // The whole-record write is one step from its transaction, as a publish cycle is once the connection
                // it asked for is there (it is open: the community is started)
                dbHandler.initDbIfNeeded = () => Promise.resolve();
                wholeRecordWrite = community._updateDbInternalState(() => {
                    titleWhenWholeRecordWasBuilt = community.title;
                    return community.toJSONInternalBeforeFirstUpdate();
                });
                dbHandler.initDbIfNeeded = initDbIfNeeded;
            }
            return runInWriteTransaction(write);
        };

        await community.edit({ title });
        await wholeRecordWrite;
        expect(titleWhenWholeRecordWasBuilt, "the whole record was built before edit() applied itself").to.not.equal(title);

        // What a restart after a crash here would load
        expect((await community._getDbInternalState()).title).to.equal(title);
        await community.stop();
    });

    it("called while stop() is tearing down waits for the teardown, then edits the stopped community", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();
        const title = `edited ${uuidV4()}`;

        // Call edit() once stop() has stored its record, before stop() runs on to close the connection. An edit() called
        // then used to run on the connection stop() had closed by the time it wrote: it rejected with a TypeError.
        const dbHandler = community._dbHandler;
        const runInWriteTransaction = dbHandler.runInWriteTransaction.bind(dbHandler);
        const stopStoredItsRecord = deferred();
        let stopSeen = false;
        dbHandler.runInWriteTransaction = <T>(write: () => T): T => {
            const result = runInWriteTransaction(write);
            if (!stopSeen) {
                stopSeen = true;
                stopStoredItsRecord.resolve(); // the test resumes before stop() does: it was queued first
            }
            return result;
        };

        const stopPromise = community.stop();
        await stopStoredItsRecord.promise;
        const editPromise = community.edit({ title });
        await stopPromise;
        await expect(editPromise).resolves.to.equal(community);
        expect(community.state).to.equal("stopped");
        expect(community.title).to.equal(title);

        // What the next start() would load
        await dbHandler.initDbIfNeeded();
        try {
            expect((await community._getDbInternalState()).title).to.equal(title);
        } finally {
            dbHandler.destoryConnection();
        }
    });

    it("that is still storing itself when stop() is called is waited for by stop()", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();
        const title = `edited ${uuidV4()}`;

        // Hold edit() right before its write. A stop() called then used to run its whole teardown and close the
        // connection, and the edit wrote on a closed connection: it rejected with a TypeError.
        const dbHandler = community._dbHandler;
        const initDbIfNeeded = dbHandler.initDbIfNeeded.bind(dbHandler);
        const editAsksForLock = deferred();
        const releaseEdit = deferred();
        let editHeld = false;
        dbHandler.initDbIfNeeded = async (...args) => {
            if (!editHeld) {
                editHeld = true;
                editAsksForLock.resolve();
                await releaseEdit.promise;
            }
            return initDbIfNeeded(...args);
        };

        const editPromise = community.edit({ title });
        await editAsksForLock.promise;
        let stopSettled = false;
        const stopPromise = community.stop().then(() => {
            stopSettled = true;
        });
        // a stop() that waits for the edit cannot settle before the edit is released, so this is released on a timer then
        await Promise.race([stopPromise, sleep(500)]);
        expect(stopSettled).to.equal(false);
        releaseEdit.resolve();
        await expect(editPromise).resolves.to.equal(community);
        await stopPromise;
        expect(community.state).to.equal("stopped");
        expect(community.title).to.equal(title);

        // What the next start() would load
        await dbHandler.initDbIfNeeded();
        try {
            expect((await community._getDbInternalState()).title).to.equal(title);
        } finally {
            dbHandler.destoryConnection();
        }
    });

    it("still resolves for an edit with no props, which has nothing to store", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();
        // RPC editCommunity with {} and an empty CommunityEdit publication come down to the same edit({})
        await expect(community.edit({})).resolves.to.equal(community);
        await expect(community.edit({ roles: undefined })).resolves.to.equal(community); // parsed to {}
        expect(community.state).to.equal("started");
        await community.stop();
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// One operation at a time per instance (issue #654): start(), update(), stop(), edit() and delete() run through one
// queue, in the order they were called.

const NO_PSEUDONYMITY = "test-no-pseudonymity";
// Called each time the challenge below has accepted a community: an edit that adds it has validated by then
let onNoPseudonymityChallengeAccepted: (() => void) | undefined;
const noPseudonymityChallenge = (): ChallengeFileInput => ({
    type: "text/plain",
    description: "Refuses a community that aliases its authors.",
    getChallenge: async () => ({ success: true }),
    validateChallengeSettings: ({ community }) => {
        if (community.features?.pseudonymityMode)
            throw Error(`${NO_PSEUDONYMITY} cannot work with features.pseudonymityMode (${community.features.pseudonymityMode})`);
        onNoPseudonymityChallengeAccepted?.();
    }
});

// Holds the next call that asks for the community's DB connection until it is released. For an edit() of a title that is
// the step before its write. `arm` is for an edit that asks for the connection before that: armed once the edit has
// validated, the hold is the step before its write for it too. The edit has stored nothing yet either way.
function holdNextDbConnectionRequest(
    community: LocalCommunity,
    { armed } = { armed: true }
): { held: Deferred; release: Deferred; arm: () => void } {
    const dbHandler = community._dbHandler;
    const initDbIfNeeded = dbHandler.initDbIfNeeded.bind(dbHandler);
    const held = deferred();
    const release = deferred();
    let holding = false;
    dbHandler.initDbIfNeeded = async (...args) => {
        if (armed && !holding) {
            holding = true;
            held.resolve();
            await release.promise;
        }
        return initDbIfNeeded(...args);
    };
    return { held, release, arm: () => (armed = true) };
}

// The titles the community's edits put on the instance, in the order they were applied: an edit emits "update" once it has
function recordAppliedTitles(community: LocalCommunity): string[] {
    const titles: string[] = [];
    community.on("update", () => {
        if (typeof community.title === "string" && titles[titles.length - 1] !== community.title) titles.push(community.title);
    });
    return titles;
}

// What the next start() of the community would load
async function readStoredState(community: LocalCommunity) {
    const dbHandler = community._dbHandler;
    await dbHandler.initDbIfNeeded();
    try {
        return await community._getDbInternalState();
    } finally {
        if (community.state === "stopped") dbHandler.destoryConnection();
    }
}

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("edit() calls that overlap on one community (issue #654)", () => {
    for (const startFirst of [true, false])
        it(`validates the second edit against what the first one leaves (${startFirst ? "started" : "stopped"} community)`, async () => {
            const { pkc, community } = await createOfflineCommunity();
            pkc.registerChallenges({ challenges: { [NO_PSEUDONYMITY]: noPseudonymityChallenge } });
            if (startFirst) await community.start();

            // Each edit is valid on the community as it is, and they are not valid together: the challenge refuses a
            // community that aliases its authors. Both used to validate against the same state and both were stored.
            // The first edit is held once it has validated, before its write.
            const { held, release, arm } = holdNextDbConnectionRequest(community, { armed: false });
            onNoPseudonymityChallengeAccepted = arm;
            const addChallenge = community.edit({ settings: { ...community.settings, challenges: [{ name: NO_PSEUDONYMITY }] } });
            await held.promise;
            onNoPseudonymityChallengeAccepted = undefined;
            const enablePseudonymity = community.edit({ features: { pseudonymityMode: "per-post" } });
            // room for an edit that does not wait for the first one to store and apply itself
            await Promise.race([enablePseudonymity.catch(() => {}), sleep(500)]);
            release.resolve();
            const [addResult, enableResult] = await Promise.allSettled([addChallenge, enablePseudonymity]);

            expect(addResult.status).to.equal("fulfilled");
            expect(enableResult.status).to.equal("rejected");
            expect(((enableResult as PromiseRejectedResult).reason as PKCError).code).to.equal(
                "ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED_FOR_CHALLENGES"
            );
            expect(community.settings?.challenges).to.deep.equal([{ name: NO_PSEUDONYMITY }]);
            expect(community.features?.pseudonymityMode).to.equal(undefined);
            const storedState = await readStoredState(community);
            expect(storedState.settings?.challenges).to.deep.equal([{ name: NO_PSEUDONYMITY }]);
            expect(storedState.features?.pseudonymityMode).to.equal(undefined);
            if (startFirst) await community.stop();
        });

    it("are applied in the order they were called, on the instance and in the DB", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();

        // The first edit is held before its write. The later ones used to run past it, and the first one then wrote
        // its title over theirs.
        const { held, release } = holdNextDbConnectionRequest(community);
        const appliedTitles = recordAppliedTitles(community);
        const first = community.edit({ title: "first" });
        await held.promise;
        const second = community.edit({ title: "second" });
        const third = community.edit({ title: "third" });
        await Promise.race([Promise.all([second, third]), sleep(500)]);
        release.resolve();
        await Promise.all([first, second, third]);

        expect(appliedTitles).to.deep.equal(["first", "second", "third"]);
        expect(community.title).to.equal("third");
        expect((await readStoredState(community)).title).to.equal("third");
        await community.stop();
    });

    it("an edit that is refused does not hold up the one called after it", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();
        const refused = community.edit({ title: 5 as unknown as string });
        const accepted = community.edit({ title: "accepted" });
        await expect(refused).rejects.toMatchObject({ code: "ERR_COMMUNITY_EDIT_OPTIONS_SCHEMA" });
        await expect(accepted).resolves.to.equal(community);
        expect(community.title).to.equal("accepted");
        await community.stop();
    });

    it("an edit made through another instance takes its place in the started instance's order", async () => {
        const { pkc, community } = await createOfflineCommunity();
        await community.start();
        const otherInstance = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
        expect(otherInstance.state).to.equal("stopped");

        const { held, release } = holdNextDbConnectionRequest(community);
        const appliedTitles = recordAppliedTitles(community);
        const first = community.edit({ title: "first" });
        await held.promise;
        const forwarded = otherInstance.edit({ title: "forwarded" });
        const last = community.edit({ title: "last" });
        await Promise.race([Promise.all([forwarded, last]), sleep(500)]);
        release.resolve();
        await Promise.all([first, forwarded, last]);

        // "last" alone does not show the order: it is the final title also when "forwarded" ran ahead of "first"
        expect(appliedTitles).to.deep.equal(["first", "forwarded", "last"]);
        expect(community.title).to.equal("last");
        expect((await readStoredState(community)).title).to.equal("last");
        await community.stop();
    });
});

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("stop() behind an edit() that is still running (issue #654)", () => {
    it("waits for the whole edit, not only for its write", async () => {
        const { community } = await createOfflineCommunity();
        await community.start();
        const title = `edited ${uuidV4()}`;

        // Hold edit() once it has stored the edit, before it puts it on the instance. A stop() called then used to wait
        // for the write only: it tore the community down under the edit that was still running.
        const applyEdit = community.initInternalCommunityBeforeFirstUpdateNoMerge.bind(community);
        const editStored = deferred();
        const releaseEdit = deferred();
        let editHeld = false;
        community.initInternalCommunityBeforeFirstUpdateNoMerge = async (...args) => {
            if (!editHeld) {
                editHeld = true;
                editStored.resolve();
                await releaseEdit.promise;
            }
            return applyEdit(...args);
        };

        const editPromise = community.edit({ title });
        await editStored.promise;
        let stopSettled = false;
        const stopPromise = community.stop().then(() => {
            stopSettled = true;
        });
        await Promise.race([stopPromise, sleep(500)]); // room for a stop() that does not wait for the edit
        expect(stopSettled).to.equal(false);
        expect(community.state).to.equal("started");
        releaseEdit.resolve();
        await expect(editPromise).resolves.to.equal(community);
        await stopPromise;

        expect(community.state).to.equal("stopped");
        expect(community.title).to.equal(title);
        expect((await readStoredState(community)).title).to.equal(title);
    });
});

// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("operations called while a delete() is running or waiting (issue #654)", () => {
    for (const startFirst of [true, false])
        it(`edit(), update() and start() are refused (${startFirst ? "started" : "stopped"} community)`, async () => {
            const { community } = await createOfflineCommunity();
            if (startFirst) await community.start();

            // all called in the turn the delete was called in, before it has stopped or removed anything
            const deletePromise = community.delete();
            // an edit that ran next to the delete, or after it, worked on a DB that was being moved away
            const refused = [community.edit({ title: "edited while being deleted" }), community.update(), community.start()];
            const stopPromise = community.stop(); // allowed: it finds nothing left to stop
            const codes = (await Promise.allSettled(refused)).map((result) =>
                result.status === "rejected" ? (result.reason as PKCError).code : "fulfilled"
            );
            // update() and start() of a community the delete has not stopped yet are refused as those of a started one are
            const whileStarted = startFirst ? "ERR_COMMUNITY_ALREADY_STARTED" : "ERR_COMMUNITY_IS_BEING_DELETED";
            expect(codes).to.deep.equal(["ERR_COMMUNITY_IS_BEING_DELETED", whileStarted, whileStarted]);
            await expect(stopPromise).resolves.to.equal(undefined);
            await deletePromise;
            expect(community.state).to.equal("stopped");
        });

    it("update() of a community that is updating already is refused too, and not passed over as one that has nothing to do", async () => {
        const { community } = await createOfflineCommunity();
        await community.update();
        expect(community.state).to.equal("updating");

        const deletePromise = community.delete();
        await expect(community.update()).rejects.toMatchObject({ code: "ERR_COMMUNITY_IS_BEING_DELETED" });
        await deletePromise;
        expect(community.state).to.equal("stopped");
    });
});

// Each of these calls another operation of the same instance from inside one that is running. Such a call does not go
// through the queue: it would wait there for the operation that is calling it.
// Not over RPC: drives a LocalCommunity in this process with fake kubo and pubsub clients (see the header)
describeSkipIfRpc("an operation that runs another one of the same instance (issue #654)", () => {
    it("start() that edits the community to install its default challenges resolves", async () => {
        const { community } = await createOfflineCommunity();
        // not what the community has stored, so start() edits it in
        community._defaultCommunityChallenges = [];
        await community.start();
        expect(community.state).to.equal("started");
        expect(community.settings?.challenges).to.deep.equal([]);
        await community.stop();
    });

    it("delete() of a started community, which stops it first, resolves", async () => {
        const { community, subscribedTopics, isStartLocked } = await createOfflineCommunity();
        const challengeTopic = communityChallengePubsubTopic(community);
        await community.start();
        await community.delete();
        expect(community.state).to.equal("stopped");
        expect(subscribedTopics()).to.not.include(challengeTopic);
        expect(await isStartLocked()).to.equal(false);
    });

    it("delete() called on another instance of a started community stops and deletes the started one", async () => {
        const { pkc, community } = await createOfflineCommunity();
        await community.start();
        const otherInstance = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
        const dbPath = path.join(pkc.dataPath!, "communities", community.address);
        expect(fs.existsSync(dbPath)).to.equal(true);
        await otherInstance.delete();
        expect(community.state).to.equal("stopped");
        expect(otherInstance.state).to.equal("stopped");
        // stopped is not deleted: the community's DB is gone from where a start() would open it
        expect(fs.existsSync(dbPath)).to.equal(false);
    });

    it("a start() that a 'stopped' listener calls runs once the stop() is done", async () => {
        const { community, isStartLocked } = await createOfflineCommunity();
        await community.start();
        const countUnlocks = countStartUnlocks(community);
        let restart: Promise<void> | undefined;
        community.on("statechange", (state) => {
            if (state === "stopped" && !restart) restart = community.start();
        });
        await community.stop();
        expect(restart).to.not.equal(undefined);
        await restart;
        expect(community.state).to.equal("started");
        expect(await isStartLocked()).to.equal(true);
        expect(countUnlocks()).to.equal(1); // the stop's teardown, and no other
        await community.stop();
    });
});
