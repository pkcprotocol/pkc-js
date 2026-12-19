import path from "node:path";
import os from "node:os";
import { existsSync, promises as fsPromises } from "node:fs";
import { fileURLToPath } from "node:url";
import { v4 as uuidV4 } from "uuid";
import Database from "better-sqlite3";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { STORAGE_KEYS } from "../../../../constants.js";
import { isStringDomain } from "../../../../domain-util.js";
import type { CommunityExportRecord } from "../../../../community/types.js";
import { KeyvBetterSqlite3 } from "../keyv-better-sqlite3.js";
import { normalizeRegistryDataPath } from "./registry.js";

export const EXPORTS_KEY = STORAGE_KEYS[STORAGE_KEYS.EXPORTS];

export type ExportsListener = (records: CommunityExportRecord[]) => void;
export type ExportEndReason = NonNullable<CommunityExportRecord["error"]>;

export function cloneExportRecord(record: CommunityExportRecord): CommunityExportRecord {
    return {
        ...record,
        ...(record.error ? { error: { ...record.error } } : {})
    };
}

// Done, failed or cancelled. Only these are stored: an export that is still running can't be resumed by another
// process, and a write to the DB while it is being copied costs the copy a restart
export function isFinishedExport(record: CommunityExportRecord): boolean {
    return record.progress === 1 || record.error !== undefined;
}

function isBackupFileMissing(record: CommunityExportRecord): boolean {
    if (record.error || !record.url) return false;
    try {
        const parsed = new URL(record.url);
        return parsed.protocol === "file:" && !existsSync(fileURLToPath(parsed));
    } catch {
        return true;
    }
}

// The exports of one community in this process, shared by all of its LocalCommunity instances (issues #668, #632,
// #622). A community can have several: the started one, others the caller created, the ones an RPC server creates to
// answer a call. Held per instance, the list, the queue and the events disagreed between them, and each one stored its
// own whole list over what the others had stored.
// It writes to the community's DB through a connection of its own that it opens, uses and closes in one synchronous
// run. So it does not matter whether the community is running, and no start(), stop() or edit() can get in between.
export class CommunityExportsState {
    readonly dataPath: string;
    readonly key: string;
    private _address: string;
    private readonly _publicKey: string;
    private _log: Logger;
    private _records: CommunityExportRecord[] = [];
    private _listeners = new Set<ExportsListener>();
    // Finished or removed, and not in the DB yet. They stay here when a write fails, and go with the next one
    private _toStore = new Set<string>();
    private _toRemove = new Set<string>();
    private _move?: Promise<void>;
    private _copy?: Promise<void>;
    private _deletion: "none" | "deleting" | "deleted" = "none";
    // The exports that wait or copy, whichever instance or pkc started them, with the function that cancels each
    readonly running = new Map<string, (reason: ExportEndReason) => Promise<void>>();
    // Exports of one community run one after the other
    queue: Promise<void> = Promise.resolve();

    constructor({ dataPath, key, publicKey, address, log }: CommunityOfExports & { key: string }) {
        this.dataPath = dataPath;
        this._publicKey = publicKey;
        this.key = key;
        this._address = address;
        this._log = log;
    }

    get dbPath(): string {
        return path.join(this.dataPath, "communities", this._address);
    }

    // Where the backup of this export goes unless the caller chose a path. The same directory can be spelled in several
    // ways
    isDefaultBackupPath({ filePath, exportId }: { filePath: string; exportId: string }): boolean {
        return (
            path.basename(filePath) === `${exportId}.sqlite` &&
            normalizeRegistryDataPath(path.dirname(path.resolve(filePath))) ===
                normalizeRegistryDataPath(path.join(this.dataPath, "exports"))
        );
    }

    get isBeingDeleted(): boolean {
        return this._deletion !== "none";
    }

    snapshot(): CommunityExportRecord[] {
        return this._records.map(cloneExportRecord);
    }

    find(exportId: string): CommunityExportRecord | undefined {
        return this._records.find((record) => record.exportId === exportId);
    }

    // Returns the function that stops listening
    listen(listener: ExportsListener): () => void {
        this._listeners.add(listener);
        return () => void this._listeners.delete(listener);
    }

    private _emit() {
        for (const listener of [...this._listeners])
            try {
                listener(this.snapshot());
            } catch (e) {
                this._log.error("exports: A listener of the community's exports threw", e);
            }
    }

    add(record: CommunityExportRecord) {
        this._records.push(record);
        this._emit();
    }

