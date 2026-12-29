# Community Export Specification

This document describes the design of the `community.export()` feature added in [issue #79](https://github.com/pkcprotocol/pkc-js/issues/79). It supersedes any earlier draft of this file.

## Implementation status

| Surface | Status |
|---|---|
| Embedded `community.export()` on `LocalCommunity` | ✅ Shipped (PR #100) |
| Per-community KeyV persistence of `community.exports` | ✅ Shipped |
| `exportschange` event (in-process) | ✅ Shipped |
| AbortSignal cancellation (in-process) | ✅ Shipped |
| `pkc.destroy()` aborts in-flight exports | ✅ Shipped |
| Read-only `RemoteCommunity.export()` rejection | ✅ Shipped |
| RPC wire methods (`exportCommunity` / `exportsSubscribe` / `cancelExport`) | ✅ Shipped (PR #100) |
| HTTP `GET /exports/<exportId>` download endpoint | ✅ Shipped (PR #100) |
| 24h orphan sweep on server startup (configurable via `exportFileMaxAgeMs`, `0` disables) | ✅ Shipped (PR #100) |
| Post-download server-side deletion | ✅ Shipped (PR #100) |
| `allowPrivateKeyExport` policy on RPC server | ✅ Shipped (PR #100) |

## Public API

The export feature lives entirely on `Community` (every variant: `LocalCommunity`, `RemoteCommunity`, `RpcLocalCommunity`, `RpcRemoteCommunity`). PKC has no `exportCommunity`/`cancelExport` methods — exports are per-community.

```ts
community.export(options?: ExportCommunityUserOptions): Promise<{ exportId: string }>
community.exports: CommunityExportRecord[];
community.on("exportschange", (records: CommunityExportRecord[]) => void): this;
```

`community.export()` validates the request and returns a fresh `exportId` once the work is enqueued. The actual backup runs asynchronously; observers watch progress and completion through `community.exports` and the `exportschange` event. Cancellation is exclusively via `options.signal`.

Both `community.exports` and the `exportschange` payload are **deep-cloned snapshots** — mutating a record returned to the consumer does not affect internal state.

### Types

```ts
export interface ExportCommunityUserOptions {
    includePrivateKey?: boolean;  // default false
    exportPath?: string;          // EMBEDDED MODE ONLY. Throws in RPC-client mode.
                                  // Default: <pkcDataPath>/exports/<exportId>.sqlite.
    signal?: AbortSignal;         // Optional. If already aborted at call time,
                                  // the promise rejects with signal.reason and no
                                  // record is created. This is the only way to
                                  // cancel an export.
}

export interface CommunityExportRecord {
    exportId: string;             // UUIDv4 generated when community.export() is called
    name?: string;                // community name, if it has one
    publicKey: string;            // community public key
    includePrivateKey: boolean;   // echoes the request option

    progress: number;             // 0..1; 1 means complete

    // present once progress === 1:
    size?: number;                // bytes
    sha256?: string;              // hex
    url?: string;                 // consumer-resolvable:
                                  //   - embedded: file:///<absolute-path>
                                  //   - RPC client view: http(s)://<server-origin>/exports/<exportId>

    // present if the export failed (also covers cancellation):
    error?: { code: string; message: string };
}
```

### Inferring state from the record

Per the design discussion on issue #79, the record intentionally does not carry an explicit state enum or progress-internal counters (`pagesCopied`, `totalPages`, `startedAt`, `completedAt`). Consumers infer state purely from `progress` and `error`:

| State        | How to detect                              |
|--------------|--------------------------------------------|
| in progress  | `progress < 1 && !error`                   |
| complete     | `progress === 1`                           |
| failed       | `error !== undefined`                      |
| cancelled    | `error?.code === "ERR_EXPORT_CANCELLED"`   |

If a future need arises for a finer-grained state (e.g. additional states beyond "in progress" / "failed" / "succeeded"), adding a `state` field is backwards-compatible.

### Validation: sync vs async

- **Synchronous (rejects the `community.export()` promise before any record is created):**
  - Community is not a `LocalCommunity` on this daemon (e.g. it's a read-only `RemoteCommunity`).
  - `includePrivateKey: true` but RPC server policy disallows it (enforced by the RPC server).
  - `exportPath` provided but caller is using an RPC client (rejected by the RPC client).
  - `exportPath` resolves to the live community database file (would clobber it).
  - `options.signal` is already aborted (rejects with `signal.reason`).

- **Asynchronous (creates a record with `error` set and fires `exportschange`):**
  - Disk full while writing the sqlite backup.
  - Source DB read errors mid-backup.
  - Any other failure after the work was enqueued.

### Cancellation

Cancellation is exclusively via the `signal` option:

```ts
const ac = new AbortController();
const { exportId } = await community.export({ signal: ac.signal });
// ...later, anywhere we still hold `ac`...
ac.abort();
```

Behavior:
- Aborting while in progress stops the sqlite backup, unlinks the `.partial` file, sets `error.code = "ERR_EXPORT_CANCELLED"`, fires `exportschange`.
- Aborting after the export is already complete is a no-op (idempotent).

The AbortSignal lifetime intentionally outlives the `community.export()` promise: the promise resolves once the export is enqueued (returning `{ exportId }`), but the signal stays observed by the underlying backup task until terminal state. Same pattern as `node:fs.watch(path, { signal })` and `fetch(url, { signal })` for streaming responses.

There is no public `cancelExport(exportId)` method; the RPC client uses a wire-level `cancelExport({ exportId })` to translate `signal.abort()` into a server-side cancel.

### Identifiers and URLs

- `exportId` (UUIDv4) is the canonical identifier returned to the caller and used in URLs, filenames, log lines, and `_runningExports` map keys.
- On-disk filename: `<exportId>.sqlite` under `<pkcDataPath>/exports/`. Caller-supplied `exportPath` (embedded only) overrides this; the embedded path validates that `exportPath` is not in the directory of the live community DBs and rejects with `ERR_EXPORT_PATH_TARGETS_LIVE_DB` if it does.
- Embedded mode (shipped) emits an absolute `file://` URL directly.
- RPC download URL path: `/exports/<exportId>`. The wire-format `record.url` is a **relative URL** (`/exports/<exportId>`); the RPC client absolutizes via `new URL(wireUrl, rpcHttpOrigin).href` before exposing to the consumer, where `rpcHttpOrigin` is the WebSocket URL with `ws[s]://` swapped to `http[s]://` and any `authKey` path stripped.
- Consumer code branches on `new URL(record.url).protocol === "file:"` and uses `fileURLToPath()` for `fs.*` calls; otherwise `fetch()` against the HTTP endpoint.

### Integration with `pkc.destroy()`

Each `PKC` keeps `_runningExports`, the exports started through it that have not finished, keyed by `exportId`. `pkc.destroy()` cancels all of them before the existing teardown, whether or not their community is started, and `export()` on a destroyed `PKC` rejects with `ERR_PKC_IS_DESTROYED`. Exports that another `PKC` on the same data path started go on.

On the RPC server side, `PKCWsServer.destroy()` likewise cancels per-connection subscriptions.

### What ends or changes a running export

Each of these reaches subscribers as an `exportschange`. A queued export ends at once, a running one once it has removed its `.partial` file.

| Event | Effect on queued and running exports |
|---|---|
| The caller's signal, or `cancelExport` | `error.code = ERR_EXPORT_CANCELLED` |
| `pkc.destroy()`, daemon shutdown | `error.code = ERR_EXPORT_CANCELLED` |
| The community is deleted | `error.code = ERR_EXPORT_COMMUNITY_DELETED`. Backup files made before stay on disk |
| `setSettings` with changed settings | `error.code = ERR_EXPORT_SETTINGS_CHANGED`. The same settings again change nothing |
| The community is renamed | They go on, and `record.name` becomes the new name (absent when the name was dropped) |
| The community is started or stopped | None |

## RPC Wire Protocol

Three new RPC methods. `AbortSignal` is a client-side concept and never crosses the wire — when an RPC-side `community.export({ signal })` caller's signal aborts, the RPC client routes that to a `cancelExport` call.

### `exportCommunity({ name?, publicKey?, includePrivateKey? })` → `{ exportId: string }`

- At least one of `name` or `publicKey` must be provided.
- Server resolves the community address using the existing `_findCommunityAddress({ name, publicKey })`.
- Validates community is a `LocalCommunity` (error `ERR_COMMUNITY_NOT_LOCAL` otherwise).
- If `includePrivateKey === true`, checks policy; on denial returns `ERR_PRIVATE_KEY_EXPORT_NOT_ALLOWED`.
- On success: generates `exportId`, appends a `progress: 0` record to that community's `exports`, kicks off the backup task, returns `{ exportId }` synchronously.

### `exportsSubscribe({ name?, publicKey? })` → subscription

- Per-community subscription.
- Initial notification carries the **current** `community.exports` array.
- Subsequent notifications fire whenever any record on the community changes.
- Notification shape: `method: "exportschange"`, `event: "exportschange"`, `result: { records: CommunityExportRecord[] }`.
- The wire-format `record.url` is a **relative URL** (`/exports/<exportId>`); the RPC client absolutizes.
- Tearing down the subscription does **not** cancel any in-flight exports.

#### Client-side subscription lifetime (`RpcLocalCommunity`)

`pkc.createCommunity()` / `pkc.getCommunity()` subscribe before returning, so `community.exports` already holds the current list. After that the instance keeps the subscription only while it has a use for live records:

- it is started or updating,
- an `export()` it issued has not reached a terminal state (`progress: 1` or `error`), or
- it has at least one `exportschange` listener.

When none of these hold (for example once `stop()` resolves), the instance unsubscribes and `community.exports` stays a snapshot, the same way every other field of a stopped community stops refreshing. Exports started elsewhere (another client, the server) then appear only after the instance re-subscribes: add an `exportschange` listener, `update()` / `start()` it, or create a new instance.

The reason is memory: the RPC client's subscription registry holds the `exportschange` handler, which references the instance. A subscription kept for the instance's whole life pinned every instance ever created, and a publisher leaked one community instance (record, pages, page clients) per publication (#490).

### `cancelExport({ exportId })` → `{ success: true }`

- Idempotent: unknown `exportId` returns `{ success: true }` without action.
- Server stops the backup if running, unlinks the `.partial`, sets `error.code = ERR_EXPORT_CANCELLED`, fires `exportschange`.

### Disconnect behavior

On client disconnect, the server **does not** automatically cancel that client's exports. Records stay alive in `community.exports`; another client that subscribes will see them. The export feature exists partly to survive disconnects.

> **Future-work hook**: if `exportschange` notifications carrying full lists become bandwidth-heavy with many concurrent in-progress exports, we can split progress into a separate `exportProgressNotification` channel that carries `{ exportId, progress }` deltas without re-emitting the whole list. Backwards-compatible: the full-list `exportschange` would still fire on every terminal transition.

## Server-Side Backup (also used by embedded mode)

Helper in `src/runtime/node/util.ts`:

```ts
backupCommunityDb({ openSource, destPath, includePrivateKey, onProgress, signal }):
    Promise<{ size: number; sha256: string }>
```

`destPath` is whatever the caller decides:
- RPC server → always `<pkcDataPath>/exports/<filename>`.
- Embedded mode → caller-supplied `exportPath`, or `<pkcDataPath>/exports/<filename>` default.

Steps:
1. `mkdir -p path.dirname(destPath)`.
2. Open the source DB (read-only) and begin a read transaction on it. SQLite starts a copy over whenever another connection writes to the DB before it is done, which a running community does all the time; within the transaction the copy is made from the snapshot of the moment it began.
3. Call `sourceDb.backup(destPath + ".partial", { progress: onProgress })` in chunks; check `signal.aborted` between chunks and throw `BackupAbortError` to cancel.
4. On completion, open the `.partial` copy, scrub private key if requested, close; recheck `signal.aborted` afterwards.
5. Compute sha256 of `.partial`; recheck `signal.aborted` afterwards.
6. `fs.rename(destPath + ".partial", destPath)` — atomic commit.
7. On any error (including abort), `unlink(destPath + ".partial")` and rethrow.

The hash is computed on the `.partial` file before the rename. Since the rename is a metadata-only operation on the same filesystem and is the very last step, the bytes hashed are the bytes that end up at `destPath`.

The records of earlier exports are removed from every copy: they name files of the node that made it, and an `exportId` is a download capability.

### Private-key scrubbing (`includePrivateKey: false`)

The signer lives inside the `internalCommunity` KeyV record. With the backup DB open as a second `better-sqlite3` connection, read that record, set `signer.privateKey = undefined` (and `signer.ipfsKey` if present), write it back, close.

**Scope**: only the community signer's keys are scrubbed. The `pseudonymityAliases` table's `aliasPrivateKey` column is intentionally **not** scrubbed — those keys are part of the per-comment alias identity and belong to the publication record, not the community's own signing material.

## Server-Side File Location & Naming

- Directory: `<pkcDataPath>/exports/` (sibling of `<pkcDataPath>/communities/`).
- On-disk filename: `<exportId>.sqlite`. Embedded callers can override the entire path with `exportPath`.
- Persistence: each community stores its **finished** exports (done, failed or cancelled) in its KeyV table, so they survive a process restart. Progress is only kept in memory and pushed with `exportschange`: an export can't be resumed after a restart, and storing its progress would write to the DB it is copying. Records are merged into the stored list one by one, so processes that share a data path do not overwrite each other's. When a community is loaded, records whose backing file no longer exists are pruned.

### Retention

- **Embedded mode (shipped)**: no auto-deletion. The record stays in `community.exports` indefinitely. The user manages cleanup; deleting the file out-of-band causes the record to be pruned from `community.exports` on next community load (via `loadExportsFromKeyv`).
- **After successful HTTP download**: the RPC server deletes the export file once it finishes streaming the HTTP response, removes the record from `community.exports`, and fires `exportschange`.
- **Never-downloaded exports**: on RPC server startup, delete any files in `<pkcDataPath>/exports/` older than 24 hours. The matching records are pruned the next time the community is loaded. The age threshold is configurable via the `exportFileMaxAgeMs` server option (default `86_400_000` = 24h). Setting `exportFileMaxAgeMs: 0` disables the sweep entirely so export files are kept forever.

## HTTP Download Endpoint

- Attached to the **same port as the WebSocket RPC**, via the `server` option already accepted by `RpcWebsocketsServer`. Construct a plain `http.Server`, register a `request` listener for `GET /exports/<exportId>`, then pass the server to `RpcWebsocketsServer` so the `upgrade` event routes WS traffic correctly.
- Returns `200` with `Content-Length` and `Content-Type: application/vnd.sqlite3`, streams file.
- After streaming completes successfully, server deletes the file, removes the record from `community.exports`, and fires `exportschange`.
- A backup made in the server's process at a custom `exportPath` is served, but its file and record are left alone: they are the owner's to remove.
- Needs the auth key wherever a WebSocket connection does (see "Who can connect" in the RPC README): from another machine, behind a proxy that adds `X-Forwarded-For`, from a web page that is not on localhost, and from everywhere with `requireAuthKey`. The key is read from `Authorization: Bearer <authKey>` only, never from the URL. A request without it gets `401` with `WWW-Authenticate: Bearer`, decided before the export is looked up, so the answer does not tell whether the `exportId` exists, and neither the file nor the record is touched.
- Not supported: a web page on another origin downloading an export that needs the key. The server sends no CORS headers and answers `OPTIONS` with `405`, so the browser blocks a request that carries the header, and a plain link cannot carry it. A page the server's own origin serves can send it. A link to a server on the user's own machine with default settings still works, since it needs no key.
- Unknown `exportId`: `404`.
- Any method other than `GET`: `405` with `Allow: GET`.
- A file whose community is not loaded on the server (for example after a restart) is served straight from `<pkcDataPath>/exports/<exportId>.sqlite`. After that download only the file is deleted: no `exportschange` fires, and the record is pruned the next time the community is loaded.
- No range/resume in v1.

### Capability via `exportId`

The `exportId` is unguessable (UUIDv4 = 122 bits of entropy), so it is the HTTP capability for the file. Where the server asks for the auth key, the download needs both. No separate token map is needed; the URL path is just the `exportId` and the file on disk is `<exportId>.sqlite`. Records persist with the community's KeyV state, so capabilities survive RPC server restart automatically.

## Private Key Policy (RPC Server)

- Config flag on the RPC server options: `allowPrivateKeyExport` (default `true` — matches private-RPC scope).
- Server rejects any `includePrivateKey: true` request with `ERR_PRIVATE_KEY_EXPORT_NOT_ALLOWED` when `allowPrivateKeyExport` is `false`. The error message tells the operator to restart the RPC server with `allowPrivateKeyExport=true` to allow it.
- With `allowPrivateKeyExport: false`, an export that holds the private key and was made in the server's process without RPC is not listed by `exportsSubscribe`, and the HTTP endpoint answers 404 for any file that holds the key, whatever its record says.
- Embedded pkc-js (no RPC server) always honors `includePrivateKey`.

### Recommended settings per deployment

- **Public RPCs should probably set `allowPrivateKeyExport: false`.** A public RPC serves untrusted clients, so handing out community signing keys to anyone who asks would let them impersonate the community. Disable private-key export there and let operators export locally instead.
- **bitsocial-cli should set `allowPrivateKeyExport: true`.** It runs a local, single-operator daemon, so the operator is the community owner and is entitled to their own private keys.
- **Electron apps should set `allowPrivateKeyExport: true`** for the same reason — the embedded RPC server is local to the user who owns the communities.

## Concurrency

- Per-community serialization. All `LocalCommunity` instances of a community in a process (the started one, others the caller created, those an RPC server creates to answer a call) share one `CommunityExportsState` (`export-state.ts`), keyed by data path and public key. It holds the records, the queue and the listeners, so it does not matter which instance an export is made or followed on. A second `export()` immediately appends a record (`progress: 0`) and waits for the prior export to finish before stepping its own backup.
- A rename copies the DB to its new filename. Until that is done no export starts to copy, and finished records are held back and stored in the new file.
- Different communities export in parallel.

## File Format

Raw sqlite file (no wrapping).

- `better-sqlite3.backup()` already produces exactly a `.sqlite` file.
- Inspectable directly with the `sqlite3` CLI.
- Metadata (community address, signer if included) is already in the DB itself.
- Importing later = open the `.sqlite`, copy rows into `<newPkcDataPath>/communities/<address>`.

## Error Codes (in `src/errors.ts`)

Sync errors (thrown from `community.export()`):
- `ERR_COMMUNITY_NOT_LOCAL` — community doesn't correspond to a LocalCommunity on this daemon (shipped).
- `ERR_EXPORT_PATH_TARGETS_LIVE_DB` — caller-supplied `exportPath` is below `<pkcDataPath>/communities/`, where every file is the live DB of the community of that name (shipped).
- `ERR_PRIVATE_KEY_EXPORT_NOT_ALLOWED` — server refused an `includePrivateKey: true` request because `allowPrivateKeyExport` is `false`; the message instructs the operator to restart with `allowPrivateKeyExport=true` (shipped).
- `ERR_EXPORT_PATH_NOT_SUPPORTED_OVER_RPC` — caller used an RPC client and passed `exportPath` (shipped).
- `ERR_COMMUNITY_NOT_FOUND` — over RPC, neither `name` nor `publicKey` matches a community on the server (shipped).

Async errors (recorded in `record.error.code`):
- `ERR_EXPORT_CANCELLED` — recorded when an `AbortSignal` aborts an in-progress record (or when `pkc.destroy()` cancels in-flight exports). The signal is honored throughout the backup pipeline, including the post-backup scrub and hash. The final rename is the point of no return: a cancellation during it leaves a finished export.
- `ERR_EXPORT_COMMUNITY_DELETED` — the community was deleted before the export finished.
- `ERR_EXPORT_SETTINGS_CHANGED` — the RPC server's settings were changed with `setSettings` before the export finished; export again.
- `ERR_EXPORT_BACKUP_FAILED` — generic catch-all for `better-sqlite3.backup()` failures (disk full, source DB corruption, etc.); inspect `error.message` for specifics.

HTTP-only (shipped):
- `ERR_DOWNLOAD_EXPORT_ID_NOT_FOUND` — `GET /exports/<exportId>` hit but no record/file exists (404 to the caller). The code is defined in `src/errors.ts` but is not emitted today: the server logs the unknown `exportId` as plain text.

## Out of Scope (future work)

- `pkc.importCommunity()` — companion import.
- `pkc.deleteExport()` / `renameExport()` — explicit management APIs.
- Range/resume support on HTTP download.
- Splitting progress into a dedicated `exportProgressNotification` channel.
- `tar.gz` + manifest format version.
- Public/multi-tenant RPC host considerations (per-user quotas, auditing, per-user `community.exports` filtering).
- `bitsocial-cli` command (separate plan for the bitsocial-cli repo).
