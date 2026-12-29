# Protocol Documentation

Concise protocol reference for AI agents and contributors. Each doc covers one domain area.

| Doc | What it covers |
|-----|---------------|
| [comment-lifecycle.md](comment-lifecycle.md) | CommentPubsubMessage → CommentIpfs → CommentUpdate, who signs what, mutability |
| [wire-vs-runtime.md](wire-vs-runtime.md) | What goes on wire (IPFS/pubsub) vs what is computed at runtime |
| [names-and-addresses.md](names-and-addresses.md) | `address = name \|\| publicKey`, domain resolution, immutability |
| [delegated-ipns.md](delegated-ipns.md) | Delegated IPNS chains (anchor → minter → /ipfs), client-side loading & verification |
| [community-architecture.md](community-architecture.md) | Local vs Remote vs RPC variants, state machines |
| [community-lists.md](community-lists.md) | `CommunityList` (formerly "multisub"): immutable CID-addressed curated community lists, wire format, author, publish and load |
| [signing.md](signing.md) | Ed25519 signatures, signedPropertyNames, CBORG encoding |
| [pages.md](pages.md) | Pagination, sort types, ephemeral nature of pages |
| [page-sorts.md](page-sorts.md) | `settings.pages`: choosing and preloading sorts, reserved options, `community.pageSorts`, writing a page sort file or package |
| [crossposts.md](crossposts.md) | `comment.crosspost`, the embedded record, tier-1 vs tier-2 verification, `features.noCrossposts` |
| [author-communities.md](author-communities.md) | Profiles as a community configuration: identity-key address, owner-only posting via challenge excludes, crosspost feed |
| [author-wallet-proofs.md](author-wallet-proofs.md) | `author.wallets` proofs (BSIP-22, issue #566): valid / invalid / unknown, where pkc-js verifies, and where clients and challenges copy a verifier from |
| [challenge-flow.md](challenge-flow.md) | 4-message encrypted challenge exchange |
| [community-queries.md](community-queries.md) | `communityQuery`: reading private community data through the challenge exchange, the answer encrypted to a key made for the query, and the private mod queue (`settings.modQueue.visibility`, `settings.queries.modQueue.roles`, `queries.modQueue.stateId`, encrypted pages, pin leases) |
| [challenge-settings.md](challenge-settings.md) | Private (`settings.challenges`) vs public (`challenges`) boundary, sensitive options |
| [challenge-authoring.md](challenge-authoring.md) | For challenge package authors: core `optionInputs` validation, the `validateChallengeSettings` hook, publication obligations |
| [data-permanence.md](data-permanence.md) | What is permanent (IPFS CIDs) vs ephemeral (regenerated) |
| [db-community-address-migration.md](db-community-address-migration.md) | The pre-rename record format (`subplebbitAddress`, signed `author.address`), its purge in DB v52, and what a reader does with such a record |
| [data-path-migration.md](data-path-migration.md) | Directory layout migration for downstream apps: `.plebbit/` → `.pkc/`, `subplebbits/` → `communities/` |
| [import-performance.md](import-performance.md) | Import/startup cost (issue #120): how to benchmark it, where the time goes, optimization checklist + history |
| [../versioning.md](../versioning.md) | Release policy (every release is a `0.0.x` patch and why), when CI publishes, release notes from PR titles, marking breaking changes, upgrading downstream, leaving `0.0.x` |
| [../reachability.md](../reachability.md) | `ERR_COMMUNITY_UNREACHABLE_FROM_THIS_CLIENT` (issue #377): per-provider reachability verdicts, why NAT-hosted unseeded communities fail from libp2p-js clients, the fixes; what a seeder must announce to be browser-dialable (`/tls/ws` on 443 behind a trusted certificate, WebTransport with certhashes on UDP 443 and 4001, issue #475) and the manual probe that verifies it |

## External specs

| Spec | Why it matters here |
|------|---------------------|
| [IPFS path-gateway spec](https://specs.ipfs.tech/http-gateways/path-gateway/) | The contract our ipfs-gateway transport polls against. The parts the code uses: `ETag` format and `If-None-Match`/304 revalidation, `Cache-Control: max-age` = remaining IPNS record TTL, and `?format=ipns-record` for fetching the verifiable IPNS record itself. Read before touching the gateway fetch path in `src/clients/base-client-manager.ts` or the gateway branch of `src/community/community-client-manager.ts`. |