    update(exportId: string, patch: Partial<CommunityExportRecord>) {
        const index = this._records.findIndex((record) => record.exportId === exportId);
        if (index === -1) return;
        this._records[index] = { ...this._records[index], ...patch };
        if (isFinishedExport(this._records[index])) {
            this._toStore.add(exportId);
            this._store();
        }
        this._emit();
    }

    // Removes a finished export's record and its backup file. The RPC server does this once the backup was downloaded
    async remove(exportId: string): Promise<void> {
        const record = this.find(exportId);
        if (!record || !isFinishedExport(record)) return;
        if (record.url)
            try {
                const parsed = new URL(record.url);
                if (parsed.protocol === "file:") await fsPromises.unlink(fileURLToPath(parsed)).catch(() => {});
            } catch {
                // Malformed URL: the record is dropped all the same
            }
        this._records = this._records.filter((record) => record.exportId !== exportId);
        this._toStore.delete(exportId);
        this._toRemove.add(exportId);
        this._store();
        this._emit();
    }

    // Takes over what the DB holds when the community is loaded from it, which another process may have changed. A
    // record whose backup file is gone is dropped, and so is one stored while its export was running (older versions
    // did that): the process it ran in is gone
    load({ stored, address }: { stored: CommunityExportRecord[]; address: string }) {
        if (!this._move) this._address = address;
        const usable = new Map<string, CommunityExportRecord>();
        for (const record of stored) {
            if (this._toRemove.has(record.exportId)) continue;
            if (isFinishedExport(record) && !isBackupFileMissing(record)) usable.set(record.exportId, record);
            else this._toRemove.add(record.exportId);
        }
        const kept = this._records.filter(
            (record) => !isFinishedExport(record) || this._toStore.has(record.exportId) || usable.has(record.exportId)
        );
        const keptIds = new Set(kept.map((record) => record.exportId));
        const added = [...usable.values()].filter((record) => !keptIds.has(record.exportId));
        const changed = added.length > 0 || kept.length !== this._records.length;
        this._records = [...added, ...kept];
        this._store();
        if (changed) this._emit();
    }

    loadFromDb() {
        if (!existsSync(this.dbPath)) return;
        try {
            const db = new Database(this.dbPath, { fileMustExist: true, readonly: true });
            try {
                const stored = new KeyvBetterSqlite3(db, { createTable: false }).get<CommunityExportRecord[]>(EXPORTS_KEY) ?? [];
                this.load({ stored, address: this._address });
            } finally {
                db.close();
            }
        } catch (e) {
            this._log.error("exports: Failed to load the exports of community", this._address, e);
        }
    }

    // Merges what changed into the stored list, record by record, so a record another process stored stays
    private _store() {
        if (this._toStore.size === 0 && this._toRemove.size === 0) return;
        // The DB is being copied to its new filename, and a write to the old file could miss the copy
        if (this._deletion === "deleted") return;
        statesWithUnstoredRecords.add(this);
        if (this._move) return;
        try {
            const db = new Database(this.dbPath, { fileMustExist: true });
            try {
                const keyv = new KeyvBetterSqlite3(db, { createTable: false });
                db.transaction(() => {
                    this._throwIfDbIsOfAnotherCommunity(keyv);
                    const stored = keyv.get<CommunityExportRecord[]>(EXPORTS_KEY) ?? [];
                    const untouched = stored.filter(({ exportId }) => !this._toRemove.has(exportId) && !this._toStore.has(exportId));
                    keyv.set(EXPORTS_KEY, [...untouched, ...this._records.filter(({ exportId }) => this._toStore.has(exportId))]);
                }).immediate();
            } finally {
                db.close();
            }
            this._toStore.clear();
            this._toRemove.clear();
            statesWithUnstoredRecords.delete(this);
        } catch (e) {
            this._log.error("exports: Failed to store the exports of community", this._address, "they are stored with the next change", e);
        }
    }

    async cancelRunning(reason: ExportEndReason): Promise<void> {
        await Promise.all([...this.running.values()].map((cancel) => cancel(reason)));
    }

