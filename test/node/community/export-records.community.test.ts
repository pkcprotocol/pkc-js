// The exports of a community are shared by all of its instances and stored once they are finished, whichever instance
// ran them and whatever happens to the community meanwhile (#668, #632, #622). Every test runs its own PKC or its own
// in-process RPC server, so it does not depend on the shared test server.
import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { existsSync, promises as fsPromises } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { backupCommunityDb } from "../../../dist/node/runtime/node/util.js";
import { isRpcFlagOn, mockPKC, mockRpcServerPKC } from "../../../dist/node/test/test-util.js";
import { itSkipIfRpc } from "../../helpers/conditional-tests.js";
import { createInProcessRpcServer, uniqueTmpDataPath } from "../../helpers/rpc-server-harness.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";
import type { CommunityExportRecord } from "../../../dist/node/community/types.js";

type ServerInternals = {
    pkc: PKCType;
    _startedCommunities: Record<string, LocalCommunity | "pending">;
};

async function pollUntil(condition: () => boolean, message: string, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
        await new Promise((r) => setTimeout(r, 10));
    }
}
const isDone = (records: CommunityExportRecord[], id: string) =>
    records.some((r) => r.exportId === id && (r.progress === 1 || r.error !== undefined));

function storedExports(pkc: PKCType, address: string): CommunityExportRecord[] {
    const db = new Database(path.join(pkc.dataPath!, "communities", address), { readonly: true });
    try {
        const row = db.prepare("SELECT value FROM keyv WHERE key = 'keyv:EXPORTS'").get() as { value: string } | undefined;
        return row ? JSON.parse(row.value).value : [];
    } finally {
        db.close();
    }
}
// Makes the backup take many steps, so an export stays in progress long enough to observe
function padDb(pkc: PKCType, address: string, megabytes: number) {
    const db = new Database(path.join(pkc.dataPath!, "communities", address));
    db.exec("CREATE TABLE IF NOT EXISTS padding (data BLOB)");
    const insert = db.prepare("INSERT INTO padding VALUES (randomblob(1048576))");
    db.transaction(() => {
        for (let i = 0; i < megabytes; i++) insert.run();
    })();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
}

