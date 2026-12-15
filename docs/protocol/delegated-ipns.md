# Delegated IPNS (anchor → minter chains)

This documents pkc-js's **client-side loading** of communities published via a delegated
IPNS chain (see issue #93), and the **minter-side identity split** that lets pkc-js run a delegated
community itself (issue #233, "Publishing a delegated community" below).

> **For now, only a single `anchor → minter` hop is allowed** (`MAX_IPNS_HOPS = 1`). Chains
> longer than one hop are rejected with `ERR_IPNS_MAX_HOPS_EXCEEDED` on every resolution path
> (the P2P paths and the gateway chain walk). (The resolver is written to support N hops, so this
> cap can be raised later.)

## Motivation

A community owner may want their private key to stay offline while an online delegate
(e.g. a public RPC operator) keeps the community's IPNS record fresh — without the delegate
being able to permanently take the community over. This is achieved with two keypairs:

- **`An` / `As`** — the **anchor** keypair. `An` is the public IPNS name (the user-facing
  community identity); `As` is held offline by the owner.
- **`Mn` / `Ms`** — the **minter** keypair. `Mn` is the public IPNS name; `Ms` is held by
  the online delegate.

The records form a chain:

```text
/ipns/An  ──(signed by As, long EOL)──>  /ipns/Mn
/ipns/Mn  ──(re-signed frequently by Ms)────────────────>  /ipfs/<CommunityIpfs cid>
/ipfs/<cid> ── CommunityIpfs JSON, signed by Ms (the minter key)
```

The owner revokes by coming online and re-pointing `An` to a new `Mn'`.

> **Anchor EOL is a liveness cliff, not "infinite".** Every IPNS record carries a validity (EOL),
> and the `ipns` validator **rejects expired records** (`RecordExpiredError`) on every path. The
> anchor record is therefore not infinitely valid: it must be published with a long EOL and
> **re-published by the offline owner before that EOL lapses**. If the anchor record expires while
> `As` is offline, loading fails everywhere — over a gateway it surfaces as the non-retriable
> `ERR_GATEWAY_IPNS_RECORD_CHAIN_INVALID` with `reason: "IPNS record has expired …"` (distinct from
> the forged/tampered reason). Choose the anchor EOL with this re-publish obligation in mind.
>
> pkc-js signs anchor records with one shared constant, `ANCHOR_IPNS_RECORD_LIFETIME_MS` (~100 years),
> so an anchor's liveness never depends on which call site signed it. The owner is offline by design,
> so the horizon is long enough that in practice only a rotation brings them back.

## What this means for identity & verification

- **Identity stays the anchor.** `community.address` and `community.publicKey` are the
  anchor `An` (or its domain). Per [names-and-addresses.md](names-and-addresses.md) the
  address is immutable, so this is **new-community-only** — existing communities cannot
  migrate.
- **The record declares its anchor (#257).** A delegated `CommunityIpfs` carries a **signed**
  `anchor: { publicKey }` field (the B58 IPNS name, same representation as `community.publicKey`).
  The claim is what lets a reader who reached the record through the minter — or any non-anchor
  hop — recover the true identity: `community.publicKey = record.anchor?.publicKey ?? ipnsHops[0]`.
  A **chain-loaded** record (more than one hop walked) must claim the chain's anchor, or the record
  is invalid (`ERR_COMMUNITY_RECORD_ANCHOR_CLAIM_DOES_NOT_MATCH_CHAIN_ANCHOR`). A non-delegated
  record carries no claim.
- **A claim is never trusted, it is proven (#261).** A **single-hop** load (a reader addressing the
  minter directly) walks no chain that could contradict the claim, so before the record is verified
  the claimed anchor is resolved and its own chain must end at the key that signed the record —
  otherwise the record is rejected with `ERR_COMMUNITY_RECORD_ANCHOR_CLAIM_IS_NOT_ENDORSED` (a
  non-retriable error: the instance emits `error`, adopts nothing, and caches nothing). Without this,
  any minter could serve its own content under a well-known community's identity simply by naming its
  anchor. What is proven is the `An → Mn` delegation, not a CID, so an honest claim cannot fail
  because the minter published a newer record mid-check. The proof runs over whichever transport
  served the record (kubo/helia or the same untrusted gateway), and on success its chain replaces the
  single-hop one, so the instance reports `ipnsHops = [An, Mn]` from the very first update.
- **Content is signed by the terminal (minter) key.** `CommunityIpfs.signature.publicKey`
  derives to `Mn`, **not** `An`. The `An → Mn` binding is established by the
  cryptographically-verified IPNS record chain, not by the content signature; the record's anchor
  claim states the binding, the chain proves it.
- A **non-delegated** community is just the degenerate single-hop case: the chain is
  `[An]`, the terminal equals the anchor, and the content is signed by `An`. All the logic
  below collapses to the original behaviour, so nothing changes for normal communities.

## How loading works

`BaseClientsManager.resolveIpnsToCidP2P` resolves **one hop at a time** with
`recursive: false` and returns `{ cid, ipnsHops }`, where `ipnsHops` is the ordered chain
of IPNS names traversed (`ipnsHops[0]` = anchor, `ipnsHops.at(-1)` = terminal). We resolve
hop-by-hop rather than letting the resolver recurse because kubo's recursive resolve only
yields the final `/ipfs/` CID and hides the intermediate names — we need the terminal name
to verify the content signature, and resolving each hop keeps per-record signature
verification. A normal community resolves in a single hop, so this costs exactly one lookup
in the common case. A hop cap (`MAX_IPNS_HOPS = 1`) bounds the chain: **for now only a single
`anchor → minter` delegation is followed**, so a normal community resolves in zero hops and a
delegated community in exactly one. A longer chain is rejected with `ERR_IPNS_MAX_HOPS_EXCEEDED`
on every path — the gateway path walks and validates the chain itself (see "Per resolution path"
below), so the cap is enforced there too.

The resolved chain is stored on the instance as `RemoteCommunity.ipnsHops` (a runtime-only
field; it is never part of the signed wire record). `community.publicKey`/`ipnsName` are
derived from `ipnsHops[0]` (the anchor), and the content signature is verified against
`ipnsHops.at(-1)` (the terminal).

`verifyCommunity` receives the whole chain as `communityIpnsHops`, the same shape and the same
value, because the two ends verify different things and a record cannot tell them apart on its
own:

- **`ipnsHops.at(-1)` (terminal/minter)** must equal `signature.publicKey`. This is the key that
  signed the record.
- **`ipnsHops[0]` (anchor)** is what the comments inside `posts.pages` are checked against, since
  a community labels its content with the key readers address it by, not with the key that
  happens to sign the current record (see `communityPublicKey` in
  [comment-lifecycle.md](comment-lifecycle.md)). Checking pages against the terminal instead
  would reject every comment in a delegated community's own record, including on the publisher's
  pre-publish self-check.

A non-delegated community passes a single-element chain, where anchor and terminal are the same
key, and both checks collapse to the pre-delegation behaviour.

Page comments are additionally checked against the record's **anchor claim** whenever it is present
(#257), regardless of whether the record carries a `name`. For non-delegated records the name-based
check wins over the key check (key-rotation tolerance: old comments legitimately carry a rotated-away
key); a delegated community has no such excuse, because the anchor is precisely the key that stays
stable across minter rotations.

## Domains, the anchor claim, and `nameResolved` (#257)

The governing principle:

> **The record's signed anchor claim defines identity; the domain TXT record is only a routing hint
> we always follow; `nameResolved` reports whether the hint points at the identity.**

A delegated community's domain must point at the **anchor** — the same rule the publisher enforces on
its own domain in `_assertDomainResolvesCorrectly`. What a reader experiences per TXT target
(An = anchor, Mn = minter, X = unrelated key):

| created as | TXT → | end state |
|---|---|---|
| `{address: domain}` | An | chain load, identity An, `nameResolved: true` |
| `{address: domain}` | Mn | loads via Mn, the claim **re-anchors** identity to An, `nameResolved: false` |
| `{address: domain}` | dead key | load error, `nameResolved` stays `undefined` |
| `{publicKey: An, name: domain}` | An | chain load, `nameResolved: true` |
| `{publicKey: An, name: domain}` | Mn | one transient migration error, then the claim re-anchors back to An, `nameResolved: false` |
| `{publicKey: An, name: domain}` | X | genuine key migration to X (data cleared, error emitted) |
| `{publicKey: An, name: domain}` | unresolvable | `nameResolved: false`, identity and record kept |
| `{publicKey: Mn, name: domain}` | Mn | loads via Mn, the claim re-anchors to An, `nameResolved: false` |
| `{publicKey: Mn, name: domain}` | An | migration to An, the claim confirms it, `nameResolved: true` |
| `{address: An}` (raw), record names the domain | Mn | `nameResolved: false`, identity stays An |

Mechanics behind the table:

- **TXT mismatches act immediately.** When background resolution finds the TXT pointing at a key
  other than `community.publicKey`, the key-migration path fires at once (wipe +
  `ERR_COMMUNITY_NAME_RESOLVES_TO_DIFFERENT_PUBLIC_KEY` + refetch via the TXT's key) — unless the
  resolved key is a **non-anchor hop of the community's own loaded chain**, which is a misconfigured
  TXT, not a migration: identity is untouched and `nameResolved` becomes `false`.
  The same holds for a community asked for by key alone, whatever key the TXT names: the name is
  only a claim in its record, so there is no migration (see
  [names-and-addresses.md](names-and-addresses.md), issue #605).
- **The claim self-corrects a wrong turn.** If following the TXT lands a record whose anchor claim
  names the identity the reader already had (or any anchor), the instance re-anchors to the claim —
  after the claim has been proven against the claimed anchor's own chain (#261), so a TXT record
  pointing at a hostile minter cannot hand a reader that minter's content under the claimed identity.
  A re-anchor invalidates any `nameResolved` verdict computed against the previous identity; it is
  re-classified against the claimed one.
- **After a re-anchor, fetches route through the anchor chain.** A reader never stays pinned to the
  hop its TXT happened to name: the anchor is the authoritative pointer, so rotation keeps working
  even while the domain is misconfigured.
- **Publications always label the identity.** `publication.communityPublicKey` is taken from
  `community.publicKey`, which after re-anchoring is the anchor — so a reader behind a
  minter-pointing TXT still publishes publications the community accepts. A publication that does
  arrive labelled with the community's own minter is rejected with the dedicated
  `ERR_PUBLICATION_SIGNED_TO_MINTER_INSTEAD_OF_ANCHOR` (an unrelated key keeps the generic
  `ERR_PUBLICATION_INVALID_COMMUNITY_PUBLIC_KEY`).

### Per resolution path

- **Kubo RPC (node):** `name.resolve(name, { recursive: false })` returns the immediate
  value of each record; we walk the chain. Requires the kubo node to have
  `Ipns.UsePubsub=true` and be subscribed to both topics.
- **Helia (browser/libp2p):** the wrapper resolves a **single** record per call via the
  resolver's routers (not `@helia/ipns`'s recursive `resolve`, which would try to fetch a
  deeper hop's record before its pubsub topic has subscribers and throw `NotFoundError`).
  Each hop warms its own pubsub topic before its record is fetched.
- **IPFS gateways (untrusted, two-tier):** a gateway is not trusted to recurse the chain for us, so
  loading is optimistic and only escalates when delegation is detected.
  - **Tier 1 — always:** a single plain `GET ${gateway}/ipns/<anchor>` fetches the content body. If
    the content is signed by the anchor key itself, the community is **non-delegated** and the
    content signature alone secures the response — done in one request, no chain walk (this is every
    normal community).
  - **Tier 2 — only when the content is signed by a different key** (the hallmark of delegation):
    pkc-js independently follows & **validates** each record of the chain via
    `${gateway}/ipns/<name>?format=ipns-record` (`fetchAndValidateIpnsRecordFromGateway`, using the
    `ipns` package's signature validator), confirms the terminal record's CID matches the served
    body, and confirms the body's signer equals the terminal name. A gateway cannot forge any hop's
    signature, so it cannot substitute a different community. The same `MAX_IPNS_HOPS` cap as the
    P2P paths applies — a chain longer than a single `anchor → minter` hop is rejected with
    `ERR_IPNS_MAX_HOPS_EXCEEDED`. Tier 2 assumes the configured gateways can serve
    `?format=ipns-record` (the raw-record format); delegated loading relies on it. Each raw-record
    response is also size-capped at the IPNS spec's 10 KiB maximum (`MAX_IPNS_RECORD_SIZE`) and read
    with a hard byte ceiling, so an untrusted gateway cannot exhaust memory by streaming an oversized
    body before validation runs.

  Per-hop validation cost is therefore paid **only** for delegated communities; non-delegated
  communities are a single plain GET, untouched. (Per-request, only the requested name's own record
  is returned — no response header carries the traversed chain, so the walk fetches each hop's
  record individually; see [ipfs/kubo#11351](https://github.com/ipfs/kubo/issues/11351).)

## Publishing a delegated community

A `LocalCommunity` can be the minter of a delegated community: it signs with `Ms` while its identity
is `An`. Because a node never resolves itself, it cannot derive that identity — the anchor is supplied
at creation and kept as local state.

```js
// The node generates Mn/Ms itself; As never leaves the owner.
const community = await pkc.createCommunity({ anchor: { publicKey: An } })
community.publicKey // An, what every reader resolves
community.signer.address // Mn, what this node signs and publishes with
```

`anchor.publicKey` is the B58 IPNS name, the same representation `community.publicKey` uses, not the
base64 raw key that `signer.publicKey` and `encryption.publicKey` carry. Passing both `signer` and
`anchor` is an error (`ERR_CAN_NOT_CREATE_A_COMMUNITY_WITH_BOTH_SIGNER_AND_ANCHOR`): which key the
caller supplies is the discriminator between the two regimes.

The anchor is persisted in the community's internal record and replayed into `ipnsHops` as
`[An, Mn]` on every load, so the identity code above (`publicKey` from `ipnsHops[0]`) applies to a
publisher exactly as it does to a reader.

**What moves to the anchor:** `community.publicKey` and `community.address`, the community's data
directory and MFS namespace, publication acceptance (a publisher addresses the community by the
name it resolved, which is `An`), and the `communityPublicKey` stored on content. Content labelling
in particular must be anchor-based, or a minter rotation would leave stored publications naming a key
that no longer publishes the community.

**What stays with the minter:** the record signature, `encryption`, `signer.ipnsKeyName`, the
`pubsubTopic` backfill, and this node's own `ipnsName` / `ipnsPubsubTopic` / routing CID. A publisher
mints under its own key, so unlike a reader it never derives those from `ipnsHops[0]`
(`LocalCommunity` overrides `_updateIpnsPubsubPropsIfNeeded` to enforce this).

**Every minted record carries the signed anchor claim** (#257): `anchor: { publicKey: An }` is a
regular signed `CommunityIpfs` field, picked up automatically from the community's persisted anchor.
A non-delegated community mints no claim.

A non-delegated community is the degenerate case: no anchor, no `ipnsHops`, and every rule above
collapses to `signer.address`.

> **Rotation changes the pubsub topic.** The challenge-exchange `pubsubTopic` is backfilled from the
> minter address, so it moves when the owner re-points `An` at a new `Mn'`. The address does not.
> Client authors must re-resolve the community before publishing rather than trusting a cached topic.

### Setting delegation up

The `An → Mn` record can only be signed by the owner and can only be kept alive by the node, so the one
logical operation is split across the trust boundary into three calls plus a local signing step. The
three calls exist on `LocalCommunity` and are mirrored as RPC methods, so a self-hosted owner talking to
their own daemon needs no service layer. The signing step deliberately is not one of them:
`createAnchorIpnsRecord` is a standalone export on the package entry, because it is the only part of the
flow that runs where `As` is, which is never the node.

**First publish** — the anchor has never been published, so there is no sequence to discover and
`prepareAnchorPublish()` is not called at all. Calling it here would throw
`ERR_UNABLE_TO_DETERMINE_ANCHOR_SEQUENCE`, which is deliberate: see below.

```js
// createAnchorIpnsRecord is on the package entry beside PKC itself, since the signing step runs
// wherever As lives rather than inside pkc-js. CJS: PKC.createAnchorIpnsRecord.
import PKC, { createAnchorIpnsRecord } from "@pkcprotocol/pkc-js"

// 1. the node generates Mn/Ms and keys the community by An. Not resolvable yet: nothing points An anywhere.
const community = await pkc.createCommunity({ anchor: { publicKey: An } })

// 2. signed locally with As, which never leaves the client. Browser-safe. A community's first record
//    signs sequence 0, which is what community.anchorRecordSequence being undefined tells you.
const record = await createAnchorIpnsRecord({ anchorSigner: As, minterIpnsName: community.signer.address, sequence: 0 })

// 3. the node verifies and publishes it, then keeps re-providing it.
await community.publishAnchorRecord(record)
```

**Rotation or re-publish** — an anchor record already exists somewhere, so the owner cannot know which
sequence beats it and asks the node, which is the online party.

```js
// 1. the new host generates its own Mn'/Ms' and keys the community by the SAME An.
const community = await pkc.createCommunity({ anchor: { publicKey: An } })

// 2. ask the node what sequence to sign. Returns a decimal string, so pass it through as-is.
const { nextSequence } = await community.prepareAnchorPublish()

// 3. same signing step, at the sequence the node answered.
const record = await createAnchorIpnsRecord({
    anchorSigner: As,
    minterIpnsName: community.signer.address,
    sequence: nextSequence
})

// 4. the node verifies and publishes it, then keeps re-providing it.
await community.publishAnchorRecord(record)
```

**Sequence discovery is node-side** because the node is the online party. `prepareAnchorPublish` answers
`max(highest sequence this node has accepted, live lookup of /ipns/An) + margin`. No source can lie
upward, since every anchor record that ever existed was signed by `As` and skipped sequences cost
nothing; the only real failure is lying downward, which makes the owner sign a record that loses to its
own predecessor forever. Hence a margin rather than `+1`, and hence it **errors rather than answering 0**
when neither the node nor the network knows a sequence: kubo reports "never existed" and "the routers
failed us" identically, and only the client knows whether its anchor is brand new. An equal sequence is
never emitted either, since with the anchor lifetime the validity tiebreak is also a tie.

**`publishAnchorRecord` verifies three things** before it publishes: the record is signed by this
community's anchor, it points at this node's own minter, and its sequence is strictly greater than the
highest already accepted. The high-water mark lives in its own storage slot, separate from
`LAST_IPNS_RECORD`, which holds the node's own minter record on an independent sequence space.
**Anti-rollback cannot be delegated to kubo**: a `routing.put` of an older record returns success while
kubo silently keeps the newer one, so a node that trusted it would report a publish that never happened.
Because that check is ours, so is its atomicity: publishes are serialized per community address, since
the check reads the high-water mark and the put and its persistence happen several awaits later. Two
concurrent publishes would otherwise both clear the check and the loser's mark could be the one that
lands, re-opening the very rollback the check exists to catch. The lock is in-process only.

**Publishing goes through `routing.put`, never `name.publish`**, which structurally cannot publish bytes
signed by a key the node lacks. The put also subscribes the node to the anchor's ipns-over-pubsub topic,
which is what lets it serve the binding to peers, **and that subscription does not survive a kubo
restart** while the record itself does. A restarted node would therefore hold the record and quietly stop
answering for it, so the re-provide runs at `start()` as well as on the publish loop.

**The node also announces the anchor's topic to the HTTP routers.** Its own `ipnsPubsubTopic` is the
minter's, but a reader resolves the anchor first and looks up the providers of the anchor topic's
routing CID. That CID is block-put, pinned and provided with the node's other topic routing CIDs: at
`start()`, hourly, and when its browser-dialable addresses change. Without it the only announcement was
kubo's pubsub discovery, which advertises a topic when it joins it and again 3 hours later. Kubo retries a
failed advertise after 2 minutes, but pkc-js configures its HTTP routers with `IgnoreErrors: true` so that
one router that is down does not fail the others, and that hides the failure from kubo: a first advertise
that reached no router was not repeated for 3 hours, during which readers could find no provider.

**A delegated community refuses to start until its anchor record is published.** Until then nothing
points the anchor at this minter: readers cannot resolve it and publishers cannot reach it, so starting
would only mint records nobody can find. It is half-created rather than broken, and publishing the record
later completes it with no re-create.

**Rotation and revocation are the same act against a different node**: create on the new daemon, sign
`An → Mn'`, publish. The old minter keeps `Ms` but nothing points at it. Combined with
`exportCommunity` this makes hosting portable, since the address is the anchor and does not change when
the host does.

## Performance

A delegated community's extra `anchor → minter` hop costs on **every** resolution path. On the P2P
paths it adds one sequential IPNS resolution (the resolver walks the chain one hop per network
round-trip). Over a gateway it adds the per-hop `?format=ipns-record` validation fetches (Tier 2
above) on top of the plain GET. Non-delegated communities pay nothing extra on any path — a single
lookup / single plain GET.

Benchmark (`scripts/bench-delegated-ipns.js` — run with the node test server up and after
`npm run build`: `node scripts/bench-delegated-ipns.js`, iterations via `BENCH_IPNS_ITERATIONS`).
It loads the same community record two ways, direct (load the minter name, single hop) vs delegated
(load the anchor name, one extra hop), so the delta isolates the extra hop. Run on the local test
setup with **no DHT** (helia resolves via the local HTTP router, kubo from its own datastore) and
the **same peer serving both keypairs**. Median of 7 runs:

| mechanism             | direct (1-hop) | delegated (2-hop) | delta   | ratio  |
| --------------------- | -------------- | ----------------- | ------- | ------ |
| `remote-kubo-rpc`     | ~3.7 ms        | ~4.4 ms           | ~0.7 ms | ~1.2x  |
| `remote-libp2pjs`     | ~5.3 ms        | ~8.1 ms           | ~2.8 ms | ~1.5x  |
| `remote-ipfs-gateway` | ~3.4 ms        | ~5.7 ms           | ~2.3 ms | ~1.7x  |

In absolute terms the extra hop is cheap here because there is no DHT walk (resolution is served
from a local datastore or HTTP router). The gateway row now reflects the per-hop
`?format=ipns-record` validation fetches a delegated load makes (it used to be ~0 ms when the
gateway's recursion was trusted). If a DHT walk were involved, the per-hop delta would dominate.

> **Optimization (deferred — measure in production first):** the extra hop is cheap in these
> numbers only because the benchmark has no DHT (resolution is served from a local datastore / HTTP
> router), so there is nothing actionable to tune against yet — any optimization now would be
> guessing at a delta we cannot measure. The real cost shows up on the production path, where DHT /
> router / gateway round-trip latency dominates the per-hop delta. The plan is therefore to measure
> delegated vs non-delegated loads in production first, and only then decide whether the candidate
> optimizations are worth implementing:
>
> - **Gateway Tier-2 concurrent validation:** the content signature already reveals the terminal
>   minter name, and the chain is capped at a single hop, so the anchor and minter
>   `?format=ipns-record` fetches can run concurrently (`Promise.all`) instead of strictly
>   hop-by-hop — independent per-record verification is unaffected.
> - **Helia/libp2p concurrent fetch:** warm both topics / fetch both records concurrently rather
>   than strictly hop-by-hop, where the hop cap and per-record verification still allow it.
> - **Anchor → minter binding cache:** the anchor record is stable and long-lived; caching it
>   (honouring its own TTL) lets repeat loads skip the anchor hop on every path.
>
> Tracked alongside issue #93.

## Trust model (summary)

- The delegate fully controls what `/ipns/An` resolves to until the owner rotates —
  unavoidable for any offline-owner design short of threshold signing.
- If `Ms` leaks, an attacker can publish under `Mn` (including a sequence-exhaustion lock)
  until the owner rotates `An` to a new `Mn'`. `As` never touches the network after the
  initial publish.
- **A record's anchor claim is always proven, never trusted** — a chain-loaded record claiming
  anything but the chain's anchor is invalid, and on a **single-hop** load (a reader addressing the
  minter directly, e.g. behind a misconfigured TXT) the claimed anchor is resolved and required to
  delegate to the record's signer before the claim is adopted (#261). A minter claiming an anchor
  that has never delegated to it gets its record rejected outright
  (`ERR_COMMUNITY_RECORD_ANCHOR_CLAIM_IS_NOT_ENDORSED`), so it cannot serve content under another
  community's identity, take over its pubsub topic, or seed the publish cache with its own
  encryption key. Note this is why "one transient record" was never a sufficient answer: the
  freshness gate accepts a later record only when its `updatedAt` is greater, so a forged record
  dated far in the future would otherwise have pinned a reader on it indefinitely.
- pkc-js **never accepts content whose signer is not the terminal of the validated chain**, on
  every resolution path — kubo RPC, helia, and gateways alike. Over a gateway the `An → Mn` binding
  is verified by independently fetching and signature-checking each IPNS record
  (`?format=ipns-record`), so a malicious gateway cannot serve content under a key it controls and
  pass it off as `An`'s resolution. (Content freshness is handled separately by `updatedAt`: a
  record older than the one already held in memory is ignored, so a gateway cannot roll the
  *content* back within a session.)
- **Known limitation — no sequence anti-rollback on the `An → Mn` binding.** The chain walk validates
  each record's signature and EOL but does **not** compare IPNS-record sequence numbers, and nothing
  is persisted across loads. So a malicious gateway can keep serving the *old, validly-signed* anchor
  record (`An → Mn`, long EOL) after the owner has rotated to `An → Mn'`, pinning a victim to the
  revoked minter. The `updatedAt` freshness check does **not** save you here: whoever leaked `Ms`
  keeps minting fresh-`updatedAt` content under `Mn`, so the content always looks current — freshness
  protects content recency, not the binding. Rotation is therefore only reliably enforced against an
  honest gateway/router. The proper fix (persist the last-seen anchor sequence and refuse downgrades)
  is tracked as a follow-up in #118.

## Relevant errors

Chain-walk errors carry `hopRole` (`"anchor"` or `"minter"`) and `hopIndex` in their `details` so a
failure names **which** record was at fault, not just that the chain failed. Both resolution paths —
the P2P resolver (`resolveIpnsToCidP2P`) and the gateway chain walker (`_resolveIpnsChainViaGateway`)
— label failures identically.

- `ERR_IPNS_MAX_HOPS_EXCEEDED` — chain longer than the hop cap (`MAX_IPNS_HOPS`), on the P2P paths
  and the gateway chain walk. `hopRole`/`hopIndex` identify the record that delegated one hop too far.
- `ERR_RESOLVED_IPNS_TO_UNSUPPORTED_VALUE` — a record value that is neither `/ipfs/` nor `/ipns/`.
- `ERR_RESOLVED_IPNS_P2P_TO_UNDEFINED` — a P2P record resolved to no value (e.g. not found).
- `ERR_GATEWAY_IPNS_RECORD_CHAIN_INVALID` — the gateway-served `?format=ipns-record` chain failed to
  validate. The `reason` in `details` distinguishes the cause: bad signature ("forged or tampered
  record"), expired record ("IPNS record has expired …"), oversized record ("exceeds the maximum
  allowed size"), missing record, terminal CID mismatch, or signer ≠ terminal. (All three of the
  codes above are non-retriable.)
- `ERR_THE_COMMUNITY_IPNS_RECORD_POINTS_TO_DIFFERENT_ADDRESS_THAN_WE_EXPECTED` — the content's signer
  matches none of the accepted identities (loaded address, community publicKey/anchor, or the chain's
  terminal/minter). `matchChecks` and `isDelegatedChain` in `details` say which checks failed.

**Forgery-error asymmetry between paths:** only the gateway path emits an explicit forgery error.
Over a gateway pkc-js fetches and signature-checks each record itself, so a forged/tampered record
fails with `ERR_GATEWAY_IPNS_RECORD_CHAIN_INVALID` ("forged or tampered record"). Over P2P (kubo RPC
/ helia) the resolver performs per-record signature validation internally, so a forged/tampered/
unverifiable record surfaces as an opaque resolution failure (`ERR_FAILED_TO_RESOLVE_IPNS_VIA_IPFS_P2P`
or a not-found), **not** an explicit forgery error. Those P2P failures carry a `note` in `details`
explaining the asymmetry.
