# Challenge Authoring

For authors of challenge packages: what pkc-js validates on your behalf, what your challenge has to
validate for itself, and where each of those runs.

## The two layers

A community owner's challenge configuration lives in `community.settings.challenges[i]`, a
`CommunityChallengeSetting`. It is checked in two layers before it takes effect.

| Layer | Who runs it | What it catches |
|---|---|---|
| Core `optionInputs` validation | pkc-js, for every challenge | Mechanical mistakes the challenge file's own `optionInputs` already describe |
| `validateChallengeSettings` | Your challenge, optional | Semantic mistakes only your challenge can recognize |

### Layer 1: what core validates for you

Core compares `options` and `publicOptions` against the `optionInputs` your `ChallengeFileFactory`
returned. You write no code for any of this.

| Check | Error code |
|---|---|
| An `options` key that no `optionInputs` entry declares | `ERR_CHALLENGE_OPTION_NOT_DECLARED_IN_OPTION_INPUTS` |
| A missing option whose `optionInputs` entry has `required: true` | `ERR_CHALLENGE_REQUIRED_OPTION_MISSING` |
| A `publicOptions` entry that no `optionInputs` entry declares | `ERR_CHALLENGE_PUBLIC_OPTION_NOT_DECLARED_IN_OPTION_INPUTS` |

An undeclared key can only be a typo. Nothing reads it and nothing publishes it, so it is dead config by
definition, and silently accepting it is how `anwser` instead of `answer` ends up rejecting every author
with no signal to the owner.

`required` means present, nothing more. An option counts as missing only when the key is absent; a key set
to `""` satisfies the check. Whether an empty value is meaningful for your challenge is your business, so
reject one in your `validateChallengeSettings` hook if it is not.

`optionInputs` is optional. A challenge file that declares none makes no promise about which options it
reads, so the two declared-key checks are skipped for it rather than rejecting everything it was given. If
you want core to catch typos for your challenge, declare your options.

### Layer 2: `validateChallengeSettings`

```ts
validateChallengeSettings?: (args: {
    community: ChallengeValidationCommunity;
    challengeIndex: number;
    log: Logger;
}) => void
```

Both types are exported from `@pkcprotocol/pkc-js/challenges`, the arguments as `ValidateChallengeSettingsArgsInput`.
Add the hook to what your `ChallengeFileFactory` returns. Five rules:

-   **Optional.** A challenge with nothing semantic to check omits it. Layer 1 runs regardless.
-   **Sync, and no network.** It runs on every community start and every edit, so an async validator that hit
    a third party would turn that third party's outage into a startup problem and a refused edit. An API key check belongs in your
    `getChallenge()` failure path, where an outage degrades one publish instead of a boot.
-   **Rejection is a throw.** Throw anything, including a plain `new Error("matches is not valid JSON")`. No
    pkc-js import is needed. Core wraps it in a `PKCError` with code
    `ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED`, the original as `cause`, and your message in
    `details.validationError` (the part that survives RPC serialization, so write it for an owner to read).