    // Another process can rename the community, and a community it makes later can take the old address
    private _throwIfDbIsOfAnotherCommunity(keyv: KeyvBetterSqlite3) {
        const stored = keyv.get<{ anchor?: { publicKey?: string }; signer?: { address?: string } }>(
            STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY]
        );
        const storedPublicKey = stored?.anchor?.publicKey ?? stored?.signer?.address;
        if (storedPublicKey !== undefined && storedPublicKey !== this._publicKey)
            throw new Error(`The database at ${this.dbPath} is of community ${storedPublicKey}, not of ${this._publicKey}`);
    }

    // A connection to copy the DB from. Waits for a rename to finish moving the file, and nothing is awaited between
    // that and opening it
    async openForCopy(): Promise<{ db: Database.Database; release: () => void }> {
        while (this._move) await this._move;
        const db = new Database(this.dbPath, { fileMustExist: true, readonly: true });
        let resolveCopy!: () => void;
        const copy = new Promise<void>((resolve) => (resolveCopy = resolve));
        this._copy = copy;
        return {
            db,
            release: () => {
                if (db.open) db.close();
                if (this._copy === copy) this._copy = undefined;
                resolveCopy();
            }
        };
    }

    // A rename copies the DB to its new filename and removes the old file. Until `end` is called nothing is stored and
    // no export starts to copy. Windows can't remove a file that is open, so a copy in progress is waited for there
    async beginMove(): Promise<{ end: (address: string) => void }> {
        while (this._move) await this._move;
        let resolveMove!: () => void;
        this._move = new Promise<void>((resolve) => (resolveMove = resolve));
        const finishedBefore = new Set(this._records.filter(isFinishedExport).map((record) => record.exportId));
        if (os.type() === "Windows_NT") await this._copy;
        return {
            end: (address) => {
                this._move = undefined;
                const renamed = address !== this._address;
                this._address = address;
                resolveMove();
                const tookNewName = renamed && this._renameRecordsExcept(finishedBefore);
                this._store();
                if (tookNewName) this._emit();
            }
        };
    }

    // The exports that had not finished when the rename began go on under the community's new name. Returns whether
    // there were any
    private _renameRecordsExcept(finishedBefore: Set<string>): boolean {
        let changed = false;
        this._records = this._records.map((record) => {
            if (finishedBefore.has(record.exportId)) return record;
            changed = true;
            const { name: _oldName, ...rest } = record;
            return isStringDomain(this._address) ? { ...rest, name: this._address } : rest;
        });
        return changed;
    }

    // No export can be added from here on, see exportCommunityEmbedded
    beginDeletion(): { end: ({ deleted }: { deleted: boolean }) => void } {
        this._deletion = "deleting";
        return {
            end: ({ deleted }) => {
                this._deletion = deleted ? "deleted" : "none";
                if (!deleted) return;
                statesWithUnstoredRecords.delete(this); // there is no DB to store them in any more
                // A community made later with the same key has exports of its own. The backups of this one can still be
                // downloaded, so it stays findable by its exports
                if (liveStates.get(this.key)?.deref() === this) liveStates.delete(this.key);
                track(this, `${this.key} deleted ${uuidV4()}`);
            }
        };
    }
}

// Weak, so a state lives as long as something uses it: an instance of the community, a running export or an RPC
// subscription. Nothing is lost with one that is collected, since the next use loads the stored records again
const liveStates = new Map<string, WeakRef<CommunityExportsState>>();
// Except one whose last write failed: it is held until a later one succeeds, or its records would be gone with it
const statesWithUnstoredRecords = new Set<CommunityExportsState>();
const collectedStates = new FinalizationRegistry<string>((key) => {
    if (liveStates.has(key) && !liveStates.get(key)!.deref()) liveStates.delete(key);
});

function track(state: CommunityExportsState, key: string) {
    liveStates.set(key, new WeakRef(state));
    collectedStates.register(state, key);
}

type CommunityOfExports = { dataPath: string; publicKey: string; address: string; log: Logger };

// The public key is the community's identity, so a rename keeps its exports
const stateKey = ({ dataPath, publicKey }: Pick<CommunityOfExports, "dataPath" | "publicKey">) =>
    JSON.stringify([normalizeRegistryDataPath(dataPath), publicKey]);

// `stored` is what the DB holds, from a caller that has it open; without it a new state reads the DB itself
export function getCommunityExportsState(community: CommunityOfExports & { stored?: CommunityExportRecord[] }): CommunityExportsState {
    const { dataPath, address, log, stored } = community;
    const key = stateKey(community);
    let state = liveStates.get(key)?.deref();
    const isNew = !state;
    if (!state) {
        state = new CommunityExportsState({ dataPath, key, publicKey: community.publicKey, address, log });
        track(state, key);
    }
    if (stored) state.load({ stored, address });
    else if (isNew) state.loadFromDb();
    return state;
}

export function findStateOfExport({ dataPath, exportId }: { dataPath: string; exportId: string }): CommunityExportsState | undefined {
    const normalizedDataPath = normalizeRegistryDataPath(dataPath);
    for (const reference of liveStates.values()) {
        const state = reference.deref();
        if (state && normalizeRegistryDataPath(state.dataPath) === normalizedDataPath && state.find(exportId)) return state;
    }
    return undefined;
}
