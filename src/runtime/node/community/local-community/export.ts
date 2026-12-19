import path from "node:path";
import { pathToFileURL } from "node:url";
import { v4 as uuidV4 } from "uuid";
import { PKCError } from "../../../../pkc-error.js";
import { backupCommunityDb } from "../../util.js";
import { guardDetached } from "../../../../detached-guard.js";
import { communityIdentityPublicKey } from "./identity.js";
import { normalizeRegistryDataPath } from "./registry.js";
import { EXPORTS_KEY, getCommunityExportsState } from "./export-state.js";
import type { CommunityExportsState, ExportEndReason } from "./export-state.js";
import type { LocalCommunity } from "../local-community.js";
import type { CommunityExportRecord, ExportCommunityUserOptions } from "../../../../community/types.js";

// The exports state this instance shares with the community's other instances. It is kept on the instance, which is
// what keeps it alive. Undefined for a community that has no DB of its own to export.
export function exportsStateOf(
    community: LocalCommunity,
    { stored }: { stored?: CommunityExportRecord[] } = {}
): CommunityExportsState | undefined {
    if (community._exportsState && !stored) return community._exportsState;
    const { dataPath } = community._pkc;
    if (typeof dataPath !== "string" || !community.signer) return undefined;
    community._exportsState = getCommunityExportsState({
        dataPath,
        publicKey: communityIdentityPublicKey(community),
        address: community.address,
        log: community._log,
        stored
    });
    return community._exportsState;
}

function isInCommunitiesDirectory({ filePath, dataPath }: { filePath: string; dataPath: string }): boolean {
    const communitiesDirectory = normalizeRegistryDataPath(path.join(dataPath, "communities"))!;
    const relative = path.relative(communitiesDirectory, normalizeRegistryDataPath(path.dirname(path.resolve(filePath)))!);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export async function exportCommunityEmbedded(
    community: LocalCommunity,
    options: ExportCommunityUserOptions = {}
): Promise<{ exportId: string }> {
    // Nothing is awaited in here: the export is registered with its pkc in the same run the caller checked the pkc in
    const { signal: userSignal } = options;
    if (userSignal?.aborted) throw userSignal.reason ?? new DOMException("The operation was aborted.", "AbortError");

    const { _pkc: pkc, _log: log } = community;
    if (pkc.destroyed) throw new PKCError("ERR_PKC_IS_DESTROYED");
    if (typeof pkc.dataPath !== "string") throw new PKCError("ERR_DATA_PATH_IS_NOT_DEFINED", { communityAddress: community.address });
    const state = exportsStateOf(community);
    if (!state || !community.publicKey)
        throw new PKCError("ERR_LOCAL_COMMUNITY_HAS_NO_SIGNER_IN_INTERNAL_STATE", { address: community.address });
    if (state.isBeingDeleted) throw new PKCError("ERR_COMMUNITY_IS_BEING_DELETED", { address: community.address });

    const exportId = uuidV4();
    const destPath = options.exportPath ? path.resolve(options.exportPath) : path.join(pkc.dataPath, "exports", `${exportId}.sqlite`);
    const includePrivateKey = options.includePrivateKey === true;
    // Any path below the directory of the live databases, not only this community's: a file there is the database of the
    // community of that name, which may be another one, or this one after a rename that happens while the export waits
    if (isInCommunitiesDirectory({ filePath: destPath, dataPath: pkc.dataPath }))
        throw new PKCError("ERR_EXPORT_PATH_TARGETS_LIVE_DB", { communityAddress: community.address, exportPath: destPath });

    const controller = new AbortController();
    let endReason: ExportEndReason | undefined;
    let hasStarted = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => (resolveDone = resolve));

    const finish = (patch: Partial<CommunityExportRecord>) => {
        pkc._runningExports.delete(exportId);
        state.running.delete(exportId);
        userSignal?.removeEventListener("abort", onUserAbort);
        state.update(exportId, patch);
        resolveDone();
    };
    const cancel = async (reason: ExportEndReason) => {
        if (!state.running.has(exportId)) return;
        endReason ??= reason;
        controller.abort();
        // One that waits for its turn ends here. One that is copying ends once it has removed its partial file
        if (!hasStarted) finish({ error: endReason });
        await done;
    };
    const onUserAbort = guardDetached({
        entryPoint: "export.userSignalAbort",
        handler: () => cancel({ code: "ERR_EXPORT_CANCELLED", message: "Export was cancelled" }),
        onFailure: () => undefined, // logged by the guard, and the export still ends by itself
        log
    });

    const run = async () => {
        if (!state.running.has(exportId)) return; // cancelled while it waited
        hasStarted = true;
        let lastProgress = 0;
        try {
            const { size, sha256 } = await backupCommunityDb({
                openSource: () => state.openForCopy(),
                destPath,
                includePrivateKey,
                signal: controller.signal,
                onProgress: (progress) => {
                    // Steps of 5%, and 99% once: a large DB reports it for each of its last steps
                    if (progress <= lastProgress || (progress - lastProgress < 0.05 && progress < 0.99)) return;
                    lastProgress = progress;
                    state.update(exportId, { progress });
                }
            });
            finish({ progress: 1, size, sha256, url: pathToFileURL(destPath).href });
            log.trace("export: Export complete for community", community.address, "exportId", exportId);
        } catch (e) {
            if (!endReason) log.error("export: Backup failed for community", community.address, "exportId", exportId, e);
            finish({
                error: endReason ?? { code: "ERR_EXPORT_BACKUP_FAILED", message: e instanceof Error ? e.message : String(e) }
            });
        }
    };

    pkc._runningExports.set(exportId, cancel);
    state.running.set(exportId, cancel);
    userSignal?.addEventListener("abort", onUserAbort, { once: true });
    state.add({
        exportId,
        ...(community.name ? { name: community.name } : {}),
        publicKey: community.publicKey,
        includePrivateKey,
        progress: 0
    });
    state.queue = state.queue.then(run).catch((e) => log.error("export: Failed to run export", exportId, e));
    return { exportId };
}

// Called when the community is loaded from its DB, which is open on its handler then
export function loadExportsFromKeyv(community: LocalCommunity): void {
    try {
        const stored = community._dbHandler.keyvHas(EXPORTS_KEY)
            ? community._dbHandler.keyvGet<CommunityExportRecord[]>(EXPORTS_KEY) ?? []
            : [];
        exportsStateOf(community, { stored });
    } catch (e) {
        community._log.error("loadExports: Failed to load exports from keyv", e);
    }
}
