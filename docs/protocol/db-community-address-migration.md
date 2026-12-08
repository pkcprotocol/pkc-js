# The pre-rename record format and its purge

## The old format

Before the community rename, a publication named its community with one signed field, `subplebbitAddress` (a key or a domain), and its author with a signed `author.address`. The current format signs `communityPublicKey` with an optional `communityName`, and a named author signs `author.name`. See [wire-vs-runtime.md](./wire-vs-runtime.md).

DB version 37 moved the `subplebbitAddress` column of `comments`, `commentEdits` and `commentModerations` into `communityPublicKey` (a key) or `communityName` (a domain, leaving `communityPublicKey` NULL), and kept the signed value in `extraProps.subplebbitAddress` so the record's CID could still be rebuilt. The signed `author.address` stayed in the `author` column.

## DB version 52: the records are purged (issue #669)

Nothing reads the old format any more, so the migration to v52 removes what is left of it, once:

- A row of `comments`, `commentEdits` or `commentModerations` is in the old format when it has `extraProps.subplebbitAddress` or an `address` in its `author` column. Either one is enough.
- An old-format comment is purged with everything under it, whatever format its replies are in, together with the votes, edits, aliases and stored updates of those comments. An old-format reply under a comment in the current format takes only its own replies with it.
- A comment whose crosspost embeds an old-format record, at any depth, is purged the same way: no reader can verify it either.
- Every old-format comment edit and comment moderation is deleted, whether or not its comment stays. A removal, pin or author ban issued through an old-format moderation ends here.
- Every moderation whose comment is no longer stored is deleted, the purge moderations included, unless it carries `commentModeration.author` (a ban or an author flair), which applies to all of the author's comments. This runs after every step of the migration that deletes comments, the signature sweeps included. It is a cleanup of what had piled up, not a rule: a later purge keeps its moderations as before.
- A surviving comment keeps a `previousCid` that points at a purged comment. The field is signed.
- The purged comments and their reply pages are unpinned, and a purged post's CommentUpdate file is removed from postUpdates. The migration queues this in the community's stored state before it changes anything, and the first publish cycle after the upgrade does it.

The votes table keeps no signed form, so a vote has no format: it goes only with its comment.

A database below version 37 is refused at start. It has to be opened once with pkc-js 0.0.171, which still migrates it, before upgrading further.

## What a reader does with an old-format record

It is invalid, with no special case:

- `communityPublicKey` is required on a CommentIpfs, and `subplebbitAddress` is a reserved field of a comment and of a comment edit.
- `address` is a reserved field of `author`, in a CommentIpfs as in a publication.
- An author edit embedded in a CommentUpdate (`commentUpdate.edit`) is checked against the same reserved fields a community applies to an incoming edit, `subplebbitAddress` and `author.address` included (`ERR_COMMENT_UPDATE_EDIT_INCLUDES_RESERVED_FIELD`).
- `address` is a reserved field of a community record, which names itself with `name` only.

One invalid comment rejects the page that carries it, and a page preloaded in a community record rejects the record. A community still on a version from before this change that serves old-format comments cannot be loaded by a current client.

## What still accepts the old names

Only inputs, never records:

- A domain passed as `author.address` to a create function is signed as `author.name`.
- `communityEdit` accepts `address` as an alias of `name`.

`subplebbitAddress` and `raw.subplebbitIpfs` are refused as inputs, on every path including a serialized local community and the RPC client, with an error that names the field to use (`ERR_CREATE_OPTIONS_USE_REMOVED_SUBPLEBBIT_ADDRESS`, `ERR_CREATE_COMMUNITY_OPTIONS_USE_REMOVED_RAW_SUBPLEBBIT_IPFS`). A community rejects an incoming publication that carries `subplebbitAddress`, `communityAddress` or `author.address`.