const cleanups: (() => Promise<unknown>)[] = [];
// Removed once the test is over and not by a cleanup: a test that restarts its server runs the cleanups halfway and
// opens the same data path again. The padded databases and their backups add up to gigabytes over a few runs
const dataPaths = new Set<string>();
afterEach(async () => {
    try {
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    } finally {
        // retried, since Windows can keep a file busy for a moment after it is closed
        for (const dataPath of dataPaths) await fsPromises.rm(dataPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        dataPaths.clear();
    }
});

async function embedded(dataPath = uniqueTmpDataPath("export-records")) {
    dataPaths.add(dataPath);
    const pkc = await mockPKC({ dataPath });
    cleanups.push(async () => pkc.destroyed || pkc.destroy());
    return pkc;
}
async function rpc(dataPath = uniqueTmpDataPath("export-records-rpc"), allowPrivateKeyExport?: boolean) {
    dataPaths.add(dataPath);
    const serverPKC = await mockRpcServerPKC({ dataPath });
    const { rpcServer, rpcUrl } = await createInProcessRpcServer({ serverPKC, authKey: "export-records", allowPrivateKeyExport });
    cleanups.push(() => rpcServer.destroy());
    const newClient = async () => {
        const client = await mockPKC({ pkcRpcClientsOptions: [rpcUrl], dataPath: undefined });
        cleanups.push(() => client.destroy());
        return client;
    };
    return { serverPKC, rpcUrl, internals: rpcServer as unknown as ServerInternals, newClient };
}

type ExportingCommunity = LocalCommunity | RpcLocalCommunity;

async function exportAndWait(community: ExportingCommunity): Promise<CommunityExportRecord> {
    const { exportId } = await community.export();
    await pollUntil(() => isDone(community.exports, exportId), "export done");
    const record = community.exports.find((r) => r.exportId === exportId)!;
    expect(record.error).to.equal(undefined);
    return record;
}
// Resolves while the backup is being copied
async function startExport(community: ExportingCommunity, { waitForProgress = true } = {}): Promise<{ exportId: string }> {
    const { exportId } = await community.export();
    if (waitForProgress) await pollUntil(() => community.exports.some((r) => r.exportId === exportId && r.progress > 0), "export running");
    expect(isDone(community.exports, exportId), "the test needs an export that still runs").to.equal(false);
    return { exportId };
}
const counts = (pkc: PKCType, ...communities: ExportingCommunity[]) => ({
    stored: storedExports(pkc, communities[0].address).length,
    listed: communities.map((community) => community.exports.length)
});

// Enough for a backup to be caught while it runs
const PADDING_MB = 60;

// RPC: skipped, every test builds its own embedded PKC or in-process RPC server
describe("export records", () => {
    describe("embedded", () => {
        itSkipIfRpc("a community that was never started stores its export (#668)", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            await exportAndWait(community);
            const second = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
            expect(counts(pkc, community, second)).to.deep.equal({ stored: 1, listed: [1, 1] });
        });

        itSkipIfRpc("a community stores its exports whether it is started, stopped or started again (#668)", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            await community.start();
            await exportAndWait(community);
            expect(counts(pkc, community)).to.deep.equal({ stored: 1, listed: [1] });
            await community.stop();
            await exportAndWait(community);
            expect(counts(pkc, community)).to.deep.equal({ stored: 2, listed: [2] });
            await community.start();
            await exportAndWait(community);
            expect(counts(pkc, community)).to.deep.equal({ stored: 3, listed: [3] });
        });

        itSkipIfRpc("an export that runs while the community starts and stops is stored", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            padDb(pkc, community.address, PADDING_MB);
            const { exportId } = await startExport(community);
            await community.start();
            await community.stop();
            await pollUntil(() => isDone(community.exports, exportId), "export done");
            expect(storedExports(pkc, community.address)).toMatchObject([{ exportId, progress: 1 }]);
        });

        itSkipIfRpc("an export made on another instance of a started community is the started one's too", async () => {
            const pkc = await embedded();
            const started = (await pkc.createCommunity()) as LocalCommunity;
            await started.start();
            const second = (await pkc.createCommunity({ address: started.address })) as LocalCommunity;
            const seenByStarted: number[] = [];
            started.on("exportschange", (records) => seenByStarted.push(records[0].progress));
            await exportAndWait(second);
            expect(counts(pkc, started, second)).to.deep.equal({ stored: 1, listed: [1, 1] });
            expect(seenByStarted.at(0), "events reach a listener on the other instance").to.equal(0);
            expect(seenByStarted.at(-1)).to.equal(1);
            await exportAndWait(started); // must not store its own list over the other one's
            expect(counts(pkc, started, second)).to.deep.equal({ stored: 2, listed: [2, 2] });
        });

        itSkipIfRpc("two instances of a stopped community export one after the other", async () => {
            const pkc = await embedded();
            const a = (await pkc.createCommunity()) as LocalCommunity;
            const b = (await pkc.createCommunity({ address: a.address })) as LocalCommunity;
            padDb(pkc, a.address, PADDING_MB);
            let atTheSameTime = 0;
            a.on("exportschange", (records) => {
                atTheSameTime = Math.max(atTheSameTime, records.filter((r) => r.progress > 0 && r.progress < 1 && !r.error).length);
            });
            const [first, second] = await Promise.all([a.export(), b.export()]);
            await pollUntil(() => isDone(b.exports, first.exportId) && isDone(a.exports, second.exportId), "both done");
            expect(atTheSameTime).to.equal(1);
            expect(counts(pkc, a, b)).to.deep.equal({ stored: 2, listed: [2, 2] });
        });

        itSkipIfRpc("an instance opened during an export sees it and does not disturb it", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            padDb(pkc, community.address, PADDING_MB);
            const { exportId } = await startExport(community);
            const second = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
            const seen = second.exports;
            expect(seen.length).to.equal(1);
            expect(seen[0].progress).to.be.greaterThan(0);
            await pollUntil(() => isDone(second.exports, exportId), "export done");
            expect(counts(pkc, community, second)).to.deep.equal({ stored: 1, listed: [1, 1] });
        });

        itSkipIfRpc("a running export writes nothing to the database and never goes backwards", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            padDb(pkc, community.address, PADDING_MB);
            const progress: number[] = [];
            const storedMeanwhile: number[] = [];
            // Writes to the database at every step of the copy, as a busy community does
            const db = new Database(path.join(pkc.dataPath!, "communities", community.address));
            community.on("exportschange", (records) => {
                progress.push(records[0].progress);
                if (isDone(records, records[0].exportId)) return;
                storedMeanwhile.push(storedExports(pkc, community.address).length);
                db.prepare("INSERT INTO padding VALUES (randomblob(1000))").run();
            });
            const rec = await exportAndWait(community);
            const rowsInSource = db.prepare("SELECT count(*) AS n FROM padding").get() as { n: number };
            db.close();
            const copy = new Database(fileURLToPath(rec.url!), { readonly: true });
            const integrity = copy.pragma("integrity_check", { simple: true });
            const rowsInCopy = copy.prepare("SELECT count(*) AS n FROM padding").get() as { n: number };
            copy.close();
            expect(integrity).to.equal("ok");
            expect(rowsInSource.n, "the writes went through").to.be.greaterThan(rowsInCopy.n);
            expect(rowsInCopy.n, "only the write made before the copy began is in it").to.equal(PADDING_MB + 1);
            expect(storedMeanwhile.every((n) => n === 0)).to.equal(true);
            expect(progress, "every value is reported once, in order").to.deep.equal([...new Set(progress)].sort((x, y) => x - y));
        });

        itSkipIfRpc("a copy is not started over by writes to the database", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            padDb(pkc, community.address, PADDING_MB);
            const file = path.join(pkc.dataPath!, "communities", community.address);
            const writer = new Database(file);
            const steps: number[] = [];
            await backupCommunityDb({
                openSource: async () => {
                    const db = new Database(file, { readonly: true });
                    return { db, release: () => void (db.open && db.close()) };
                },
                destPath: path.join(pkc.dataPath!, "exports", "copy.sqlite"),
                includePrivateKey: true,
                onProgress: (progress) => {
                    steps.push(progress);
                    if (steps.length % 20 === 0) writer.prepare("INSERT INTO padding VALUES (randomblob(1000))").run();
                }
            });
            writer.close();
            expect(steps.length).to.be.greaterThan(100);
            expect(steps.filter((progress, i) => i > 0 && progress < steps[i - 1]).length, "times the copy started over").to.equal(0);
        });

        itSkipIfRpc("pkc.destroy() ends the exports of a community that is not started, and no later export starts", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            padDb(pkc, community.address, PADDING_MB);
            const running = await startExport(community);
            const queued = await community.export();
            await pkc.destroy();
            expect(community.exports.map((r) => [r.exportId, r.error?.code])).to.deep.equal([
                [running.exportId, "ERR_EXPORT_CANCELLED"],
                [queued.exportId, "ERR_EXPORT_CANCELLED"]
            ]);
            expect(storedExports(pkc, community.address).length).to.equal(2);
            expect(await fsPromises.readdir(path.join(pkc.dataPath!, "exports")), "no partial file is left").to.deep.equal([]);
            await expect(community.export()).rejects.toMatchObject({ code: "ERR_PKC_IS_DESTROYED" });
        });

        itSkipIfRpc("pkc.destroy() leaves the exports of another pkc on the same data path alone", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            padDb(pkc, community.address, PADDING_MB);
            const other = await embedded(pkc.dataPath);
            const onOther = (await other.createCommunity({ address: community.address })) as LocalCommunity;
            const { exportId } = await startExport(onOther);
            await pkc.destroy();
            await pollUntil(() => isDone(onOther.exports, exportId), "export done");
            expect(storedExports(other, community.address)).toMatchObject([{ exportId, progress: 1 }]);
        });

        itSkipIfRpc("a queued export that is cancelled ends at once, and the running one goes on", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            padDb(pkc, community.address, PADDING_MB);
            const running = await startExport(community);
            const abort = new AbortController();
            const queued = await community.export({ signal: abort.signal });
            abort.abort();
            const byId = (id: string) => community.exports.find((r) => r.exportId === id)!;
            expect(byId(queued.exportId).error?.code).to.equal("ERR_EXPORT_CANCELLED");
            expect(isDone(community.exports, running.exportId)).to.equal(false);
            await pollUntil(() => isDone(community.exports, running.exportId), "export done");
            expect(byId(running.exportId).progress).to.equal(1);
        });

        for (const state of ["started", "stopped"] as const)
            itSkipIfRpc(`an export goes on through a rename of a ${state} community, under the new name`, async () => {
                const pkc = await embedded();
                const community = (await pkc.createCommunity()) as LocalCommunity;
                const oldAddress = community.address;
                padDb(pkc, oldAddress, PADDING_MB);
                if (state === "started") await community.start();
                await exportAndWait(community); // stored under the old address
                const { exportId } = await startExport(community);
                const queued = await community.export(); // copies after the rename, from the new file
                const namesSeen: (string | undefined)[] = [];
                community.on("exportschange", (records) => namesSeen.push(records.find((r) => r.exportId === exportId)!.name));
                const newName = `renamed-export-${Date.now()}.bso`;
                await community.edit({ name: newName });
                await pollUntil(() => isDone(community.exports, exportId) && isDone(community.exports, queued.exportId), "exports done");
                expect(namesSeen).to.include(newName);
                expect(storedExports(pkc, newName).map((r) => [r.name, r.progress])).to.deep.equal([
                    [undefined, 1],
                    [newName, 1],
                    [newName, 1]
                ]);
                expect(existsSync(path.join(pkc.dataPath!, "communities", oldAddress)), "the old file is gone").to.equal(false);
                const reopened = (await pkc.createCommunity({ address: newName })) as LocalCommunity;
                expect(reopened.exports.length).to.equal(3);
            });

        itSkipIfRpc("an export that finishes while a rename moves the database is stored in the new file", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const state = community._getExportsState()!;
            const move = await state.beginMove();
            state.add({ exportId: randomUUID(), publicKey: community.publicKey!, includePrivateKey: false, progress: 0 });
            const [{ exportId }] = community.exports;
            state.update(exportId, { error: { code: "ERR_EXPORT_BACKUP_FAILED", message: "test" } });
            expect(storedExports(pkc, community.address), "the old file is not written any more").to.deep.equal([]);
            move.end(community.address);
            expect(storedExports(pkc, community.address).map((r) => r.exportId)).to.deep.equal([exportId]);
        });

        itSkipIfRpc("an export that finishes while a rename moves the database takes the new name", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const before = await exportAndWait(community);
            const state = community._getExportsState()!;
            const exportId = randomUUID();
            state.add({ exportId, publicKey: community.publicKey!, includePrivateKey: false, progress: 0 });
            const move = await state.beginMove();
            state.update(exportId, { error: { code: "ERR_EXPORT_BACKUP_FAILED", message: "test" } });
            const file = path.join(pkc.dataPath!, "communities", community.address);
            await fsPromises.copyFile(file, path.join(path.dirname(file), "new-name.bso"));
            move.end("new-name.bso");
            expect(storedExports(pkc, "new-name.bso").map((r) => [r.exportId, r.name])).to.deep.equal([
                [before.exportId, undefined],
                [exportId, "new-name.bso"]
            ]);
        });

        itSkipIfRpc("exportPath can't be a file among the live databases, whose community it would overwrite", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const other = (await pkc.createCommunity()) as LocalCommunity;
            // its own DB, another community's, and the one it has after a rename
            for (const name of [community.address, other.address, "future-name.bso", path.join("deleted", "x.sqlite")])
                await expect(community.export({ exportPath: path.join(pkc.dataPath!, "communities", name) }), name).rejects.toMatchObject({
                    code: "ERR_EXPORT_PATH_TARGETS_LIVE_DB"
                });
            expect(community.exports).to.deep.equal([]);
        });

        itSkipIfRpc("a cancellation that comes after the backup replaced an older one does not remove it", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const abort = new AbortController();
            const destPath = path.join(pkc.dataPath!, "my-backups", "refreshed.sqlite");
            await community.export({ exportPath: destPath });
            await pollUntil(() => community.exports[0].progress === 1, "older backup done");
            const rename = fsPromises.rename;
            const spy = vi.spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
                await rename(from, to);
                if (to === destPath) abort.abort();
            });
            try {
                const { exportId } = await community.export({ exportPath: destPath, signal: abort.signal });
                await pollUntil(() => isDone(community.exports, exportId), "export over");
            } finally {
                spy.mockRestore();
            }
            expect(abort.signal.aborted).to.equal(true);
            expect(community.exports[1]).toMatchObject({ progress: 1 });
            expect(existsSync(destPath)).to.equal(true);
        });

        itSkipIfRpc("a backup does not carry the records of earlier exports", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            await exportAndWait(community);
            for (const includePrivateKey of [false, true]) {
                const { exportId } = await community.export({ includePrivateKey });
                await pollUntil(() => isDone(community.exports, exportId), "export done");
                const backup = new Database(fileURLToPath(community.exports.find((r) => r.exportId === exportId)!.url!), {
                    readonly: true
                });
                expect(backup.prepare("SELECT value FROM keyv WHERE key = 'keyv:EXPORTS'").get()).to.equal(undefined);
                backup.close();
            }
        });

        itSkipIfRpc("a record is not stored in the database of another community that took the address", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const other = (await pkc.createCommunity()) as LocalCommunity;
            const file = (address: string) => path.join(pkc.dataPath!, "communities", address);
            const state = community._getExportsState()!;
            await fsPromises.copyFile(file(other.address), file(community.address)); // as another process would leave it
            const exportId = randomUUID();
            state.add({ exportId, publicKey: community.publicKey!, includePrivateKey: false, progress: 0 });
            state.update(exportId, { error: { code: "ERR_EXPORT_BACKUP_FAILED", message: "test" } });
            expect(storedExports(pkc, community.address)).to.deep.equal([]);
        });

        itSkipIfRpc("a record that could not be stored is stored with the next one", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const file = path.join(pkc.dataPath!, "communities", community.address);
            const first = await startExport(community, { waitForProgress: false });
            await fsPromises.rename(file, `${file}-away`); // synchronous until here: the copy has not opened the file
            await pollUntil(() => isDone(community.exports, first.exportId), "export over");
            await fsPromises.rename(`${file}-away`, file);
            await exportAndWait(community);
            expect(counts(pkc, community)).to.deep.equal({ stored: 2, listed: [2] });
        });

        itSkipIfRpc("a record whose backup file was removed is dropped when the community is loaded", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const gone = await exportAndWait(community);
            await exportAndWait(community);
            await fsPromises.rm(fileURLToPath(gone.url!));
            const second = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
            expect(counts(pkc, community, second)).to.deep.equal({ stored: 1, listed: [1, 1] });
        });

        itSkipIfRpc("a listener is all that ties the shared exports to an instance", async () => {
            const pkc = await embedded();
            const community = (await pkc.createCommunity()) as LocalCommunity;
            const listeners = (community._getExportsState() as unknown as { _listeners: Set<unknown> })._listeners;
            const second = (await pkc.createCommunity({ address: community.address })) as LocalCommunity;
            expect(second._getExportsState()).to.equal(community._getExportsState());
            expect(listeners.size).to.equal(0);
            const [a, b] = [() => {}, () => {}];
            second.on("exportschange", a);
            second.on("exportschange", b);
            expect(listeners.size).to.equal(1);
            second.removeListener("exportschange", a);
            expect(listeners.size).to.equal(1);
            second.removeListener("exportschange", b);
            expect(listeners.size).to.equal(0);
        });
    });

    describe("over RPC", () => {
        const startedOf = (internals: ServerInternals, address: string) => internals._startedCommunities[address] as LocalCommunity;

        itSkipIfRpc("a community the client opened before it was started (#632)", async () => {
            const { serverPKC, internals, newClient } = await rpc();
            const community = (await (await newClient()).createCommunity()) as RpcLocalCommunity;
            await community.start();
            await exportAndWait(community);
            expect(counts(serverPKC, community, startedOf(internals, community.address))).to.deep.equal({ stored: 1, listed: [1, 1] });
        });

        itSkipIfRpc("a community that was stopped and started again (#632)", async () => {
            const { serverPKC, internals, newClient } = await rpc();
            const community = (await (await newClient()).createCommunity()) as RpcLocalCommunity;
            const other = (await (await newClient()).createCommunity({ address: community.address })) as RpcLocalCommunity;
            other.on("exportschange", () => {});
            for (let i = 1; i <= 3; i++) {
                await community.start();
                await exportAndWait(community);
                await pollUntil(() => other.exports.length === i, "the subscription of the other client still gets the exports");
                expect(counts(serverPKC, community, startedOf(internals, community.address))).to.deep.equal({ stored: i, listed: [i, i] });
                await community.stop();
            }
        });

        itSkipIfRpc("two clients that make the first exports of a stopped community at the same moment (#622)", async () => {
            const { serverPKC, newClient } = await rpc();
            const created = (await serverPKC.createCommunity()) as LocalCommunity;
            const [a, b] = await Promise.all([newClient(), newClient()]);
            const param = { publicKey: created.publicKey! };
            const ids = (await Promise.all([a, b].map((c) => c._pkcRpcClient!.exportCommunity(param)))).map((r) => r.exportId);
            const late = (await a.createCommunity({ address: created.address })) as RpcLocalCommunity;
            late.on("exportschange", () => {});
            await pollUntil(() => ids.every((id) => isDone(late.exports, id)), "both listed and done");
            expect(counts(serverPKC, created, late)).to.deep.equal({ stored: 2, listed: [2, 2] });
        });

        itSkipIfRpc("a client that opens the community during an export sees its progress", async () => {
            const { serverPKC, newClient } = await rpc();
            const community = (await (await newClient()).createCommunity()) as RpcLocalCommunity;
            padDb(serverPKC, community.address, PADDING_MB);
            const { exportId } = await startExport(community);
            const late = (await (await newClient()).createCommunity({ address: community.address })) as RpcLocalCommunity;
            expect(late.exports.map((r) => r.exportId)).to.deep.equal([exportId]);
            expect(late.exports[0].progress).to.be.greaterThan(0);
            // Without a listener a client that is not started keeps the list it was opened with (#490)
            late.on("exportschange", () => {});
            await pollUntil(() => isDone(late.exports, exportId), "export done");
        });

        itSkipIfRpc("cancelExport of another client ends an export of a community that is not started", async () => {
            const { serverPKC, newClient } = await rpc();
            const community = (await (await newClient()).createCommunity()) as RpcLocalCommunity;
            padDb(serverPKC, community.address, PADDING_MB);
            const { exportId } = await startExport(community);
            await (await newClient())._pkcRpcClient!.cancelExport({ exportId });
            await pollUntil(() => isDone(community.exports, exportId), "export over");
            expect(community.exports[0].error?.code).to.equal("ERR_EXPORT_CANCELLED");
        });

        itSkipIfRpc("cancelExport ends an export that another pkc of the server's process started", async () => {
            const { serverPKC, newClient } = await rpc();
            const other = await embedded(serverPKC.dataPath);
            const onOther = (await other.createCommunity()) as LocalCommunity;
            padDb(other, onOther.address, PADDING_MB);
            const { exportId } = await startExport(onOther);
            const client = await newClient();
            const community = (await client.createCommunity({ address: onOther.address })) as RpcLocalCommunity;
            expect(community.exports.map((r) => r.exportId)).to.deep.equal([exportId]);
            await client._pkcRpcClient!.cancelExport({ exportId });
            expect(onOther.exports[0].error?.code).to.equal("ERR_EXPORT_CANCELLED");
        });

        for (const state of ["started", "stopped"] as const)
            itSkipIfRpc(`deleting a ${state} community ends its exports and says why`, async () => {
                const { serverPKC, newClient } = await rpc();
                const community = (await (await newClient()).createCommunity()) as RpcLocalCommunity;
                padDb(serverPKC, community.address, PADDING_MB);
                const owner = (await (await newClient()).createCommunity({ address: community.address })) as RpcLocalCommunity;
                if (state === "started") await owner.start();
                const finished = await exportAndWait(community);
                const running = await startExport(community);
                const queued = await community.export();
                await owner.delete();
                await pollUntil(() => isDone(community.exports, queued.exportId), "the client is told");
                const errors = community.exports.map((r) => [r.exportId, r.error?.code]);
                expect(errors).to.deep.equal([
                    [finished.exportId, undefined],
                    [running.exportId, "ERR_EXPORT_COMMUNITY_DELETED"],
                    [queued.exportId, "ERR_EXPORT_COMMUNITY_DELETED"]
                ]);
                expect(await fsPromises.readdir(path.join(serverPKC.dataPath!, "exports")), "the finished backup is kept").to.deep.equal([
                    `${finished.exportId}.sqlite`
                ]);
            });

        itSkipIfRpc("a settings change ends the exports and says why, and one made after it is left alone", async () => {
            const { serverPKC, internals, rpcUrl, newClient } = await rpc();
            const client = await newClient();
            const community = (await client.createCommunity()) as RpcLocalCommunity;
            padDb(serverPKC, community.address, PADDING_MB);
            await community.start();
            community.on("exportschange", () => {});
            const running = await startExport(community);
            const queued = await community.export();

            const rpcClient = client.clients.pkcRpcClients[rpcUrl];
            await pollUntil(() => Boolean(rpcClient.settings), "the client has the server's settings");
            const { resolveAuthorNames, validatePages, publishInterval, updateInterval, noData, httpRoutersOptions } =
                rpcClient.settings!.pkcOptions;
            const pkcOptions = { resolveAuthorNames, validatePages, publishInterval, updateInterval, noData, httpRoutersOptions };
            await rpcClient.setSettings({ pkcOptions: { ...pkcOptions, userAgent: "export-settings-change" } });
            cleanups.push(async () => serverPKC.destroyed || serverPKC.destroy());
            expect(internals.pkc, "the server runs on a new pkc").to.not.equal(serverPKC);

            await pollUntil(() => isDone(community.exports, queued.exportId), "the client is told");
            expect(community.exports.map((r) => [r.exportId, r.error?.code])).to.deep.equal([
                [running.exportId, "ERR_EXPORT_SETTINGS_CHANGED"],
                [queued.exportId, "ERR_EXPORT_SETTINGS_CHANGED"]
            ]);

            const after = await startExport(community);
            await serverPKC.destroy(); // what the server does a minute after the change
            await pollUntil(() => isDone(community.exports, after.exportId), "export done");
            expect(community.exports.find((r) => r.exportId === after.exportId)!.progress).to.equal(1);
            expect(storedExports(internals.pkc, community.address).length).to.equal(3);
        });

        itSkipIfRpc("a download removes the record and the file, also after the server was restarted", async () => {
            const first = await rpc();
            const community = (await (await first.newClient()).createCommunity()) as RpcLocalCommunity;
            const { dataPath } = first.serverPKC;
            const address = community.address;
            const downloaded = await exportAndWait(community);
            await (await fetch(downloaded.url!)).arrayBuffer();
            await pollUntil(() => storedExports(first.serverPKC, address).length === 0, "the stored record is removed");
            const kept = await exportAndWait(community);
            for (const cleanup of cleanups.splice(0).reverse()) await cleanup();

            const second = await rpc(dataPath);
            const origin = new URL(second.rpcUrl).host;
            const file = path.join(dataPath!, "exports", `${kept.exportId}.sqlite`);
            // nobody has opened the community on this server yet
            const response = await fetch(`http://${origin}/exports/${kept.exportId}`);
            expect(response.status).to.equal(200);
            await response.arrayBuffer();
            await pollUntil(() => !existsSync(file), "the file is removed");
            const reopened = (await (await second.newClient()).createCommunity({ address })) as RpcLocalCommunity;
            expect(reopened.exports).to.deep.equal([]);
            expect(storedExports(second.serverPKC, address)).to.deep.equal([]);
        });

        itSkipIfRpc("a server that does not give out private keys hides the backups that hold one", async () => {
            const { serverPKC, rpcUrl, newClient } = await rpc(undefined, false);
            const onServer = (await serverPKC.createCommunity()) as LocalCommunity;
            const { exportId: withKey } = await onServer.export({ includePrivateKey: true });
            await pollUntil(() => isDone(onServer.exports, withKey), "export done");
            const { exportId: withoutKey } = await exportAndWait(onServer);
            const client = (await (await newClient()).createCommunity({ address: onServer.address })) as RpcLocalCommunity;
            expect(client.exports.map((r) => r.exportId)).to.deep.equal([withoutKey]);
            const response = await fetch(`http://${new URL(rpcUrl).host}/exports/${withKey}`);
            await response.body?.cancel();
            expect(response.status).to.equal(404);
        });

        itSkipIfRpc("a server that does not give out private keys looks at the file, not at its record", async () => {
            const { serverPKC, rpcUrl } = await rpc(undefined, false);
            const statusOf = async (exportId: string) => {
                const response = await fetch(`http://${new URL(rpcUrl).host}/exports/${exportId}`);
                await response.body?.cancel();
                return response.status;
            };
            const onServer = (await serverPKC.createCommunity()) as LocalCommunity;
            const exportPath = path.join(serverPKC.dataPath!, "my-backups", "reused.sqlite");
            const { exportId: older } = await onServer.export({ exportPath });
            await pollUntil(() => isDone(onServer.exports, older), "export done");
            expect(await statusOf(older), "it holds no key").to.equal(200);
            const { exportId: newer } = await onServer.export({ exportPath, includePrivateKey: true });
            await pollUntil(() => isDone(onServer.exports, newer), "export done");
            expect(await statusOf(older), "its path holds a newer backup, with the key").to.equal(404);

            // a file without a record, as after a restart
            const { exportId: withKey } = await onServer.export({ includePrivateKey: true });
            await pollUntil(() => isDone(onServer.exports, withKey), "export done");
            const unknownId = randomUUID();
            const exportsDir = path.join(serverPKC.dataPath!, "exports");
            await fsPromises.copyFile(path.join(exportsDir, `${withKey}.sqlite`), path.join(exportsDir, `${unknownId}.sqlite`));
            expect(await statusOf(unknownId)).to.equal(404);
        });

        itSkipIfRpc("a download leaves a backup the owner made at a path of their own", async () => {
            const { serverPKC, newClient } = await rpc();
            const onServer = (await serverPKC.createCommunity()) as LocalCommunity;
            const exportPath = path.join(serverPKC.dataPath!, "exports", "mine.sqlite"); // also where default ones go
            const { exportId } = await onServer.export({ exportPath });
            await pollUntil(() => isDone(onServer.exports, exportId), "export done");
            const client = (await (await newClient()).createCommunity({ address: onServer.address })) as RpcLocalCommunity;
            const response = await fetch(client.exports[0].url!);
            expect((await response.arrayBuffer()).byteLength).to.equal(client.exports[0].size);
            await new Promise((resolve) => setTimeout(resolve, 300)); // the server cleans up after the response is closed
            expect(existsSync(exportPath)).to.equal(true);
            expect(onServer.exports.length).to.equal(1);
        });

        // Windows: skipped, creating a symlink needs a privilege there
        it.skipIf(isRpcFlagOn() || process.platform === "win32")(
            "a download removes a backup made through another spelling of the data path",
            async () => {
                const { serverPKC, newClient } = await rpc();
                const link = `${serverPKC.dataPath!}-link`;
                await fsPromises.symlink(serverPKC.dataPath!, link);
                cleanups.push(() => fsPromises.unlink(link));
                const other = await embedded(link);
                const onOther = (await other.createCommunity()) as LocalCommunity;
                const { url: fileUrl } = await exportAndWait(onOther);
                const client = (await (await newClient()).createCommunity({ address: onOther.address })) as RpcLocalCommunity;
                await (await fetch(client.exports[0].url!)).arrayBuffer();
                await pollUntil(() => onOther.exports.length === 0, "the record is removed", 5_000);
                expect(existsSync(fileURLToPath(fileUrl!))).to.equal(false);
            }
        );

        itSkipIfRpc("a download of a deleted community's backup removes its record from who still follows it", async () => {
            const { newClient } = await rpc();
            const community = (await (await newClient()).createCommunity()) as RpcLocalCommunity;
            community.on("exportschange", () => {});
            const { url } = await exportAndWait(community);
            const owner = (await (await newClient()).createCommunity({ address: community.address })) as RpcLocalCommunity;
            await owner.delete();
            const response = await fetch(url!);
            expect(response.status).to.equal(200);
            await response.arrayBuffer();
            await pollUntil(() => community.exports.length === 0, "the record is removed");
        });

        itSkipIfRpc("a finished export is listed after the server was restarted", async () => {
            const first = await rpc();
            const community = (await (await first.newClient()).createCommunity()) as RpcLocalCommunity;
            const { exportId } = await exportAndWait(community);
            const { dataPath } = first.serverPKC;
            for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
            const second = await rpc(dataPath);
            const reopened = (await (await second.newClient()).createCommunity({ address: community.address })) as RpcLocalCommunity;
            expect(reopened.exports).toMatchObject([{ exportId, progress: 1 }]);
        });
    });
});
