# Names and Addresses

## Summary

Authors and communities are identified by an `address`, which is computed at runtime as `name || publicKey`. A `name` is an optional domain (for example `.bso`) that resolves to a public key. If no domain is set, the address is the IPNS public key derived from the Ed25519 signing key, or for a community published through a delegated IPNS chain, its anchor key (see the exception below).

## The Address Formula

```
address = name || publicKey
```

-   `name`: Optional domain string (e.g., `"memes.bso"`). Stored on wire.
-   `publicKey`: IPNS address. Usually derived from `signature.publicKey` via `getPKCAddressFromPublicKeySync()`. Always available.
-   `address`: **Runtime-only**, never stored on wire, never signed, never sent over pubsub.

> Delegated IPNS exception: for a community published via a delegated IPNS chain, the
> content is signed by the terminal (minter) key, so `publicKey` is the **anchor** IPNS name
> (`ipnsHops[0]`), not the signature-derived key. Identity stays the anchor; the content is
> verified against the terminal name. See [delegated-ipns.md](delegated-ipns.md).

## Domain Resolution

Domains are resolved via the `nameResolvers` plugin system configured on the PKC instance:

```typescript
// Each resolver has:
{
    key: string; // resolver identifier
    resolve: Function; // ({ name, abortSignal, log }) → publicKey
    destroy?: Function; // ({ log }) → void, called by pkc.destroy()
    canResolve: Function; // domain → boolean (can this resolver handle it?)
    normalize: Function; // ({ name }) → the one normalized spelling of the name, synchronous; throws if there is none
    provider: string; // provider URL
}
```

-   `nameResolved: boolean | undefined`: tracks whether domain resolution succeeded. This is a **runtime-only** field.
    For a **delegated** community it means specifically "the TXT record points at the **anchor**" — a domain
    pointing at the community's own minter (or any non-anchor hop of its chain) is `nameResolved: false`,
    not a key migration. See [delegated-ipns.md](delegated-ipns.md), "Domains, the anchor claim, and
    `nameResolved`".
-   Resolution happens on the RPC server for browser clients, RPC clients don't need `nameResolvers` configured locally.

## What `nameResolved` means

> `nameResolved` is `false` **only** when a resolver actually answered and the answer contradicts the claim.
> It is `undefined` whenever no answer was obtained, for any reason. `true` only on a matching answer.

`false` is an accusation: it says this name is not that key. Never make it on evidence you do not have. A
resolver outage, a timeout, or a TLD this client has no resolver for all mean "we could not find out", and
that is `undefined`, which is also the marker that lets a later pass retry.

