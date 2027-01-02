# Community Queries and the Private Mod Queue

## Summary

A `communityQuery` is a publication that reads private community data (issue #717). It travels through the normal challenge exchange, so the community knows who is asking from the signature and its roles, and it stores nothing. The community answers inside the `CHALLENGEVERIFICATION`, encrypted to a key the client made for that one query.

The first and only query is `modQueue`. It lets a community keep its mod queue private: what is waiting for approval is not published in the record, and a role holder reads it by asking.

Spec: [bitsocialnet/BSIPs#97](https://github.com/bitsocialnet/BSIPs/issues/97).

## Why

Comments held by a challenge with `pendingApproval: true` used to be published in `community.modQueue`, signed and in plaintext. Those are the comments most likely to break the rules, so the hold did not hold: any client could render the queue as an unmoderated feed. It also blocked user reports (issue #22), which are replies routed to the mod queue and must not be public.

## The publication

```ts
const query = await pkc.createCommunityQuery({
    communityAddress,
    signer, // a key with a role at the community
    query: { name: "modQueue" }
});
await query.publish();
// once "challengeverification" arrived with challengeSuccess: true
const modQueue = query.result; // a ModQueuePages, like community.modQueue
// an empty queue has no page
if (modQueue.pageCids.pendingApproval) {
    const page = await modQueue.getPage({ cid: modQueue.pageCids.pendingApproval });
}
```

Wire form, inside the encrypted `CHALLENGEREQUEST` next to the usual publication fields:

```json
{ "communityQuery": { "query": { "name": "modQueue" }, "encryption": { "type": "ed25519-aes-gcm", "publicKey": "<32 bytes, base64>" }, "communityPublicKey": "...", "timestamp": 0, "protocolVersion": "...", "signature": {} } }
```

| Rule | Detail |
|---|---|
| One query per publication | `query` is `{ name, options? }`. A client that needs two things publishes two queries. This keeps one type per field, needs no rule for duplicates or partial answers, and lets a community challenge or rate-limit by query name later |
| `options` is absent when a query takes none | Empty objects are stripped from every record before it is signed (`removeNullUndefinedEmptyObjectsValuesRecursively`), so `options: {}` is sent as no `options`. `name` keeps `query` from ever being empty. `modQueue` takes no options |
| A key per query | `encryption` is `{ type, publicKey }`, the shape of a community record's `encryption`. `createCommunityQuery` makes a new ed25519 key pair for every query (`newCommunityQueryEncryption`), signs the public half into the query and keeps the private half on the instance (`_encryptionPrivateKey`): not in `toJSON`, never sent to an RPC server. A user cannot pass `encryption`. A query without it fails the schema, and a `type` other than `ed25519-aes-gcm` is refused with `ERR_COMMUNITY_QUERY_ENCRYPTION_TYPE_IS_NOT_SUPPORTED` |
| Named queries only | There are no field paths. Each name is defined here and has a fixed meaning |
| Strict | An unknown name, or one the signer has no role for, is refused. The `reason` ends with `: <queryName>` (`ERR_COMMUNITY_QUERY_NAME_IS_NOT_SUPPORTED`, `ERR_COMMUNITY_QUERY_ATTEMPTED_WITHOUT_AN_ALLOWED_ROLE`) |
| Refused before challenges | The check is in `checkPublicationValidity`, so a stranger costs the community one decrypt and one signature check |
| Checked again before answering | `answerCommunityQuery` repeats the role check, inside the queue that answers one query at a time (`PrivateModQueue.answer`): when the query's turn comes, and once more when the pages are there, right before they are handed out. An interactive challenge can hold the exchange open for minutes, and the answer then waits for the queries before it and for Kubo; a role removed in that time must not be answered. An edit does not end an exchange that already has its verdict, so nothing else would stop it |
| Challenges apply | Like every publication. `exclude.publicationType.communityQuery` excuses queries from a challenge |
| Nothing is stored | No table. A query is single use like every publication, and pkc-js does not poll |

## The answer

`encrypted` of the verification decrypts, with the pubsub key of the exchange, to:

```json
{ "queryResult": { "ciphertext": "...", "iv": "...", "tag": "...", "type": "ed25519-aes-gcm" } }
```

`queryResult` is a second envelope (bytes as base64, because it sits inside JSON). The community encrypts it with its own key to `communityQuery.encryption.publicKey`, so only the instance that made that key opens it. This is what keeps an RPC server out: the server runs the exchange with its own pubsub key and decrypts the outer layer, and forwards the inner envelope unread. An instance without the private half (`createCommunityQuery(signedMessage)`, which is what the RPC server builds, or one recreated from JSON) leaves `result` unset and does not fail.

Who the answer is from: a client that runs the exchange itself verifies the `CHALLENGEVERIFICATION` against the key of the community record it loaded and verified (`encryption.publicKey`, see `Publication._communityChallengeMsgSignerAddress`), like any verification. For a delegated community that key is the node's, not the community's address, so the answer is not compared with `communityPublicKey`. A client of an RPC server holds no record and checks nothing: the server sees the query's key and could answer in the community's place, as it could serve a made up community, page or comment. That is the trust an RPC client places in its server for everything it reads.

Why a key per query and not the key that signed it:

- **No replay.** Behind an RPC server the client checks nothing about the exchange, and the server picks the `challengeRequestId`. With a fixed key, a server could hand back the answer to an earlier query and it would decrypt. An answer to an earlier query was encrypted to a key that no longer exists.
- **Old answers stay closed.** The private half is dropped with the instance, so a moderator's key stolen later opens no recorded answer. The community's key still would, as for every challenge exchange.
- **A signer only signs.** The key that signed the query says who is asking and decrypts nothing.

The client decrypts it with the private half of the query's key and the public key that signed the verification, which is the community's. It decrypts to the result of the query that was asked. For `modQueue`:

```json
{ "stateId": "p7Xq2mE4vT9sKc1LhR8dZw", "pageCids": { "pendingApproval": "Qm..." }, "key": "<32 bytes, base64>" }
```

For an empty queue the result is `{ "stateId": "..." }` only: no `pageCids` and no `key`, the way a record has no `modQueue` while a public queue is empty. `query.result.pageCids` is `{}` then.

## The private mod queue

### Settings and record

| Where | Field | Meaning |
|---|---|---|
| Owner, private | `settings.modQueue.visibility` | `"private"`: the mod queue is not published and is answered to the `modQueue` query. `"public"`: published in the record as before, and the query is refused. The only thing that decides it |
| Owner, private | `settings.queries.modQueue.roles` | The roles that may ask while the queue is private. Every role (`owner`, `admin`, `moderator`) when omitted. Kept but unused while the queue is public |
| Record, public | `queries.modQueue.roles` | The same list, so a client knows whether its role may ask before sending anything |
| Record, public | `queries.modQueue.stateId` | A random value replaced whenever the queue or its readers change, present also when the queue is empty |

- A community is **either** private or public. `queries.modQueue` in the record means "ask"; its absence means "read `modQueue`".
- **The visibility is always stored.** Creation and every edit that carries `settings` pass them through `settingsWithExplicitModQueueVisibility`, which writes `settings.modQueue.visibility`. Left out, it is `"private"`. The one exception is a community being created with `disablePubsubChallengeExchange`, which cannot answer a query and holds nothing yet: it gets `"public"`. An edit that turns the exchange off and leaves the visibility out is refused, or it would publish what the community holds back. `"private"` together with `disablePubsubChallengeExchange` is refused (`ERR_PRIVATE_MOD_QUEUE_NEEDS_CHALLENGE_EXCHANGE`).
- **New communities are private, existing ones stay public.** The v54 migration writes `visibility: "public"` into the stored settings of a community that predates the setting. `DB_VERSION` was bumped for that alone; no table changed.
- **Reading fails closed.** `modQueueVisibility()` reads settings that lack the field as private, so a code path that drops it never publishes the queue.
- `settings` is replaced wholesale by `community.edit({ settings })`. An edit that does not spread the current settings keeps the queue private (the visibility is written back as `"private"`) and loses `queries.modQueue.roles`, so every role may ask again. Only `modQueue: { visibility: "public" }` publishes the queue.

### `stateId`

A moderator's client watches `queries.modQueue.stateId` in the record it already fetches, and publishes a query only when the value differs from the `stateId` of the last answer it got. Nothing else in the record changes with the queue.

- It is random, not a hash: someone whose own comment is pending cannot confirm a guess about what else is queued.
- It leaks that the queue changed between two record updates, and nothing else.
- The answer carries the `stateId` of the state it describes, because the queue can move between the record a client read and the answer it gets. The client remembers the answer's value, and the record's `stateId` at the time it asked, and asks again only when the record shows neither. Remembering only the answer's value would make it ask on every refresh while the record has not caught up with a newer state the answer named. A page of the last answer that cannot be fetched or decrypted is the exception: the client asks again whatever the record shows.
- A state is identified by the pending comment cids, what the community says about the author of each (`author.community`: a ban, a flair, signed into the comment update next to the comment; not `postScore`, `replyScore` and `lastCommentCid`), `community.roles`, the roles allowed to read and the key that signs comment updates (`community.signer.publicKey`). A change of any of them makes a new state. The author data is there because it is part of the page: a moderator who bans the author of a queued comment changes the page and not the set of comments, and a client asks again only when the `stateId` changes. The scores and the last comment are left out because anyone moves them with a vote on a public comment of that author: a `stateId` that followed them would show the readers of the record that the author has a comment in the queue, and would have the pages encrypted again at every vote. A page shows them as they were when it was built. The key is there because a reader refuses comment updates signed by another key than the one of the record it holds, so pages built under an earlier key must not be kept.

### Pages and key

- Same content as a public mod queue page (`{ comments, nextCid? }`), stored on IPFS as an `encrypted` envelope with bytes as base64 and `type: "aes-256-gcm"`. `nextCid` is the cid of the next encrypted page.
- The key is 32 random bytes per state. It is not derived from `community.encryption` or any stored secret, and is never written to the database.
- Pages are built lazily, on the first query that asks for a state, and every moderator who asks while the state stands gets the same cid and key.
- A page holds at most 700 KiB of the queue (`PRIVATE_MOD_QUEUE_PAGE_PLAINTEXT_BYTES`), every page alike. The client reads a page with `pkc.fetchCid()`, which refuses a file over 1 MiB, and base64 makes the envelope a third larger than its content.
- The client (`PrivateModQueuePages`) fetches the envelope by cid, decrypts it and verifies the page itself, also through an RPC client: the server never has the key, so `getCommunityPage` is not used and did not change. Reading a page resolves no author name: `getPage()` sets `author.nameResolved` only from verdicts this instance already holds, as it does for a public page, and an RPC client holds none of its own. The server's verdicts do not reach a private page, since it never sees one.

### Pins

Nothing stored names an encrypted page, so the usual bookkeeping (a pin is named by a row or the record) does not apply. They are kept on a lease in the `unreferencedPins` table (`DbHandler.holdPinsUntil`):

| Moment | What happens |
|---|---|
| Before a page is pinned | Its row is written with `unpinAfter = now + UNPIN_GRACE_PERIOD_MS`. A crash between the row and the pin leaves a row the flush clears |
| Every publish cycle and every answer | The lease of the current pages is moved forward |
| The state changes, or the queue goes public | The lease is set once more and not renewed: the pages stay for the grace period a superseded page gets (issue #305), then `unpinStaleCids` unpins them |
| `stop()` | It first waits for pages a query is still adding to Kubo (`resetAfterPendingWork`): a page is leased before it is pinned, so a flush in between would take the lease and leave the pin for good. Then the state is dropped and the flush unpins the pages with everything else queued |
| A restart | The key is gone, so the queue gets a new state, key and pages. The old rows run out and are unpinned. No pin is left behind |
| A flush that ignores times (pending purge, issue #336) | It unpins leased pages too. `arePinsStillHeld` notices, and the next query builds the pages again under a new key, with the same `stateId` |
| Any flush while a query's pages are being added to Kubo | It leaves those pages alone (`PrivateModQueue.isBeingAdded`, checked in `unpinStaleCids`). A page is leased before it is pinned, so the flush would find nothing to unpin and drop the lease, and the page would then be pinned with nothing left to unpin it. The rows stay queued, which keeps a pending purge flush armed, so the next pass takes them |

## What stays exposed

- **Key delivery.** The key travels in the verification. Someone who recorded that message, kept the encrypted pages and later obtains the community private key can open that state. Every challenge exchange has this exposure today (issue #472). A moderator's key does not open it: the answer is encrypted to a key made for the query and dropped after it.
- **Size and churn.** The encrypted pages are announced like other content, so a network observer who learns a cid sees its size and how often it changes.
- **The RPC server** learns that a query was made and the cid and size of the pages it fetched.
- **Role holders.** Anyone allowed to read can leak the queue, and a removed moderator keeps what they already downloaded.

## Key Files

| File | Purpose |
|---|---|
| `src/publications/community-query/` | Schemas, types and the `CommunityQuery` class (decrypts `queryResult`) |
| `src/pages/pages.ts` | `PrivateModQueuePages`: fetch, decrypt, verify |
| `src/signer/encryption.ts` | `aes-256-gcm` helpers and envelope encoding |
| `src/runtime/node/community/local-community/community-query.ts` | Answers a validated query |
| `src/runtime/node/community/local-community/private-mod-queue.ts` | State, key, encrypted pages, leases, `settingsWithExplicitModQueueVisibility` |
| `src/runtime/node/community/local-community/publication-validation.ts` | `checkCommunityQueryPublication`, `modQueueQueryRoles` |

## Common Mistakes

- Writing `queries: { modQueue: true }` or a list of queries. A publication carries one `query: { name }`; the keyed `queries` is the community record's list of what can be asked.
- Reading `community.modQueue` on a community whose record has `queries.modQueue`. It is empty by design.
- Treating `settings.queries.modQueue` as the switch. It only names the roles; `settings.modQueue.visibility` is the switch.
- Editing `settings` without spreading the current ones on a community restricted to some roles, which opens the queue to every role (it stays private).
- Storing `challengeVerification.queryResult` to decrypt it later, or recreating a `CommunityQuery` from JSON to read its answer. The key is gone with the instance; keep `query.result`. `query.raw.queryResult` is the answer without the key of the pages (`stateId` and `pageCids`), because `raw` is part of the query's JSON and the pages are public: the key stays on `query.result`, in memory.
- Reusing one `encryption` key for two queries, or passing the signer's key as `encryption`. The key is single use, which is what stops a replayed answer.
- Expecting the node owner to read the queue without a role. The query is authorized by `community.roles`, not by hosting the community.
- Adding a query that returns a field path or anything from `settings.challenges`. Queries are named, each with its own rule for who may ask.
