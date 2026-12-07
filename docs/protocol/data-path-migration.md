# Data Path Migration Guide

Guide for downstream applications (plebbit-cli, desktop apps) migrating from the old directory layout to the new one.

## What Changed

| Item | Old | New |
|------|-----|-----|
| Default data directory | `${cwd}/.plebbit` | `${cwd}/.pkc` |
| Community databases subdirectory | `subplebbits/` | `communities/` |
| Deleted communities backup | `subplebbits/deleted/` | `communities/deleted/` |
| Package name | `@plebbit/plebbit-js` | `@pkcprotocol/pkc-js` |

The new directory layout:

```
.pkc/
  storage.db              # global storage database
  communities/            # community databases (one SQLite file per community address)
    <communityAddress>
    deleted/              # backup of deleted community databases
  lru-storage/            # LRU cache storage
  rpc-server/             # RPC server state (if running as RPC server)
    rpc-state.db
```

Older data paths may still contain a `.address-rewriter/` directory. It held the address rewriter
proxy's SQLite request log and failed-key list. pkc-js no longer writes it (the proxy was removed
once kubo 0.43.0 started publishing browser-dialable addresses to HTTP routers itself), and the
directory can be deleted.

## What pkc-js Handles Automatically

- **DB schema migration**: When pkc-js opens an existing community database, it migrates it to the current version. A database below version 37, from before the community rename, is refused and has to be opened once with pkc-js 0.0.171 first. The migration to version 52 purges the records still in the pre-rename format. See `docs/protocol/db-community-address-migration.md` for details.
- **Storage keys**: Internal storage keys (e.g., `PERSISTENT_DELETED_COMMUNITIES`) have been renamed. Old keys with old names become orphaned but harmless.

## What Downstream Apps Must Handle

pkc-js does **not** rename directories on disk. Applications that use pkc-js must perform directory migration themselves, **before** creating a PKC instance.

### Migration Algorithm

```
On app startup, before creating PKC instance:

1. Determine the data path:
   - If the user configured a custom dataPath, use that
   - Otherwise, use the default: ${cwd}/.pkc

2. Check for old default directory:
   - If ${cwd}/.plebbit exists AND ${cwd}/.pkc does NOT exist:
     - Rename .plebbit/ → .pkc/
   - If BOTH exist:
     - Warn the user; do not overwrite

3. Inside the data directory, check for old subdirectory:
   - If ${dataPath}/subplebbits/ exists AND ${dataPath}/communities/ does NOT exist:
     - Rename subplebbits/ → communities/
   - If BOTH exist:
     - Warn the user; do not overwrite

4. Proceed to create the PKC instance with the (now migrated) dataPath
```

### Important Notes

- Stop every process that uses the old or the new data path before migrating, and start them again on the same pkc-js version. A process of an older version that keeps running does not know the registry, and its start locks are removed by the first PKC of the new version.
- Migration must happen **before** creating the PKC instance. The constructor may create directories at the new paths if they don't exist, which would block migration.
- A leftover `*.start.lock.db` file, or a `*.start.lock` or `*.state.lock` directory, inside the communities directory comes from the start lock of an older version and decides nothing. The first PKC created on the data path removes the `*.start.lock.db` files and the `*.start.lock` directories. Which instance has a community started is kept in `storage.db` and in `pkc-instances/` (see `data-permanence.md`), both of which move with the data path.
- If the user provides a custom `dataPath` (not the default), only step 3 (subdirectory rename) applies.
- The `storage.db` file inside the data directory does not need renaming — it stays as-is.

### Example (Node.js)

```ts
import fs from "fs";
import path from "path";

function migrateDataPath(dataPath: string) {
    const oldSubdir = path.join(dataPath, "subplebbits");
    const newSubdir = path.join(dataPath, "communities");

    if (fs.existsSync(oldSubdir) && !fs.existsSync(newSubdir)) {
        fs.renameSync(oldSubdir, newSubdir);
    } else if (fs.existsSync(oldSubdir) && fs.existsSync(newSubdir)) {
        console.warn(
            `Both ${oldSubdir} and ${newSubdir} exist. ` +
            `Please manually resolve this before starting.`
        );
    }
}

function migrateDefaultDataDir(cwd: string) {
    const oldDefault = path.join(cwd, ".plebbit");
    const newDefault = path.join(cwd, ".pkc");

    if (fs.existsSync(oldDefault) && !fs.existsSync(newDefault)) {
        fs.renameSync(oldDefault, newDefault);
    } else if (fs.existsSync(oldDefault) && fs.existsSync(newDefault)) {
        console.warn(
            `Both ${oldDefault} and ${newDefault} exist. ` +
            `Please manually resolve this before starting.`
        );
    }

    const dataPath = fs.existsSync(newDefault) ? newDefault : oldDefault;
    if (fs.existsSync(dataPath)) {
        migrateDataPath(dataPath);
    }
}
```