| What happened                                                                         | `community.nameResolved`                                                                                                                    | `author.nameResolved`               |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| resolved to the expected key                                                          | `true`                                                                                                                                      | `true`                              |
| asked for by name, resolved to a **different** key                                    | `true` (key migration, identity follows the name)                                                                                           | `false`                             |
| asked for by key, record's name resolves to a **different** key                       | `false` (the key stays, no migration)                                                                                                       | n/a                                 |
| resolved to a non-anchor hop of its own chain                                         | `false`                                                                                                                                     | n/a                                 |
| resolvers answered, no TXT record                                                     | `false`                                                                                                                                     | `false`                             |
| the name is not in normalized form (the resolver's `normalize` changes or rejects it) | asked for by name: refused when created or loaded. Asked for by key, and the record claims such a name: `false`, without a `resolve()` call | `false`, without a `resolve()` call |
| one resolver errored, a later one answered                                            | as the answering resolver says                                                                                                              | as the answering resolver says      |
| **every** resolver that handles the TLD errored                                       | `undefined`                                                                                                                                 | `undefined`                         |
| no resolver configured for that TLD                                                   | `undefined`, and never attempted                                                                                                            | `undefined`, and never attempted    |
| timed out / aborted                                                                   | `undefined`                                                                                                                                 | `undefined`                         |
| record resolved to a non-IPNS string                                                  | `false`                                                                                                                                     | `false`                             |
| `resolveAuthorNames: false`                                                           | n/a (it gates author resolution only)                                                                                                       | `undefined`                         |
| address is a raw key, no domain                                                       | `undefined`                                                                                                                                 | `undefined`                         |

The community row for a key change is the one exception to the rule: a migration **redefines** the claim
rather than contradicting it. `_applyKeyMigration` repoints `community.publicKey` at the key the name now
resolves to, wipes every record from the old key as potentially compromised, and tells the application through
an `ERR_COMMUNITY_NAME_RESOLVES_TO_DIFFERENT_PUBLIC_KEY` error event rather than through the flag.

A migration needs a name the caller asked for: `createCommunity({ address: "name.bso" })` or
`createCommunity({ name, publicKey })`. A community asked for by key alone never migrates on the name its
record claims. The name in its
record is a claim that anyone can publish, so when that name resolves to another key the claim is contradicted
and `nameResolved` is `false`, like any other name that does not point at the key. The community keeps its
key and its record. An application that stored a community by key and wants to follow it across a key
change loads it by name. Issue #605.

The same rule decides which loaders share an updating instance (`pkc._updatingCommunities`). An instance
asked for by key is found under the name its record claims only while that name is proven, meaning
`nameResolved` is `true`. While the verdict is pending or `false`, a caller asking for the name does not
join that instance: it resolves the name itself and loads the key the name points at. Otherwise a record
claiming a name it does not hold would be served to everyone who asks for that name. The cost is that a
caller asking for an honest name before the by-key instance's verdict arrives opens a second updating
instance for the same community.

Two things follow from the name of a by-key community being only a claim:

-   Its own registry lookups go by key alone, and a lookup that carries a name and a key tries them one
    after the other (the key first, unless the caller asked for the name). The name and the key can lead to
    different instances: a key whose record claims a name, and the community the name resolves to.
-   The fetch path caches what a publication needs to reach a community under the community's key, and
    under its name only when the name leads to that key: the name the community was asked for by, or the
    name its record claims once `nameResolved` is `true`. A publication addressed to a name is therefore
    never sent to a key that merely claims it.

-   A caller that asked for `{ name, publicKey }` follows the name. It does not join a by-key instance of
    that key whose record's name is contradicted, since that instance never migrates. It opens an updating
    instance of its own, which resolves the name and migrates. Until that instance has proven its name, the
    key it was given stays in the registry with the instance that was asked for by that key, so callers of
    the key are not carried along by the migration.

Sharing is not isolation. A caller that asked for a key still follows a key migration when it shares an
updating instance with a caller that asked for the name. A caller that asked for `{ name, publicKey }` and
joined a by-key instance while its verdict was still pending stays on it if the verdict then turns `false`.
Both are tracked in issue #450.

`_resolveViaNameResolvers` is what makes the distinction possible. It returns `null` when the resolvers ran and
found no record, and throws `ERR_ALL_NAME_RESOLVERS_FAILED` (with each resolver's error in `details`, keyed by
resolver key) when every resolver that could handle the name errored. Before issue #353 both collapsed into the
same `null`, so neither could be treated as definitive without risking the other. `pkc.resolveAuthorName`
propagates that throw rather than answering `null`, over RPC included.

A name no configured resolver can handle is skipped outright by a synchronous `canResolveName` check rather
than attempted and cached: the verdict would be `undefined` either way, and since `undefined` is also the retry
marker, attempting it would re-run and re-log on every update cycle forever.

Publication validation is a separate question from the verdict, and its policy is unchanged: `checkAuthorIdentity`
refuses any publication whose wire `author.name` it cannot verify against the signer, whatever the reason and
whatever the publication type. What changed is that it now says which of the four things went wrong. See
[challenge-flow.md](challenge-flow.md), "Author identity in excludes, roles and address lists".

## Caching responsibility

**pkc-js owns name-resolution caching. Resolvers should be thin network wrappers.**

-   pkc-js maintains a persistent cache of raw `name → publicKey` resolutions in the `pkcjs_lrustorage_nameResolutions` table of the sqlite file `${dataPath}/lru-storage` (Node) or in localforage (browser). Falls back to in-memory under `noData: true`.
-   Cache entries record `{ publicKey, resolverKey, provider, resolvedAtMs }` and are keyed by `${name}::${resolverKey}::${sha256(provider)}` so that different resolvers or different RPC providers do not collide.
-   Resolvers should NOT implement their own cache. The contract is plug-in simplicity: `canResolve` + `normalize` + `resolve` + nothing else mandatory. A resolver implementation that just hits the network on every call is a fully valid implementation; pkc-js calls it sparingly.

### Per-call freshness control

Callers control cache freshness via an optional `cache` parameter on `resolveAuthorNameIfNeeded` and `resolveCommunityNameIfNeeded`, modeled on HTTP `Cache-Control: max-age` (seconds):

```typescript
type NameResolveCacheOptions = {
    maxAge?: number; // seconds. undefined = use cache freely; 0 = bypass; N = use if entry younger than N
};
```

Defaults applied at each call site:

| Call site                                    | `maxAge`     |
| -------------------------------------------- | ------------ |
| Mod role check (incoming moderation actions) | `0`          |
| Incoming publication validation              | `1800` (30m) |
| Admin role assignment                        | `0`          |
| Admin domain edit verification               | `600` (10m)  |
| Subscribe-by-domain (initial fetch)          | `3600` (1h)  |
| Background community drift detection         | `3600`       |
| Background author display-name resolution    | `3600`       |

### Negative caching

There are two caches and they hold different things. The **persistent** cache stores only successful resolutions; failures are not persisted, so the next caller retries. The **in-memory verification cache** (`PKC._memCaches.nameResolvedCache`) caches `(name + signaturePublicKey) → boolean` for sync hot-path lookups by `Comment._setAuthorNameResolvedFromCache` and friends. It stores `false` only where the table above says `false`, which means only when a resolver answered, and leaves the entry unset whenever no answer was obtained so the next pass retries.

**How long a verdict lasts.** A verdict in the in-memory cache is terminal while it lives: `resolveAuthorNamesInBackground` skips any entry that is already a boolean, so expiry is the only thing that ever causes a re-resolve. Both verdicts therefore carry a ttl, and they are deliberately different:

| Verdict | Lives for                          | Why                                                                                                                                                                                                                                            |
| ------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true`  | `NAME_RESOLVED_TRUE_TTL_MS` (1h)   | Backed by a record in the persistent cache, whose own `maxAge: 3600` this matches. Re-deriving it costs a disk read, not a network resolve. Bounded so a domain transferred away stops reading as verified.                                    |
| `false` | `NAME_RESOLVED_FALSE_TTL_MS` (60s) | An accusation with nothing behind it: the persistent cache holds successes only. The states that produce one (no record yet, a record that is not a key) are what a correctly owned domain looks like while its owner is still configuring it. |

A verdict only lapses in practice if whatever holds it asks again, so no consumer of that cache gates the asking on the field it holds: the community page sweep, `Comment._resolveAuthorNamesInBackground` and the crosspost chain collector queue every domain author they see, and the cache decides. Asking is free while a verdict stands, because `resolveAuthorNamesInBackground` skips every entry the cache still holds. Gating on the instance field would defeat the `true` window in particular: a live `Comment` keeps its author for life, so a lapsed `true` would still sit in the very field a gate reads, and a domain transferred away would read as verified for as long as that object lived. A comment also needs something to do the asking: its author is classified once, when its CommentIpfs loads, so the per-cycle tick lives in `handleUpdateEventFromCommunity` (post) and `handleUpdateEventFromPostToFetchReplyCommentUpdate` (reply), matching the cadence the community's page sweep already runs at.

`community.nameResolved` is not in that cache, it lives on the instance, but it follows the same rule. `_resolveNameInBackground` re-resolves a `false` verdict rather than treating it as settled, and the call sites gate on `nameResolved !== true` rather than "not yet a boolean". Everything that bounds the retry lives inside `_resolveNameInBackground` rather than at the gates, because one of its four call sites has no gate of its own and the update loop can turn over once per second on the kubo-RPC path: a floor of `NAME_RESOLVED_FALSE_TTL_MS` on re-resolving a `false`, an in-flight guard so a slow resolver collects one attempt rather than one per cycle, and the `canResolveName` skip above.

**An attempt that learned nothing is paced too.** The two bounds above cover a verdict and a resolve that has not answered; neither covers the outage this is all about. Every resolver erroring records no verdict, so the `false` floor has nothing to measure from, and a resolver that fails fast (an `ECONNREFUSED`) settles long before the next caller arrives, so the in-flight guard is already released. The verdict stays `undefined`, which is also the marker that invites a retry, so an outage meant one resolve per fetch cycle for as long as it lasted. `NAME_RESOLVE_FAILED_RETRY_FLOOR_MS` (10s) paces it on both sides: the community side stamps `_nameResolveFailedAtMs` and clears it as soon as any answer arrives, and the author side records the cacheKey in `PKC._memCaches.nameResolveFailedCache`, whose entries expire on their own. It is much shorter than the `false` window because it holds no verdict: nothing was learned, and the outage may already be over.

The author side needs the in-flight guard for the same reason the community side does, and it lives on the PKC (`_authorNameResolvesInFlight`) rather than on a clients manager, because the callers that overlap do not share one: a community's page sweep and an updating `Comment` resolve the same author on the same community update.

All three constants live in `src/constants.ts` and are mirrored as per-instance `PKC` fields, `_nameResolvedTrueTtlMs`, `_nameResolvedFalseTtlMs` and `_nameResolveFailedRetryFloorMs`, so a test can shorten one without leaking the change into the other suites sharing the worker. A test that drives a `true` lapsing also has to age the persistent record that backs it, since the re-resolve reads that record first with `maxAge: 3600`; in production the two windows match and expire together.

## RPC-Side Resolution

Name resolution happens on the **RPC server**, not the RPC client. This means:

-   **RPC servers** must have `nameResolvers` configured (e.g., `@bitsocial/bso-resolver`) to resolve domain names like `memes.bso`.
-   **RPC clients** do **not** need `nameResolvers`. They pass domain names directly to the server via `communityUpdateSubscribe`, `createCommunity`, etc., and the server resolves them using its own resolvers.
-   This keeps browser and mobile clients lightweight, no web3 dependencies needed on the client side.

If an RPC server has no resolvers configured, any request with a domain name will fail with `ERR_NO_RESOLVER_FOR_NAME`.

## A community's identity in its comments

Every publication carries the community it was signed for: `communityPublicKey` (required; publish validation rejects
any other key) and `communityName` (required when the community has a name, `ERR_PUBLICATION_MISSING_COMMUNITY_NAME`;
it must equal the community's address, exactly). Both fields are signed, so they never change once a comment is
stored, even when the owner later changes the community's name. The page rule below compares the name the same way,
as an exact string.

A name is part of the community's identity. Which stored comments a community still publishes is decided by the
**community identity rule** (issue [#401](https://github.com/pkcprotocol/pkc-js/issues/401)), which is exactly what
client page verification (`verifyPageComment`) accepts, so a community never publishes a comment clients reject and never
hides one they accept:

-   **The community has a name `C`:** a comment whose `communityName` is set must carry exactly `C`.
    A comment without a name passes, and its key is not checked (clients tolerate a rotated key on a named community).
-   **The community has no name:** a comment whose `communityPublicKey` is set must carry the community's key. A
    comment without a key passes (migrated pre-v37 domain rows have none). The name is not checked.

The rule is always on, not a page sort option (it replaced `excludeCommentsWithDifferentCommunityAddress`). It applies
to every page, to `replyCount`, `childCount` and `lastReplyTimestamp`, to the stats and to the first-comment lookup, so
the counts always match the pages (`_communityIdentityClause` in `db-handler.ts`, `createCommunityIdentityRowFilter`
in `src/pages/page-sort-scoring.ts`).

What happens to comments published before an address change:

| Address change                    | Comments signed before it  | Published after it                                                                                          |
| --------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| key only → `C` (a name added)     | key, no name               | yes: they claim no name, and clients accept them ([#413](https://github.com/pkcprotocol/pkc-js/issues/413)) |
| `a.eth` → `a.bso`                 | named `a.eth`              | **no**, `a.eth` is a different name ([#636](https://github.com/pkcprotocol/pkc-js/issues/636)); see below   |
| `N` → `M` (a different name)      | named `N`                  | **no**, they belong to the identity `N`                                                                     |
| `N` → `M`                         | key, no name               | yes                                                                                                         |
| `N` → key only (the name dropped) | named `N`                  | yes: a community without a name does not check names, so clients still accept them                          |
| `N` → key only                    | pre-v37, named `N`, no key | yes                                                                                                         |
| `N` → `M` → `N` (renamed back)    | named `N`                  | yes again, the rule is evaluated against the current name at every page build                               |

### Changing a community's name

A local community's address is its name when it has one, else its identity key (the anchor's key on a delegated
community), so changing the name and changing the address are one operation. `edit({ name })` and `edit({ address })`
both move the community's DB file, its row in the communities registry and its MFS `postUpdates` folder to the new address, and from the next
page build the identity rule above filters by the new name:

| Edit                                                               | Result                                                |
| ------------------------------------------------------------------ | ----------------------------------------------------- |
| `edit({ name: "m.bso" })` or `edit({ address: "m.bso" })`          | name and address become `m.bso`                       |
| `edit({ name: undefined })` or `edit({ address: <identity key> })` | the name is dropped, the address becomes the key      |
| `edit({ name: "m.bso", address: "m.bso" })`                        | accepted, same as either alone                        |
| `edit({ name: "m.bso", address: "n.bso" })`                        | throws `ERR_COMMUNITY_EDIT_NAME_AND_ADDRESS_MISMATCH` |
| `edit({ name: undefined, address: "m.bso" })`                      | throws `ERR_COMMUNITY_EDIT_NAME_AND_ADDRESS_MISMATCH` |

The mismatch is rejected before anything is changed, so no other field of that edit is applied either: which of the two
the owner meant is not pkc-js's guess. Before issue [#430](https://github.com/pkcprotocol/pkc-js/issues/430),
`edit({ name })` changed only `community.name` and left the address, DB and lock on the old name. The pages then kept
the comments signed with the old name, the community's own pre-publish check rejected every new record
(`ERR_LOCAL_COMMUNITY_PRODUCED_INVALID_SIGNATURE`), and the renamed record was never published.

A rename moves the postUpdates folder and then the DB file. When the DB file can't be renamed, the move is undone,
whether the community was started or not: the partial DB file at the new address is removed, the postUpdates folder is
moved back, and a started community is restarted under its old address. `edit()` rejects with
`ERR_FAILED_TO_RENAME_COMMUNITY_DB`, whose `details` carry the rename's own error (`error`, `errorMessage`,
`errorCode`), both DB paths, and what could not be undone: `partialDbCopyRemoved` (with `partialDbCopyPath` when the
file is left, which on Windows happens if it stays busy for 10s) and `postUpdatesFolderMovedBack`. A partial file that
is left behind is not deleted later on its own, because a later attempt that succeeds puts the community's real DB at
that path; that attempt overwrites the leftover.

Readers that loaded the community by its old name do not follow a rename. They keep fetching the same IPNS key, but
the next record claims a different name than the one they asked for, so they refuse it (see "A remote community's
name follows its record" below). They have to load the community again by the new name or by its public key. A name
is part of the community's identity, so this is intended. Readers that loaded it by its public key do follow it.

An owner can also rename the community with a `CommunityEdit` publication over pubsub (`name` or `address`, owner-only).
It goes through the same `edit()`, so it is the same address move. An RPC server keeps a renamed community filed under
its new address whichever way it was renamed, so lookups by the new name, a reconnecting client and auto-start on the
next boot all find it.

A publication created with only a community's key (`createComment({ communityAddress: <key> })`) is signed again at
`publish()` with the name of the community record it loaded, so pkc-js never sends a publication without the name to a
community that has one. Its `signature` therefore changes between `createX` and `publish()` in that case.

### A remote community's name follows its record

Before the first record loads, a remote community's `name` is the name it was loaded by (its address when that is a
domain), and undefined when it was loaded by public key. Once a record has loaded, `name` is the name that record
claims, including none: a community that drops its name stops being shown under it. `address` never changes. What
happens to a newer record that drops or changes the name depends on what the loader asked for:

| Loaded by                                             | Newer record without the name, or with a different one                                                                                                                                                                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public key, `{ address: <key> }`                      | Accepted. `name` follows the record, `nameResolved` is cleared because it described the old name, and the old name no longer routes new loaders to this updating instance.                                                                                                          |
| Name, `{ address: "x.bso" }` or `{ name, publicKey }` | Refused. The loader keeps the last record that claimed the name and emits `ERR_COMMUNITY_RECORD_NAME_DOES_NOT_MATCH_REQUESTED_NAME` once per refused record. It stays updating and accepts a later record that claims the name again. `pkc.getCommunity()` rejects with it at once. |

The error is retriable (`details.retriableError: true`) because the record is genuine, only not the community the
caller asked for. Its details carry `requestedName`, `recordName`, `communityPublicKey` and `recordUpdatedAt`. A name
is the same name only as the same string: `x.eth` is not `x.bso`. A publication addressed to a name whose community record no longer
claims it fails `publish()` with the same error.

Loaders by key and by name share one internal updating instance, matched by public key or name. That instance only
checks that the record is signed by the key it resolved, which holds for every loader alike, and each loader checks the
name it asked for when a record is applied to it. So a refusal never stops the shared instance or the other loaders. A
record signed by a different key than the one resolved is still the fatal
`ERR_THE_COMMUNITY_IPNS_RECORD_POINTS_TO_DIFFERENT_ADDRESS_THAN_WE_EXPECTED` for everyone. Over RPC the server's
instance for the subscription does the check, so only that subscription receives the error.

## Names are exact strings

Two names are the same name only when they are the same string. pkc-js knows no TLD and folds no letter case (issue
[#636](https://github.com/pkcprotocol/pkc-js/issues/636)). That holds everywhere a name is compared: identity lists,
the community identity rule for pages, a loader's check of the name a record claims, the tracking of updating and
started communities, name proofs, and the lookup of a local community.

-   **`x.bso` and `x.eth` are different names.** `.bso` was once the protocol's spelling of the ENS name `x.eth` and the
    two were treated as one (issue [#424](https://github.com/pkcprotocol/pkc-js/issues/424)). `.bso` names now live in
    their own registry ([BSIP-13](https://bsips.bitsocial.net/bsip-13)), so the two can have different owners.
-   **No case folding or other normalization is done before a comparison**, because a name that is not in
    normalized form never reaches one: see [A name is valid only in its normalized form](#a-name-is-valid-only-in-its-normalized-form).

### A name is valid only in its normalized form

A naming system normalizes a name before it looks it up. `.bso` names follow
[ENSIP-15](https://docs.ens.domains/ensip/15), which lowercases every script, drops ignored characters such as the
soft hyphen (U+00AD) and maps many others. A resolver that answered for the normalized name would make `bÖt.bso`, and
`bot.bso` written with a soft hyphen, resolve to the record of the normalized spelling, while pkc-js compares names as
exact strings. The owner of a banned name could then point it at a new key, change one character and keep posting
under a name that looks the same (issue [#673](https://github.com/pkcprotocol/pkc-js/issues/673)).

So a name has exactly one valid spelling, and any other is refused. It is never rewritten: `author.name` is signed, and
`address` is never overridden.

-   **The resolver defines the form.** What "normalized" means belongs to the naming system of the TLD, so pkc-js holds
    no normalization of its own. Every name resolver has a required, synchronous `normalize({ name })` that returns the
    one spelling of the name and throws when there is none (a disallowed character). pkc-js only tests
    `normalize(name) === name`, with the resolver whose `canResolve` accepts the name (`src/name-normalization.ts`).
-   **A resolver does not resolve any other spelling.** bso-resolver throws for one, as it does for an unsupported
    TLD. pkc-js reads a throw from `resolve()` as "the resolver failed, ask again later", so it tests the spelling
    before any `resolve()` call, in the one place all resolves go through (`_resolveViaNameResolvers`), and treats a
    failed test as the definitive "no record". The test runs once, with every resolver whose `canResolve` accepts the
    name, and one that rejects the spelling decides it: two resolvers for one TLD built on different Unicode tables
    can then not make the answer depend on their order (BSIP-10).
-   **Where a name is refused, with `normalizedName` in the error details when there is one:**

    | Where                                                                    | Error                                                    |
    | ------------------------------------------------------------------------ | -------------------------------------------------------- |
    | Creating a publication, before signing (`createComment`, `createVote` …) | `ERR_AUTHOR_NAME_NOT_NORMALIZED`                         |
    | `publish()`, on the signed record, before the exchange starts            | `ERR_AUTHOR_NAME_NOT_NORMALIZED`                         |
    | A community receiving a publication, before any resolve                  | `ERR_AUTHOR_NAME_NOT_NORMALIZED` as the rejection reason |
    | Creating, loading or renaming a community                                | `ERR_COMMUNITY_NAME_NOT_NORMALIZED`                      |
    | `roles` keys, `exclude.names`, whitelist and blacklist `addresses`       | See [Identity lists](#identity-lists)                    |

-   **No resolver for the name, no test.** When no configured resolver can resolve a name there is no definition of
    normalized to apply, and this node can not verify the name anyway (the "no resolver for the TLD" rows of the
    `nameResolved` table). An RPC client is always in this position, since it holds no resolvers: it signs whatever was
    typed, and its RPC server refuses the record in `publish()`. So a successful `createComment` on an RPC client does
    not mean the name is fine.
-   **A name in a record that is already published is not a reason to reject the record.** An author in a page whose
    name is not in normalized form keeps its comment, and the name gets `nameResolved: false`: the resolver's answer
    is definite, and the name must never be shown as verified or pending. Names stored before this rule are not purged.
-   **A local community stored under a name that is not in normalized form can not be loaded.** The old check only
    refused an ASCII capital letter, so a node could have named a community with, say, an accented capital or a soft
    hyphen. `createCommunity` now throws `ERR_COMMUNITY_NAME_NOT_NORMALIZED` for it, by its name and by its key (the
    key is mapped to the stored name first), so it can not be renamed after the upgrade either. No such community is
    known to exist, so this was accepted: rename it before upgrading.

### Identity lists

The community owner types names into `exclude.names`, `roles` keys and the whitelist/blacklist challenge `addresses`.
An author's published `author.name` matches such an entry when it is that exact string **and** the published name
resolves, fresh (`cache: { maxAge: 0 }`), to the key that signed the publication. The entry itself is never resolved.
So whoever holds `bot.bso` gains nothing from a `bot.eth` entry.

An entry that is a domain not in normalized form could never match, so it is rejected when the owner saves it:
`ERR_ROLE_ADDRESS_NAME_NOT_NORMALIZED`, `ERR_CHALLENGE_EXCLUDE_NAME_NOT_NORMALIZED` and
`ERR_CHALLENGE_ADDRESS_LIST_NAME_NOT_NORMALIZED` (`parseRolesToEdit` and `parseChallengesToEdit` in
`src/runtime/node/community/local-community/editing.ts`). Only the list in the edit is checked. An entry stored before
this rule is left as it is, matches nobody, and never stops a community from starting. Stored settings are not
rewritten: an owner who listed `mod.eth` for an author who now publishes as `mod.bso` has to respell the entry.

### Comments signed for the `.eth` spelling of a `.bso` community

While `.bso` was an alias, a community named `x.bso` accepted and kept publishing comments signed for `x.eth`. Under
the exact rule such a comment is not a member of `x.bso`, a client rejects every page that carries one, and only its
author could sign it again. The upgrade to DB version 50 therefore purges them, once
(`_purgePublicationsSignedForAnEthName` in `db-handler.ts`): every comment whose signed community name ends in
`.eth` and is not the community's own name, everything under it, and the comment edits and comment moderations signed
that way. Purging the moderations is particular to this migration: every other purge keeps them so that a ban
outlives its comment, so an author ban issued through a moderation signed for the `.eth` name ends here. The purged
comments are unpinned and their blocks are left to the node's next garbage collection; they are not removed from the
blockstore one by one, which costs Kubo about two seconds a block on a node with tens of thousands of pins. This is
the one place pkc-js names a TLD. A comment signed for any other former name is not purged: the community identity rule
hides it, and renaming back shows it again. A client on this version rejects the pages of a community that has not
upgraded yet and still publishes such comments, so communities upgrade before their readers do.

## Invariants

-   `author.address` and `community.address` are **immutable**, never override or fall back to a derived address.
-   `author.address` is never an identity on the community side. Excludes, roles and blacklists match through the signer address or a domain resolved to it (`docs/protocol/challenge-flow.md`, "Author identity in excludes").
-   Use `nameResolved` to indicate whether a domain resolved correctly, do NOT change `address`.
-   An author and a community **cannot share the same domain name**.
-   A domain name is valid only in its **normalized form**, as its name resolver defines it. Any other spelling is refused with `ERR_COMMUNITY_NAME_NOT_NORMALIZED` or `ERR_AUTHOR_NAME_NOT_NORMALIZED`, and never rewritten (issues [#447](https://github.com/pkcprotocol/pkc-js/issues/447), [#673](https://github.com/pkcprotocol/pkc-js/issues/673)). So one name is never spelled two ways on the wire. See [A name is valid only in its normalized form](#a-name-is-valid-only-in-its-normalized-form).
-   `shortAddress` is runtime-only, a truncated `address` for display purposes.

## Key Functions

| Function                           | File                                     | Purpose                                 |
| ---------------------------------- | ---------------------------------------- | --------------------------------------- |
| `getPKCAddressFromPublicKeySync()` | `src/signer/util.ts`                     | Ed25519 public key → IPNS address       |
| `isStringDomain()`                 | `src/domain-util.ts`                     | Check if a string is a domain name      |
| `getAuthorNameFromWire()`          | `src/publications/publication-author.ts` | Extract name from wire author           |
| `getCommunityDomainFromWire()`     | `src/community/community-wire.ts`        | Extract domain from wire community      |
| `buildRuntimeAuthor()`             | `src/publications/publication-author.ts` | Compute `address` from wire + signature |
| `buildRuntimeCommunity()`          | `src/community/community-wire.ts`        | Compute `address` from wire + signature |

## Address Types

| Example       | Type            | Derived From                                 |
| ------------- | --------------- | -------------------------------------------- |
| `12D3KooW...` | IPNS public key | `signature.publicKey` via PeerId             |
| `memes.bso`   | BSO domain      | Resolves to IPNS public key via BSO resolver |

## Common Mistakes

-   Overriding `author.address` when domain resolution fails, use `nameResolved = false` instead.
-   Putting `address` in wire format, it's runtime-only in new code (see `wire-vs-runtime.md`).
-   Assuming all addresses are domains, most are IPNS public keys with no domain.
-   Trying to share a domain between an author and a community, this is not supported.
