import { CID } from "multiformats/cid";
import pLimit from "p-limit";
import {
    lookupUnixFsDirectoryEntries,
    patchUnixFsDirectory,
    type UnixFsBlock,
    type UnixFsDirectoryEntry
} from "./unixfs-directory-patch.js";

// Changing files some folders deep in a UnixFS tree without reading the rest of it (issue #778): the update of a reply
// sits at postUpdates/<bucket>/<postCid>/replies/<replyCid>, and a cycle that changes a few of them must only touch the
// folders on their paths.
//
// Each folder on a changed path is patched with patchUnixFsDirectory, deepest first, and its new cid becomes the entry
// its parent is patched with. A folder that does not exist yet is created. The tree that comes out has the cids of one
// built from scratch with the same files.

// A file to put at a path, or with no `file` a name to remove: the file, or the whole folder, at that path
export type UnixFsTreeChange = { path: readonly string[]; file?: { cid: CID; size: number } };

// How many folders are read or patched at once. The limit is on those calls and never on a folder waiting for its
// subfolders: a folder holding a place while its subfolders wait for one would never finish.
const FOLDER_CONCURRENCY = 16;

export async function patchUnixFsTree({
    rootCid,
    changes,
    getBlock,
    shardSplitThresholdBytes
}: {
    // The folder the paths start from. Undefined starts from an empty one.
    rootCid: CID | undefined;
    changes: readonly UnixFsTreeChange[];
    getBlock: (cid: CID) => Promise<Uint8Array>;
    shardSplitThresholdBytes: number;
}): Promise<{ cid: CID; newBlocks: UnixFsBlock[]; size?: number }> {
    const newBlocks: UnixFsBlock[] = [];
    const limit = pLimit(FOLDER_CONCURRENCY);

    const patchFolder = async (
        folderCid: CID | undefined,
        folderChanges: readonly UnixFsTreeChange[],
        depth: number
    ): Promise<{ cid: CID; size?: number }> => {
        const entriesToPut: UnixFsDirectoryEntry[] = [];
        const namesToRemove: string[] = [];
        const deeper = new Map<string, UnixFsTreeChange[]>();
        for (const change of folderChanges) {
            const name = change.path[depth];
            if (name === undefined || name === "")
                throw Error(`A change needs a name at every level of its path: ${change.path.join("/")}`);
            if (change.path.length > depth + 1) {
                const ofName = deeper.get(name);
                if (ofName) ofName.push(change);
                else deeper.set(name, [change]);
            } else if (change.file) entriesToPut.push({ name, cid: change.file.cid, size: change.file.size });
            else namesToRemove.push(name);
        }
        if (deeper.size > 0) {
            const subfolders = folderCid
                ? await limit(() => lookupUnixFsDirectoryEntries({ directoryCid: folderCid, names: [...deeper.keys()], getBlock }))
                : new Map<string, UnixFsDirectoryEntry>();
            await Promise.all(
                [...deeper].map(async ([name, subfolderChanges]) => {
                    const before = subfolders.get(name);
                    // removals under a folder that is not there have nothing to remove
                    if (!before && subfolderChanges.every((change) => !change.file)) return;
                    const after = await patchFolder(before?.cid, subfolderChanges, depth + 1);
                    if (after.size !== undefined) entriesToPut.push({ name, cid: after.cid, size: after.size });
                })
            );
        }
        // in the order of their names, so the folder does not depend on which subfolder finished first
        entriesToPut.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const patched = await limit(() =>
            patchUnixFsDirectory({ directoryCid: folderCid, entriesToPut, namesToRemove, getBlock, shardSplitThresholdBytes })
        );
        newBlocks.push(...patched.newBlocks);
        return { cid: patched.cid, size: patched.size };
    };

    const root = await patchFolder(rootCid, changes, 0);
    return { ...root, newBlocks };
}