-   **Your entry is `community.settings.challenges[challengeIndex]`,** the same entry your factory received
    as `challengeSettings`, so a hook defined inside the factory can read it from the closure instead. Neither
    hook takes a `challengeSettings` argument of its own (issue #650). Reject any field in the entry,
    `exclude` included.
-   **You get the community, as the change would leave it.** `community` is the community in the state the
    creation or edit would produce, not the state before it (issue #649), so you can refuse a community your
    challenge cannot work with. For example, a tipping challenge refuses one with `features.pseudonymityMode`,
    where replies are served under an alias key without `author.wallets`. It is the owner's RPC view of the
    community (its public fields plus `settings`, the signer without its private key), as a frozen copy: a
    write to it throws, which counts as a rejection. The public `challenges` array is left out because it is
    derived from the `settings.challenges` being validated, so read `settings.challenges` instead: the whole
    list, every challenge on the community with its options. On start it is the persisted state. A package that reads `community` should declare a pkc-js peer range that includes
    the release that added it, since an older core passes none.

Keep the factory itself cheap and non-throwing. The factory runs on load as well as on edit (start, DB
migration, community creation), so a factory that threw on invalid options would fail community startup
rather than the offending edit, and an owner who persisted a bad config would end up with a community that
will not boot. That separation is the whole reason this hook exists.

## Where validation runs

Your `validateChallengeSettings` is called at exactly three points, once per entry in `settings.challenges`,
and each passes a different `community`:

| When | `community` it receives | On a failure |
|---|---|---|
| Community creation | The new community | `createCommunity()` throws, nothing is written |
| Every `community.edit()`, whatever it changes (an admin's pubsub `communityEdit` included) | The community as the edit would leave it | `edit()` throws, nothing is written |
| Every `community.start()`, including the restart an RPC `setSettings` does | The persisted community | One `error` event per failure; the community still starts |

It is never called per challenge request, and not during a DB migration. Core's layer 1 checks run at the same
three points with the same error codes, so a consumer filtering on the code cares about what is wrong, not
about which path noticed. The table below gives the details, together with what happens when a challenge
cannot be loaded at all.

| Path | Behavior |
|---|---|
| `community.edit()` | Runs on **every** edit, whatever it changes, against the community as the edit would leave it: an edit of `features` can make a challenge unusable as surely as an edit of `settings.challenges`. Rejected before anything is persisted. Failures are collected across every challenge and thrown as one `PKCError` with code `ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED_FOR_CHALLENGES`, whose `details.failures` is `{challengeIndex, challengeName, error}[]`, so an owner editing several challenges learns every failure at once |
| Community creation | Throws the same aggregated error. Nothing is persisted yet, so a throw is safe |
| `community.start()` | Emits one `error` event per invalid challenge, each carrying `{challengeIndex, challengeName, communityAddress}` in `details`. The community still starts, and the errors are re-emitted on every start until the config is fixed |
| `community.start()`, challenge cannot be loaded | Throws `ERR_COMMUNITY_CHALLENGES_FAILED_TO_LOAD` before anything touches the network, whose `details.failures` is `{challengeIndex, challengeName?, path?, error}[]` (each `error` is `ERR_CHALLENGE_NOT_REGISTERED` for a `name` with no registered package, `ERR_FAILED_TO_IMPORT_CHALLENGE_FILE_FACTORY` for a `path` that does not import) and whose `details.availableChallengeNames` lists the names this node can run. The community stays offline until the owner removes the entry or installs the package again |
| Running community, package uninstalled | Keeps running with the previous `community.challenges` record and emits the same `ERR_COMMUNITY_CHALLENGES_FAILED_TO_LOAD` once. Challenge requests fail; the publisher's `reason` names the challenge, while `availableChallengeNames` stays in the owner's `error` details |
| DB migration | Silent. Surfacing config errors in the middle of a schema migration the owner did not initiate is the worst possible moment, and start catches the same problem seconds later |

Because every edit runs the hooks, a persisted config that no longer passes (one that a stricter version of
your challenge now rejects, or one naming a package that is no longer installed) refuses every edit until the
owner fixes that challenge, even an edit of something unrelated such as the title. The error names the
challenge and the reason. An edit of `settings.challenges` that fixes or removes the entry is validated
against the new list, so the owner can always fix things that way. An admin's `communityEdit` over pubsub goes through the
same `edit()`, and a refusal reaches the publisher as a failed challenge verification.

Start never throws over invalid options by design. A config that was persisted before a check existed, or
one that a stricter version of your challenge now rejects, must not take an owner's community down. A
challenge that cannot be loaded at all is different: it can never run, so start refuses to bring the
community online until it is fixed (issue #428).

## Publication obligations

`publicOptions` (see [challenge-settings.md](challenge-settings.md)) lets the **owner** choose which of
your options are written into the published community record. Your hook is where you constrain that
choice, because a hook throw is a veto the owner cannot override.

-   **Forbid publication of a secret.** An option is a secret when publishing it breaks the challenge, not
    merely when it is private. `question.answer` is the only built-in case: published, anyone can pass the
    challenge. Throw if it appears in `publicOptions`.
-   **Require publication when clients need to read it.** A challenge that rejects publications for a reason
    the author cannot see in advance rejects every author. If your challenge only works when a UI can read a
    rule up front, throw when that option is _not_ in `publicOptions`.
-   **Stay silent otherwise.** Most options are private by default but legitimately publishable. A blacklist
    is moderation policy, and publishing it is transparency rather than a leak. That is the owner's call.

Because the hook is optional, these are obligations on you as a package author, not guarantees core can
enforce.

## Time budget

A publisher waits a bounded time for the community to answer. If it has received neither a challenge nor a
verification, it re-sends its request once after 10 seconds and gives up 120 seconds after that. It then
unsubscribes and reports `ERR_PUBSUB_DID_NOT_RECEIVE_RESPONSE_AFTER_PUBLISHING_CHALLENGE_REQUEST`. Pubsub
does not store messages, so a verification published after that point reaches nobody: the community has
accepted the publication and its author believes it failed (issue #362).

An interactive challenge is safe, because sending the challenge itself counts as a response and keeps the
exchange alive while the user answers. An **automatic** challenge is the exposed case. It returns its
result from `getChallenge` and sends nothing until the final verification, so every second it spends is
silence to the publisher.

-   **Finish `getChallenge` in seconds.** The 130 seconds are not yours alone. They also cover pubsub
    delivery, every other challenge in `settings.challenges`, storing the publication, and whatever the
    process is busy with before it reaches the request. A community whose process is under load can spend
    tens of seconds before your code runs.
-   **Put your own deadline on slow work.** If you call a model or a remote service, bound the total time
    inside your challenge and decide what happens on overrun, rather than relying on the publisher's
    patience.
-   **Move slow decisions behind `pendingApproval`.** Accept the comment into the mod queue at once, so the
    author gets a verification and a cid, and let a moderator or a bot approve or remove it at its own
    pace. Edits have no pending state, so they need a verdict inside the budget.

The community logs an error when a `getChallenge` call is still running after 60 seconds
(`SLOW_GET_CHALLENGE_WARNING_MS`). That log is a symptom report, not a limit: the call is not aborted.

An author who hit the deadline can still learn the outcome. Publishing the same signed publication again
is answered with the stored result and its cid instead of a duplicate error, once per signature within a
10-minute window. See "Duplicate and Overlapping Requests" in [challenge-flow.md](challenge-flow.md).

## Deciding who the author is

`getChallenge({ challengeRequestMessage, challengeIndex, challengeAnswer, community, authorIdentityMatcher, log, abortSignal })`.

`getChallenge` takes no `challengeSettings` argument of its own (issue #650). Take your entry from one of two places:

-   **The `challengeSettings` your factory received** (preferred). Core calls the factory again for each entry at the
    start of every challenge request, and an edit replaces `community.settings` rather than changing it, so the
    value the factory captured stays the entry this exchange started with. The built-in challenges do this:
    `getChallenge: (args) => getChallenge({ ...args, challengeSettings })`.
-   **`community.settings.challenges[challengeIndex]`, read once before your first `await`.** `community` is the
    live instance. When your `getChallenge` begins, its list is the one the exchange started with: an edit ends the
    exchange, and core calls no challenge of an exchange that was ended (see the next section). While your
    `getChallenge` waits (an RPC call, a payment lookup) an edit can still replace or reorder the list, and the same
    index then names another challenge's entry, options and secrets included. Never index into it after an `await`.

`validateChallengeSettings` has no such hazard: it is synchronous and its `community` is a frozen copy.

## When the community is edited or stopped during an exchange

A challenge exchange runs on the community it started on. The community ends every exchange it is still deciding (one
whose challenges are running, or that is waiting for the author's answer) when:

-   **An edit is accepted**, whatever it changes: a rename and an admin's CommunityEdit publication included. Each
    author receives a failed challenge verification whose `reason` is `ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE`,
    and can publish again. The new exchange runs on the edited community. An edit that is refused ends nothing.
-   **The community is stopped or deleted.** The `reason` is `ERR_COMMUNITY_STOPPED_DURING_CHALLENGE_EXCHANGE`. `stop()`
    waits a few seconds at most for these verifications to go out before it leaves the challenge topic. A request that
    gets to its exchange once the stop has begun is failed the same way, and none of your challenges is called for it.

An exchange that already has its verdict is not ended: its publication is stored and its verification is published.

What this means for a challenge (issue #656):

-   Core calls no further `getChallenge` or `verify` of an exchange that was ended, and discards what a call that was
    already running returns or throws. Your challenge has to do nothing for that to hold.
-   `abortSignal` is aborted at that moment, with the error as its `reason`. Pass it to slow work so that work stops
    early: `await fetch(url, { signal: abortSignal })`. It is the exchange's signal, so a `verify` can use the one its
    `getChallenge` received.
-   A side effect your challenge already had (a payment taken, a quota counted) is not undone.

`challengeAnswer` is this challenge's own pre-answer: the string the author put under key `String(challengeIndex)` in `challengeRequestMessage.challengeAnswers`, or `undefined` when they sent none for it. Read it instead of indexing `challengeAnswers` yourself. An author who pre-answers only some challenges sends no key for the others, so `undefined` means "ask the author" (return a `challenge`), not "wrong".

The factory, `getChallenge` and `validateChallengeSettings` all receive a `log` (issues #493, #625): a child of
the community's logger from `@pkcprotocol/pkc-logger`, under the challenge's own namespace
(`pkc-js:local-community:challenge:<name>` for the factory and `validateChallengeSettings`,
`pkc-js:local-community:challenge-exchange:<name>` for `getChallenge`). It carries the community's `publicKey`
and this entry's `challengeIndex` (its position in `settings.challenges`, as a string), and for `getChallenge`
also the publication's `signature`. Log through it (`log("...")`, `log.error(...)`, `log.child({ tags: { ... } })`)
so the package's lines land in the instance's buffer and are found by `pkc.getLogs({ tags: { publicKey } })`.

`log` is always passed, so a package needs no logger of its own and no `@pkcprotocol/pkc-logger` dependency. A
package that relies on it requires the pkc-js release that made it required: declare that as a `peerDependencies`
range, because an older core passes no `log` to `validateChallengeSettings` and may pass none at all. Two
callers have no community: the RPC server, when it lists the registered challenges, and an installer calling
`validateChallengeFileFactory(factory, { name, log })`. Both pass a `log` without the `publicKey` and
`challengeIndex` tags. Anything that calls these functions directly, a package's own tests included, must pass
one too.

That buffer is readable by every client of the node's RPC server through `getLogs`, not only by the community's
owner, so do not log secrets from your settings' `options` (API keys, RPC URLs that embed one).

If your challenge decides anything from **who** is publishing (an allow list, a deny list, a role check),
use `authorIdentityMatcher` rather than comparing strings against `author.address`. That field is
`name || signerAddress` built from the unresolved wire name, so it is publisher-controlled: without the
matcher, anyone can set `author.name` to a domain they do not own and match a list keyed on it (issue #267).

```typescript
const outcome = await authorIdentityMatcher.matchesAnyIdentity(["mod.eth", "12D3Koo..."]);
if (outcome.matched) {
    /* one of those really is this signer */
}
```

A key-derived address matches when it equals the address derived from `signature.publicKey`. A domain
matches only when it equals the wire `author.name` **and** resolves to that signer. Keys are compared
first and for free; a domain costs a fresh network resolve, and only if the author actually claims one of
the names you passed.

The outcome is not a boolean. A non-match caused by a domain the community could not verify carries a
`nameFailure` naming which of the four things went wrong, and a challenge that rejects on identity should
pass that reason through instead of its own text, so a moderator locked out by their community's broken
resolver is not told they were removed from the list. `whitelist.ts` is the worked example. A domain that
resolved fine and points at somebody else carries nothing: that is an impostor, not a misconfiguration,
and is owed no explanation.

The field is optional purely so a package written against an older core still type-checks; core always
supplies it. Build your own with `createAuthorIdentityMatcher` only if it is absent. It is scoped to one
challenge request and resolves the author's name at most once, so call it freely. See
[challenge-flow.md](challenge-flow.md) and issues #267, #353 and #354.

## Built-in challenges

| Challenge | What its hook validates |
|---|---|
| `question` | Refuses `answer` in `publicOptions` |
| `publication-match` | `matches` parses as JSON, is an array of `{propertyName, regexp}`, and every `regexp` compiles. No opinion on publication |
| `blacklist`, `whitelist` | Every comma separated `urls` entry parses with `new URL()` and uses `http:` or `https:`, since `fetch` is the only consumer and anything else fails silently forever. Every comma separated `addresses` entry is non-empty |
| `text-math`, `fail` | No hook |

## Upgrade note

Communities carrying config that has been quietly broken all along (a typo'd key, a missing required
option) begin emitting `error` events at boot once these checks ship. That is the intended outcome, but it
looks like a new bug to whoever sees it first.

Issue #650 removed the `challengeSettings` argument from `getChallenge` and `validateChallengeSettings`. A package
whose hooks read it takes the entry from its factory instead:

```ts
function ChallengeFileFactory({ challengeSettings }: { challengeSettings: CommunityChallengeSetting; log: Logger }) {
    return {
        type: "text/plain",
        getChallenge: (args: GetChallengeArgsInput) => getChallenge({ ...args, challengeSettings }),
        validateChallengeSettings: (args: ValidateChallengeSettingsArgsInput) => validate({ ...args, challengeSettings })
    };
}
```

or reads `community.settings.challenges[challengeIndex]` inside the hook.

## Key files

| File | Purpose |
|---|---|
| `src/community/schema.ts` | `ChallengeFileSchema` (where `validateChallengeSettings` is declared), `ChallengeOptionInputSchema`, `CommunityChallengeSettingSchema` |
| `src/runtime/node/community/challenges/validate-challenge-settings.ts` | Both layers, and the aggregation used by the edit and creation paths |
| `src/runtime/node/community/challenges/pkc-js-challenges/` | Built-in challenges and their hooks |
| `src/runtime/node/community/challenges/index.ts` | Runs `getChallenge` and logs the slow-challenge warning (`SLOW_GET_CHALLENGE_WARNING_MS` in `local-community/defaults.ts`) |
| `src/errors.ts` | The `ERR_CHALLENGE_*` codes listed above |
