import { existsSync, promises as fsPromises, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { default as nodeNativeFunctions } from "./native-functions.js";
import type { KuboRpcClient, NativeFunctions } from "../../types.js";
import path from "path";
import assert from "assert";
import { Readable } from "node:stream";
import { preview, validateUrl, type PreviewOptions } from "linkpeek";
import { createPinnedFetch } from "linkpeek/node";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { PKCError } from "../../pkc-error.js";
import { importKeyIntoKuboNodeOnce, throwIfKeyImportArgsAreInvalid, type ImportSignerIntoKuboNodeOptions } from "../../kubo-key-import.js";
import probe from "probe-image-size";
import { PKC } from "../../pkc/pkc.js";
import { STORAGE_KEYS } from "../../constants.js";
import { RemoteCommunity } from "../../community/remote-community.js";
import os from "os";
// kubo-rpc-client (~371 modules) is dynamic-imported inside createKuboRpcClient (below) so it stays
// off the eager import path; only a PKC that actually constructs a kubo client pays for it.
import type { Logger } from "@pkcprotocol/pkc-logger";
import retry from "retry";
import { difference, keys, pick, unique } from "remeda";
import type { CommunityIpfsType } from "../../community/types.js";
import type {
    CommentIpfsType,
    CommentPubsubMessagePublication,
    CommentPubsubMessagPublicationSignature,
    CommentsTableRow,
    CommentUpdateType,
    DbRepliesFormat,
    DbPostsFormat
} from "../../publications/comment/types.js";
import { DbHandler } from "./community/db-handler.js";
import { getCommunitiesRegistry, markCommunityDbAsBeingWritten } from "./community/communities-registry.js";
import type { CommunitiesEntryLookup } from "../../community/communities-entry-util.js";
import Database from "better-sqlite3";
import { registerKuboRpcOrigin } from "./polyfill.js";
import { CommentIpfsSchema, CommentUpdateSchema } from "../../publications/comment/schema.js";
import type { PageIpfs } from "../../pages/types.js";
import { MAX_FILE_SIZE_BYTES_FOR_COMMENT_UPDATE } from "../../constants.js";

export const getDefaultDataPath = () => path.join(process.cwd(), ".pkc");

export const getDefaultCommunityDbConfig = async (communityAddress: string, pkc: PKC): Promise<DbHandler["_dbConfig"]> => {
    let filename: string;
    if (pkc.noData) filename = ":memory:";
    else {
        assert(typeof pkc.dataPath === "string", "pkc.dataPath need to be defined to get default community db config");
        filename = path.join(pkc.dataPath, "communities", communityAddress);
        await fsPromises.mkdir(path.dirname(filename), { recursive: true });
    }

    return {
        filename,
        fileMustExist: true
    };
};

const THUMBNAIL_FETCH_TIMEOUT_MS = 10_000;
const THUMBNAIL_PAGE_MAX_BYTES = 2_000_000;
const THUMBNAIL_IMAGE_MAX_BYTES = 2_000_000;
const THUMBNAIL_URL_MAX_LENGTH = 2000;
const THUMBNAIL_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const THUMBNAIL_MAX_DIMENSION = 100_000;
// Whole pixels in a sane range, so absurd sizes from og tags or an image probe never reach a published comment
const isSaneDimension = (value: number | undefined): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= THUMBNAIL_MAX_DIMENSION;

let pinnedThumbnailFetch: typeof globalThis.fetch | undefined;

// Links and images come from anonymous authors, so private and internal addresses are refused for them and for
// every redirect. Without a proxy, each hop's DNS answer is checked and the connection goes to the checked address.
// With fetchThumbnailUrlsProxyUrl set, the proxy resolves hostnames: IP literals are still refused, but a public
// name that resolves to a private address is not.
function createThumbnailFetch(proxyHttpUrl?: string): { fetch: typeof globalThis.fetch; close: () => Promise<void> } {
    if (!proxyHttpUrl) {
        pinnedThumbnailFetch ??= createPinnedFetch();
        return { fetch: pinnedThumbnailFetch, close: async () => {} };
    }
    const dispatcher = new ProxyAgent(proxyHttpUrl);
    const fetchThroughProxy = ((input: string | URL, init?: Parameters<typeof undiciFetch>[1]) =>
        undiciFetch(input, { ...init, dispatcher })) as unknown as typeof globalThis.fetch;
    return { fetch: fetchThroughProxy, close: () => dispatcher.destroy() };
}

async function _getThumbnailUrlOfLink(url: string, fetchImpl: typeof globalThis.fetch, timeoutMs: number) {
    const imageExtensions = [".jpg", ".jpeg", ".png", ".gif", ".webp"];
    const lowerCaseLink = url.toLowerCase();
    if (imageExtensions.some((ext) => lowerCaseLink.endsWith(ext))) {
        return { thumbnailUrl: url };
    }

    const options: PreviewOptions = {
        maxBytes: THUMBNAIL_PAGE_MAX_BYTES,
        timeout: timeoutMs,
        maxRedirects: THUMBNAIL_MAX_REDIRECTS,
        includeBodyContent: true,
        fetch: fetchImpl
    };
    const result = await preview(url, options);

    if (result.statusCode >= 400) throw new Error(`The link answered with HTTP status ${result.statusCode}`);
    if (!result.image) return undefined;

    // The width and height of a body <img> are the size the page shows it at, not the size of the image, so leave
    // them out and let the caller probe the image
    if (result.imageSource === "body") return { thumbnailUrl: result.image };

    return {
        thumbnailUrl: result.image,
        thumbnailUrlWidth: result.imageWidth ?? undefined,
        thumbnailUrlHeight: result.imageHeight ?? undefined
    };
}

// Should be moved to community.ts
// timeoutMs is only passed by tests, so that a stalled host fails in less than THUMBNAIL_FETCH_TIMEOUT_MS
export async function getThumbnailPropsOfLink(
    url: string,
    community: RemoteCommunity,
    proxyHttpUrl?: string,
    { timeoutMs = THUMBNAIL_FETCH_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<{ thumbnailUrl: string; thumbnailUrlWidth?: number; thumbnailUrlHeight?: number } | undefined> {
    let thumbnailFetch: ReturnType<typeof createThumbnailFetch> | undefined;
    try {
        return await _getThumbnailPropsOfLink(url, community, proxyHttpUrl, timeoutMs, () => {
            thumbnailFetch = createThumbnailFetch(proxyHttpUrl);
            return thumbnailFetch.fetch;
        });
    } finally {
        await thumbnailFetch?.close();
    }
}

async function _getThumbnailPropsOfLink(
    url: string,
    community: RemoteCommunity,
    proxyHttpUrl: string | undefined,
    timeoutMs: number,
    createFetch: () => typeof globalThis.fetch
): Promise<{ thumbnailUrl: string; thumbnailUrlWidth?: number; thumbnailUrlHeight?: number } | undefined> {
    const log = community._log;

    let fetchImpl: typeof globalThis.fetch;
    let thumbnailOg: Awaited<ReturnType<typeof _getThumbnailUrlOfLink>>;

    try {
        // Created here so that a malformed fetchThumbnailUrlsProxyUrl ends in the same error as a failed fetch
        fetchImpl = createFetch();
        thumbnailOg = await _getThumbnailUrlOfLink(url, fetchImpl, timeoutMs);
    } catch (e) {
        const pkcError = new PKCError("ERR_FAILED_TO_FETCH_THUMBNAIL_URL_OF_LINK", {
            error: e,
            url,
            proxyHttpUrl,
            communityAddress: community.address
        });
        //@ts-expect-error
        pkcError.stack = e.stack;
        log.error("getThumbnailUrlOfLink:", pkcError);
        community.emit("error", pkcError);
        return undefined;
    }
    if (!thumbnailOg) return undefined;

    try {
        // Reject overly long URLs before validateUrl and before publishing them as thumbnailUrl
        if (thumbnailOg.thumbnailUrl.length > THUMBNAIL_URL_MAX_LENGTH)
            throw new Error(`The thumbnail URL is longer than ${THUMBNAIL_URL_MAX_LENGTH} characters`);
        // Readers' clients load the published thumbnail, so it gets the same address check as the probe even when
        // the page already gives the size and nothing here fetches it
        validateUrl(thumbnailOg.thumbnailUrl);
        let thumbnailHeight = thumbnailOg.thumbnailUrlHeight;
        let thumbnailWidth = thumbnailOg.thumbnailUrlWidth;
        if (!isSaneDimension(thumbnailWidth) || !isSaneDimension(thumbnailHeight)) {
            const probedDimensions = await fetchDimensionsOfImage(thumbnailOg.thumbnailUrl, fetchImpl, timeoutMs);
            thumbnailWidth = probedDimensions?.width;
            thumbnailHeight = probedDimensions?.height;
        }
        if (!isSaneDimension(thumbnailWidth) || !isSaneDimension(thumbnailHeight)) return { thumbnailUrl: thumbnailOg.thumbnailUrl };
        return { thumbnailUrl: thumbnailOg.thumbnailUrl, thumbnailUrlHeight: thumbnailHeight, thumbnailUrlWidth: thumbnailWidth };
    } catch (e) {
        const pkcError = new PKCError("ERR_FAILED_TO_FETCH_THUMBNAIL_DIMENSION_OF_LINK", {
            url,
            proxyHttpUrl,
            error: e,
            communityAddress: community.address
        });
        //@ts-expect-error
        pkcError.stack = e.stack;
        log.error("getThumbnailUrlOfLink:", pkcError);
        community.emit("error", pkcError);
        return undefined;
    }
}

// Reads the image through the same guarded fetch as the page: every hop is checked, at most
// THUMBNAIL_IMAGE_MAX_BYTES are read, and probe-image-size stops as soon as it has the dimensions.
async function fetchDimensionsOfImage(
    imageUrl: string,
    fetchImpl: typeof globalThis.fetch,
    timeoutMs: number
): Promise<{ width: number; height: number } | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Fetching the image took longer than ${timeoutMs} ms`)), timeoutMs);
    try {
        let url = imageUrl;
        for (let redirects = 0; ; redirects++) {
            validateUrl(url);
            const response = await fetchImpl(url, {
                redirect: "manual",
                signal: controller.signal,
                // The same User-Agent linkpeek sends for the page; some image hosts refuse requests without one
                headers: { "user-agent": "Twitterbot/1.0" }
            });
            if (REDIRECT_STATUSES.has(response.status)) {
                await response.body?.cancel();
                const location = response.headers.get("location");
                if (!location) throw new Error(`The image answered with HTTP status ${response.status} and no location`);
                if (redirects >= THUMBNAIL_MAX_REDIRECTS)
                    throw new Error(`The image redirected more than ${THUMBNAIL_MAX_REDIRECTS} times`);
                url = new URL(location, url).href;
                continue;
            }
            if (!response.ok || !response.body) {
                await response.body?.cancel();
                throw new Error(`The image answered with HTTP status ${response.status}`);
            }
            const reader = response.body.getReader();
            const imageStream = Readable.from(
                (async function* () {
                    let bytesRead = 0;
                    try {
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) return;
                            bytesRead += value.byteLength;
                            if (bytesRead > THUMBNAIL_IMAGE_MAX_BYTES)
                                throw new Error(`The image has no readable dimensions in its first ${THUMBNAIL_IMAGE_MAX_BYTES} bytes`);
                            yield value;
                        }
                    } finally {
                        await reader.cancel().catch(() => {});
                    }
                })()
            );
            const onAbort = () => imageStream.destroy(controller.signal.reason);
            controller.signal.addEventListener("abort", onAbort, { once: true });
            try {
                const result = await probe(imageStream);
                if (typeof result?.width === "number") return { width: result.width, height: result.height };
                return undefined;
            } finally {
                controller.signal.removeEventListener("abort", onAbort);
                // probe resolves as soon as it has the header, possibly while a read is still pending. destroy()
                // alone would queue the generator's return() behind that read, so a host that stalls after the
                // header would keep its connection open. Cancelling the reader first settles the read and closes it.
                await reader.cancel().catch(() => {});
                imageStream.destroy();
            }
        }
    } finally {
        clearTimeout(timer);
    }
}

export const nativeFunctions: NativeFunctions = nodeNativeFunctions;
export const setNativeFunctions = (newNativeFunctions: Partial<NativeFunctions>) => {
    if (!newNativeFunctions) throw Error(`User passed an undefined object to setNativeFunctions`);
    //@ts-expect-error
    for (const i in newNativeFunctions) nativeFunctions[i] = newNativeFunctions[i];
};

// The codes Windows returns while a file is still held, e.g. for a moment after its DB connection closed
const WINDOWS_FILE_BUSY_ERROR_CODES = ["EBUSY", "EPERM"];

// Removes a file, at once when nothing holds it, and retried with a growing delay only while Windows reports it busy.
// Rejects with the last error when the file is still busy at the deadline or the removal failed for another reason.
// `keepIf` is asked before every attempt and ends the removal when it returns true: a file can stay busy for seconds,
// and what made it removable when the first attempt started may no longer hold by the time a later one runs.
export async function removeFileRetryingWhileBusy(
    filePath: string,
    { timeoutMs = 10000, log, keepIf }: { timeoutMs?: number; log: Logger; keepIf?: () => boolean }
) {
    const deadline = Date.now() + timeoutMs;
    for (let retryDelayMs = 50; ; retryDelayMs = Math.min(retryDelayMs * 2, 1000)) {
        if (keepIf?.()) {
            log(`removeFileRetryingWhileBusy: ${filePath} is not to be removed any more, leaving it in place`);
            return;
        }
        try {
            await fsPromises.rm(filePath, { force: true });
            return;
        } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (!code || !WINDOWS_FILE_BUSY_ERROR_CODES.includes(code) || Date.now() + retryDelayMs >= deadline) throw e;
            log(`removeFileRetryingWhileBusy: ${filePath} is still busy (${code}), retrying its removal in ${retryDelayMs}ms`);
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
    }
}

// Removes a community's old DB file after a delete or a rename. It is tried at once and retried with a growing delay
// only while Windows reports the file busy, so nothing waits when the file is free (it used to sleep 10s every time)
export const deleteOldCommunityInWindows = async (
    subPath: string,
    pkc: Pick<PKC, "_storage" | "_log">,
    { timeoutMs = 10000 }: { timeoutMs?: number } = {}
) => {
    const log = pkc._log;
    const communityAddress = path.basename(subPath);
    try {
        await removeFileRetryingWhileBusy(subPath, { timeoutMs, log });
        log(`deleteStaleCommunityInWindows: Succeeded in deleting old community (${communityAddress})`);
    } catch (e) {
        await recordCommunityThatFailedToBeDeleted({ communityAddress, pkc, error: e, log });
    }
};

async function recordCommunityThatFailedToBeDeleted({
    communityAddress,
    pkc,
    error,
    log
}: {
    communityAddress: string;
    pkc: Pick<PKC, "_storage">;
    error: unknown;
    log: Logger;
}) {
    log.error(
        `deleteStaleCommunityInWindows: Failed to delete old community (${communityAddress}). Restarting the node process or daemon should make this error disappear`,
        error
    );
    // Put communityAddress in storage, so tryToDeleteCommunitiesThatFailedToBeDeletedBefore removes it on a later run
    const storageKey = STORAGE_KEYS[STORAGE_KEYS.PERSISTENT_DELETED_COMMUNITIES];
    const communitiesThatWeFailedToDelete: string[] = (await pkc._storage.getItem(storageKey)) || [];
    if (!communitiesThatWeFailedToDelete.includes(communityAddress)) communitiesThatWeFailedToDelete.push(communityAddress);
    await pkc._storage.setItem(storageKey, communitiesThatWeFailedToDelete);
    log(`deleteStaleCommunityInWindows: Updated persistent deleted communities in storage`, communitiesThatWeFailedToDelete);
}

// Called when a live community DB is written to communities/<communityAddress> (a rename onto it, a new community): the
// file there is no longer the one whose deletion failed, and tryToDeleteCommunitiesThatFailedToBeDeletedBefore would
// delete the live DB on the next start
export async function forgetCommunityThatFailedToBeDeleted({
    communityAddress,
    pkc,
    log
}: {
    communityAddress: string;
    pkc: Pick<PKC, "_storage">;
    log: Logger;
}) {
    const storageKey = STORAGE_KEYS[STORAGE_KEYS.PERSISTENT_DELETED_COMMUNITIES];
    const communitiesThatWeFailedToDelete = <string[] | undefined>await pkc._storage.getItem(storageKey);
    if (!Array.isArray(communitiesThatWeFailedToDelete) || !communitiesThatWeFailedToDelete.includes(communityAddress)) return;
    const remaining = communitiesThatWeFailedToDelete.filter((address) => address !== communityAddress);
    if (remaining.length === 0) await pkc._storage.removeItem(storageKey);
    else await pkc._storage.setItem(storageKey, remaining);
    log(
        `forgetCommunityThatFailedToBeDeleted: A live DB is being written to communities/${communityAddress}, removed it from the persistent deleted communities`,
        remaining
    );
}

export async function tryToDeleteCommunitiesThatFailedToBeDeletedBefore(pkc: PKC, log: Logger) {
    const deletedPersistentCommunities = <string[] | undefined>(
        await pkc._storage.getItem(STORAGE_KEYS[STORAGE_KEYS.PERSISTENT_DELETED_COMMUNITIES])
    );

    if (Array.isArray(deletedPersistentCommunities)) {
        if (deletedPersistentCommunities.length === 0) {
            await pkc._storage.removeItem(STORAGE_KEYS[STORAGE_KEYS.PERSISTENT_DELETED_COMMUNITIES]);
            log("deleteStaleCommunityInWindows: Removed persistent deleted communities from storage because there are none left");
            return undefined;
        }
        // Attempt to delete them
        const communitiesThatWereDeletedSuccessfully: string[] = [];
        for (const communityAddress of deletedPersistentCommunities) {
            const communityPath = path.join(<string>pkc.dataPath, "communities", communityAddress);
            try {
                await fsPromises.rm(communityPath, { force: true });
                log(`deleteStaleCommunityInWindows: Succeeded in deleting old db path (${communityAddress})`);
                communitiesThatWereDeletedSuccessfully.push(communityAddress);
            } catch (e) {
                log.error(
                    `deleteStaleCommunityInWindows: Failed to delete stale db (${communityAddress}). This error should go away after restarting the daemon or process`,
                    e
                );
            }
        }
        // unique() first: remeda v2's difference is multiset; guard against a duplicated address
        // leaving a community wrongly marked deleted-pending. This list is conceptually a set.
        const newPersistentDeletedCommunities = difference(unique(deletedPersistentCommunities), communitiesThatWereDeletedSuccessfully);
        if (newPersistentDeletedCommunities.length === 0) {
            await pkc._storage.removeItem(STORAGE_KEYS[STORAGE_KEYS.PERSISTENT_DELETED_COMMUNITIES]);
            log("deleteStaleCommunityInWindows: Removed persistent deleted communities from storage because there are none left");
            return undefined;
        } else {
            await pkc._storage.setItem(STORAGE_KEYS[STORAGE_KEYS.PERSISTENT_DELETED_COMMUNITIES], newPersistentDeletedCommunities);
            log(`deleteStaleCommunityInWindows: Updated persistent deleted communities in storage`, newPersistentDeletedCommunities);
            return newPersistentDeletedCommunities;
        }
    }
}

// The filename (the address the DB is stored under) of the local community matching a lookup by address, name or
// identity key, or undefined if there is none. Read from the communities registry, not from the directory (issue #585)
export function findLocalCommunityAddress(pkc: PKC, lookup: CommunitiesEntryLookup): string | undefined {
    return getCommunitiesRegistry(pkc).findAddress(lookup);
}

// Whether a community DB is stored under exactly this address
export function isLocalCommunityAddress(pkc: PKC, communityAddress: string): boolean {
    return getCommunitiesRegistry(pkc).hasCommunityDb(communityAddress);
}

// Lists a community whose DB file the caller has just written, now and not when its filesystem event arrives
export function registerLocalCommunity(pkc: PKC, communityAddress: string) {
    getCommunitiesRegistry(pkc).registerCommunity(communityAddress);
}

// Unlists a community whose DB file the caller has just deleted or moved away
export function unregisterLocalCommunity(pkc: PKC, communityAddress: string) {
    getCommunitiesRegistry(pkc).unregisterCommunity(communityAddress);
}

// Marks a community DB as being created or moved into place by this process: the filesystem events of its writes are
// not acted on until the returned function is called. Whoever writes the file registers it once it is complete
export function markLocalCommunityDbAsBeingWritten(pkc: PKC, communityAddress: string): () => void {
    return markCommunityDbAsBeingWritten({ dataPath: pkc.dataPath!, communityAddress });
}

// Retries when Kubo gave no answer (a network error). An answer that refuses the key is final.
export async function importSignerIntoKuboNode({
    log,
    ...importOptions
}: ImportSignerIntoKuboNodeOptions & { log: Logger }): Promise<{ id: string; name: string } | undefined> {
    throwIfKeyImportArgsAreInvalid(importOptions);
    const numOfRetries = 3;
    return new Promise((resolve, reject) => {
        const operation = retry.operation({ retries: numOfRetries, factor: 2, minTimeout: 2000 });
        operation.attempt(async (currentAttempt) => {
            try {
                const importedKey = await importKeyIntoKuboNodeOnce(importOptions);
                if (importedKey)
                    log("importSignerIntoKuboNode: Imported IPNS' signer", importedKey, "into kubo node", importOptions.kuboRpcClient.url);
                resolve(importedKey);
            } catch (error) {
                log.error(
                    `importSignerIntoKuboNode: Failed attempt ${currentAttempt}/${numOfRetries + 1} to import key into kubo node:`,
                    error
                );
                if (!(error instanceof PKCError) && operation.retry(error as Error)) return;
                reject(error);
            }
        });
    });
}

export type BackupCommunityDbOptions = {
    // `release` closes the connection. It is called as soon as the copy is made, before the copy is hashed
    openSource: () => Promise<{ db: Database.Database; release: () => void }>;
    destPath: string;
    includePrivateKey: boolean;
    onProgress?: (progress: number) => void;
    signal?: AbortSignal;
};

// Cancellation sentinel thrown from the better-sqlite3 progress handler when the AbortSignal fires.
// Re-thrown by backupCommunityDb so callers can distinguish abort from genuine backup failures.
export class BackupAbortError extends Error {
    override readonly name = "BackupAbortError";
    constructor() {
        super("Backup aborted via AbortSignal");
    }
}

export async function backupCommunityDb(opts: BackupCommunityDbOptions): Promise<{ size: number; sha256: string }> {
    const { openSource, destPath, includePrivateKey, onProgress, signal } = opts;
    if (signal?.aborted) throw new BackupAbortError();

    await fsPromises.mkdir(path.dirname(destPath), { recursive: true });
    const partialPath = destPath + ".partial";

    try {
        await fsPromises.unlink(partialPath);
    } catch {
        // .partial may not exist; ignore
    }

    let source: Awaited<ReturnType<typeof openSource>> | undefined;
    try {
        source = await openSource();
        if (signal?.aborted) throw new BackupAbortError();
        // SQLite starts a copy over when another connection writes to the DB before it is done, which a running
        // community does all the time. Within a read transaction the source stays the snapshot of its first read
        source.db.exec("BEGIN");
        source.db.prepare("SELECT count(*) FROM sqlite_master").get();

        await source.db.backup(partialPath, {
            progress: ({ totalPages, remainingPages }) => {
                if (signal?.aborted) throw new BackupAbortError();
                if (onProgress && totalPages > 0) {
                    // The final progress invocation comes with remainingPages === 0; we still
                    // intentionally report < 1 here so the "complete" emission is owned by the
                    // caller after sha256 + rename are done.
                    const fraction = (totalPages - remainingPages) / totalPages;
                    onProgress(Math.min(0.99, fraction));
                }
                return 100; // pages-per-step rate; mirrors better-sqlite3's internal default
            }
        });

        source.release();

        if (signal?.aborted) throw new BackupAbortError();

        removeExportRecordsFromBackup(partialPath);
        if (!includePrivateKey) {
            await scrubPrivateKeyFromBackup(partialPath);
            if (signal?.aborted) throw new BackupAbortError();
        }

        const { size, sha256 } = await statAndHashFile(partialPath, signal);
        if (signal?.aborted) throw new BackupAbortError();

        // The backup is made from here on, whatever is cancelled meanwhile. It may have replaced an older one, so
        // removing it would leave the caller with neither
        await fsPromises.rename(partialPath, destPath);

        return { size, sha256 };
    } catch (err) {
        try {
            source?.release();
        } catch {
            // already closed
        }
        try {
            await fsPromises.unlink(partialPath);
        } catch {
            // already gone
        }
        throw err;
    }
}

type KeyvSignerPayload = {
    value: { signer?: { privateKey?: unknown; ipfsKey?: unknown; [k: string]: unknown }; [k: string]: unknown };
    expires?: number | null;
};

function isKeyvSignerPayload(v: unknown): v is KeyvSignerPayload {
    if (typeof v !== "object" || v === null) return false;
    const value = (v as { value?: unknown }).value;
    if (typeof value !== "object" || value === null) return false;
    const signer = (value as { signer?: unknown }).signer;
    return signer === undefined || (typeof signer === "object" && signer !== null);
}

// Scope: only the community signer's privateKey/ipfsKey (in the internalCommunity KeyV record).
// The pseudonymityAliases table stores per-comment aliasPrivateKey values and is intentionally
// NOT scrubbed — those keys belong to the alias identities themselves and are part of the
// publication record, not the community's own signing material.
// Whether a backup file holds the community's private key. The file itself is asked and not its export record: a path
// can be written again by a later export, and a file outlives its record. One that can't be read is taken to hold it
export function backupHoldsPrivateKey(filePath: string): boolean {
    try {
        const db = new Database(filePath, { fileMustExist: true, readonly: true });
        try {
            const row = db.prepare("SELECT value FROM keyv WHERE key = ?").get("keyv:" + STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY]) as
                | { value: string }
                | undefined;
            if (!row) return false;
            const parsed: unknown = JSON.parse(row.value);
            if (!isKeyvSignerPayload(parsed)) return true;
            const { signer } = parsed.value;
            return signer?.privateKey !== undefined || signer?.ipfsKey !== undefined;
        } finally {
            db.close();
        }
    } catch {
        return true;
    }
}

// The list of earlier exports names files of this node, and an export's id is all it takes to download it
function removeExportRecordsFromBackup(dbPath: string): void {
    const db = new Database(dbPath, { fileMustExist: true });
    try {
        db.prepare("DELETE FROM keyv WHERE key = ?").run("keyv:" + STORAGE_KEYS[STORAGE_KEYS.EXPORTS]);
    } finally {
        db.close();
    }
}

async function scrubPrivateKeyFromBackup(dbPath: string): Promise<void> {
    const db = new Database(dbPath, { fileMustExist: true });
    try {
        const internalKey = "keyv:" + STORAGE_KEYS[STORAGE_KEYS.INTERNAL_COMMUNITY];
        const row = db.prepare("SELECT value FROM keyv WHERE key = ?").get(internalKey) as { value: string } | undefined;
        if (!row) return;
        const parsed: unknown = JSON.parse(row.value);
        if (!isKeyvSignerPayload(parsed) || !parsed.value.signer) return;
        parsed.value.signer = { ...parsed.value.signer, privateKey: undefined, ipfsKey: undefined };
        db.prepare("UPDATE keyv SET value = ? WHERE key = ?").run(JSON.stringify(parsed), internalKey);
    } finally {
        db.close();
    }
}

async function statAndHashFile(filePath: string, signal?: AbortSignal): Promise<{ size: number; sha256: string }> {
    const stat = await fsPromises.stat(filePath);
    const hash = createHash("sha256");
    await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(filePath, { signal });
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", resolve);
        stream.on("error", reject);
    });
    return { size: stat.size, sha256: hash.digest("hex") };
}

export async function moveCommunityDbToDeletedDirectory(communityAddress: string, pkc: PKC) {
    if (typeof pkc.dataPath !== "string") throw Error("pkc.dataPath is not defined");

    const oldPath = path.join(pkc.dataPath, "communities", communityAddress);
    const newPath = path.join(pkc.dataPath, "communities", "deleted", communityAddress);

    // Create the deleted directory if it doesn't exist
    await fsPromises.mkdir(path.join(pkc.dataPath, "communities", "deleted"), { recursive: true });

    // Check if the source file exists
    if (!existsSync(oldPath)) {
        throw Error(`Source database ${oldPath} does not exist`);
    }

    // Use better-sqlite3 backup instead of file copy
    try {
        const sourceDb = new Database(oldPath, { fileMustExist: true });

        // Perform backup
        await sourceDb.backup(newPath);

        // Close the connection
        sourceDb.close();

        // Delete the original file
        if (os.type() === "Windows_NT") {
            await deleteOldCommunityInWindows(oldPath, pkc);
        } else await fsPromises.rm(oldPath, { force: true });
    } catch (error: any) {
        error.details = { ...error.details, oldPath, newPath };
        throw error;
    }
}

export async function createKuboRpcClient(
    kuboRpcClientOptions: KuboRpcClient["_clientOptions"],
    log: Logger
): Promise<KuboRpcClient["_client"]> {
    log.trace("createKuboRpcClient: Creating a new kubo client on node with options", kuboRpcClientOptions);
    const { create: CreateKuboRpcClient } = await import("@pkcprotocol/kubo-rpc-client");

    const onehourMs = 1000 * 60 * 60;

    // The client sends its requests through a dispatcher of its own: no body timeout, each pubsub subscription on a
    // connection of its own over HTTP/1.1, and over HTTP/2 when the node talks it (it asks once, h2c for http:), where
    // subscriptions share connections up to the node's stream limit (issues #607, #670). `timeout` bounds a request
    // until its response has been read, and a streamed one (a subscription, cat) only until its headers arrive
    const kuboRpcClient = CreateKuboRpcClient({
        ...kuboRpcClientOptions,
        timeout: onehourMs
    });

    // A connection failure of its requests is marked as this Kubo node's, see polyfill.ts (issue #584)
    const endpoint = kuboRpcClient.getEndpointConfig();
    registerKuboRpcOrigin(`${endpoint.protocol}//${endpoint.host}${endpoint.port ? `:${endpoint.port}` : ""}`);

    return kuboRpcClient;
}

// Builds pkc.communities from the communities registry and keeps it current: `communitieschange` is emitted with the
// list now, and whenever it changes (see communities-registry.ts). Aborting the returned controller closes the
// registry, which releases the lock of this PKC instance: nothing of it may be running any more by then
export async function monitorCommunitiesDirectory(pkc: PKC) {
    const watchAbortController = new AbortController();
    const registry = getCommunitiesRegistry(pkc);
    watchAbortController.signal.addEventListener("abort", () => registry.close(), { once: true });
    try {
        registry.startMonitoring({ onChange: (communities) => pkc.emit("communitieschange", { communities }) });
    } catch (error) {
        // nobody gets the controller of a PKC that failed to be created: its connection and its lock end here
        registry.close();
        throw error;
    }
    return watchAbortController;
}

export function calculateExpectedSignatureSize(
    newIpns: Omit<CommunityIpfsType, "signature" | "posts"> | Omit<CommentUpdateType, "signature" | "posts">
) {
    // Get all non-undefined properties as they'll be in signedPropertyNames
    const signedProps = Object.entries(newIpns)
        .filter(([_, value]) => value !== undefined)
        .map(([key]) => key);

    const mockSignature = {
        signature: "A".repeat(88), // ed25519 sig is 64 bytes -> 88 bytes in base64
        publicKey: "A".repeat(44), // ed25519 pubkey is 32 bytes -> 44 bytes in base64
        type: "ed25519",
        signedPropertyNames: signedProps
    };

    return Buffer.byteLength(JSON.stringify(mockSignature), "utf8");
}

export function deriveCommentIpfsFromCommentTableRow(commentTableRow: CommentsTableRow): CommentIpfsType {
    const commentIpfs = pick(commentTableRow, keys(CommentIpfsSchema.shape)) as CommentIpfsType;
    const commentPubsub = pick(
        commentTableRow,
        (commentTableRow.signature as CommentPubsubMessagPublicationSignature).signedPropertyNames
    ) as CommentPubsubMessagePublication;
    const finalCommentIpfsJson = <CommentIpfsType>{
        ...commentPubsub,
        ...commentIpfs,
        ...commentTableRow.extraProps
    };
    if (commentTableRow.depth === 0) delete finalCommentIpfsJson.postCid;

    return finalCommentIpfsJson;
}

type InlineRepliesBudgetOptions = {
    comment: CommentsTableRow;
    commentUpdateWithoutReplies: Omit<CommentUpdateType, "signature">;
    maxCommentUpdateBytes?: number;
    maxPageBytes?: number;
    minInlineRepliesBytes?: number;
    hardInlineRepliesLimitBytes?: number;
    depthBufferBaseBytes?: number;
    depthBufferPerDepthBytes?: number;
    commentUpdateHeadroomBytes?: number;
    pageSafetyMarginBytes?: number;
    inlineMetadataBytes?: number;
};

export function calculateInlineRepliesBudget({
    comment,
    commentUpdateWithoutReplies,
    maxCommentUpdateBytes = MAX_FILE_SIZE_BYTES_FOR_COMMENT_UPDATE,
    maxPageBytes = 512 * 1024,
    minInlineRepliesBytes = 96 * 1024,
    hardInlineRepliesLimitBytes = 256 * 1024,
    depthBufferBaseBytes = 8 * 1024,
    depthBufferPerDepthBytes = 8 * 1024,
    commentUpdateHeadroomBytes = 4 * 1024,
    pageSafetyMarginBytes = 1024,
    inlineMetadataBytes = 2 * 1024
}: InlineRepliesBudgetOptions): number {
    const commentUpdateSize = Buffer.byteLength(JSON.stringify(commentUpdateWithoutReplies), "utf8");
    const repliesAvailableSize =
        maxCommentUpdateBytes -
        commentUpdateSize -
        calculateExpectedSignatureSize(commentUpdateWithoutReplies) -
        commentUpdateHeadroomBytes;

    const depthBufferBytes = depthBufferBaseBytes + comment.depth * depthBufferPerDepthBytes;
    const desiredPreloadedPageBudget = repliesAvailableSize - depthBufferBytes;
    const clampedPreloadedPageBudget = Math.min(Math.max(desiredPreloadedPageBudget, minInlineRepliesBytes), hardInlineRepliesLimitBytes);
    const inlineBudgetFromComment = Math.max(0, Math.min(clampedPreloadedPageBudget, repliesAvailableSize));

    const commentEntryWithoutReplies = {
        comment: deriveCommentIpfsFromCommentTableRow(comment),
        commentUpdate: commentUpdateWithoutReplies
    };
    const entryWithoutRepliesSize = Buffer.byteLength(JSON.stringify({ comments: [commentEntryWithoutReplies] }), "utf8");
    const inlineBudgetFromPage = Math.max(0, maxPageBytes - pageSafetyMarginBytes - inlineMetadataBytes - entryWithoutRepliesSize);

    return Math.max(0, Math.min(inlineBudgetFromComment, inlineBudgetFromPage));
}

export function deriveDbReplies(opts: {
    replies: CommentUpdateType["replies"];
    allPageCids?: Record<string, string[]>;
    flatSortNames?: readonly string[];
}): DbRepliesFormat | undefined {
    const { replies, allPageCids, flatSortNames } = opts;
    if (!replies) return undefined;
    const result: DbRepliesFormat = {};

    // Preloaded sort(s): store commentCids + allPageCids
    if (replies.pages) {
        for (const [sortName, page] of Object.entries(replies.pages)) {
            result[sortName] = {
                commentCids: page.comments.map((c) => c.commentUpdate.cid),
                ...(allPageCids?.[sortName]?.length ? { allPageCids: allPageCids[sortName] } : {}),
                ...(flatSortNames?.includes(sortName) ? { flat: true as const } : {})
            };
        }
    }

    // Non-preloaded sorts: store only allPageCids
    if (allPageCids) {
        for (const [sortName, cids] of Object.entries(allPageCids)) {
            if (!result[sortName] && cids.length > 0) {
                result[sortName] = { allPageCids: cids };
            }
        }
    }

    return Object.keys(result).length > 0 ? result : undefined;
}

export function deriveDbPosts(opts: {
    posts: CommunityIpfsType["posts"];
    allPageCids?: Record<string, string[]>;
}): DbPostsFormat | undefined {
    const { posts, allPageCids } = opts;
    if (!posts) return undefined;
    const result: DbPostsFormat = {};

    // Preloaded sort(s): store commentCids + allPageCids
    if (posts.pages) {
        for (const [sortName, page] of Object.entries(posts.pages)) {
            result[sortName] = {
                commentCids: page.comments.map((c) => c.commentUpdate.cid),
                ...(allPageCids?.[sortName]?.length ? { allPageCids: allPageCids[sortName] } : {})
            };
        }
    }

    // Non-preloaded sorts: store only allPageCids
    if (allPageCids) {
        for (const [sortName, cids] of Object.entries(allPageCids)) {
            if (!result[sortName] && cids.length > 0) {
                result[sortName] = { allPageCids: cids };
            }
        }
    }

    // pageCids without allPageCids (e.g. restoring from old wire format with only pageCids)
    if (posts.pageCids) {
        for (const [sortName, cid] of Object.entries(posts.pageCids)) {
            if (!result[sortName] && cid) {
                result[sortName] = { allPageCids: [cid] };
            }
        }
    }

    return Object.keys(result).length > 0 ? result : undefined;
}

export function resolveDbPostsCidRefs(opts: { dbPosts: DbPostsFormat; dbHandler: DbHandler }): CommunityIpfsType["posts"] {
    // Resolve CID-ref format posts back to wire format for in-memory state on startup.
    // For preloaded sorts (with commentCids): query those posts from DB and resolve their nested replies.
    // For non-preloaded sorts (allPageCids only): reconstruct pageCids.
    const { dbPosts, dbHandler } = opts;
    // extraProps: the signed record's unknown keys (a challenge's commentUpdate extras), spread back by the mapper
    const commentUpdateCols = [...keys(CommentUpdateSchema.shape), "extraProps"];
    const commentIpfsCols = [...keys(CommentIpfsSchema.shape), "extraProps"];

    const pages: Record<string, PageIpfs> = {};
    const pageCids: Record<string, string> = {};

    for (const [sortName, sortEntry] of Object.entries(dbPosts)) {
        if (sortEntry?.commentCids?.length) {
            // Query posts by their CIDs and resolve nested replies
            const entries = dbHandler.queryCommentAndCommentUpdateByCids(sortEntry.commentCids, {
                commentUpdateCols,
                commentIpfsCols
            });

            // Preserve commentCids order
            const byCid = new Map<string, PageIpfs["comments"][0]>(entries.map((e) => [e.commentUpdate.cid, e]));
            const orderedEntries = sortEntry.commentCids.map((cid) => byCid.get(cid)).filter((e): e is PageIpfs["comments"][0] => !!e);

            const resolved = dbHandler.resolveRepliesCidRefsForEntries(orderedEntries);
            pages[sortName] = { comments: resolved };
        }
        if (sortEntry?.allPageCids?.[0]) {
            pageCids[sortName] = sortEntry.allPageCids[0];
        }
    }

    return {
        pages,
        ...(Object.keys(pageCids).length > 0 ? { pageCids } : {})
    };
}

// Promise.all that rejects only once every promise has settled, with the first rejection. For work that pins blocks
// as it goes: Promise.all rejects at the first failure while its siblings still run, and a sibling that pins after
// the caller has already cleaned up after the failure leaves a pin nothing tracks (issue #671).
export async function allSettledThenThrowFirst<T>(promises: Iterable<Promise<T>>): Promise<T[]> {
    const settled = await Promise.allSettled(promises);
    const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) throw rejected.reason;
    return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
}
