*Telegram group for this repo https://t.me/pkc_js*

`pkc-js` is the TypeScript SDK for PKC (Public Key Communities), a serverless, decentralized social protocol built on IPFS, IPNS, and libp2p pubsub. It powers all PKC clients: CLI, Electron desktop, and web.

### Glossary:

- CID: https://docs.ipfs.io/concepts/content-addressing/
- IPNS: https://docs.ipfs.io/concepts/ipns/#example-ipns-setup-with-cli
- IPNS name: hash of a public key, the private key is used by community owners for signing IPNS records, and by authors for signing posts and comments
- Pubsub topic: the string to publish/subscribe to in the pubsub https://github.com/ipfs/js-ipfs/blob/master/docs/core-api/PUBSUB.md#ipfspubsubsubscribetopic-handler-options and https://github.com/libp2p/specs/blob/master/pubsub/gossipsub/gossipsub-v1.0.md#topic-membership
- IPNS record: https://github.com/ipfs/specs/blob/master/IPNS.md#ipns-record
- IPNS signature: https://github.com/ipfs/notes/issues/249
- PKC signature types: https://github.com/pkcprotocol/pkc-js/blob/master/docs/signatures.md
- PKC encryption types: https://github.com/pkcprotocol/pkc-js/blob/master/docs/encryption.md
- Reachability (NAT-hosted communities, `ERR_COMMUNITY_UNREACHABLE_FROM_THIS_CLIENT`): https://github.com/pkcprotocol/pkc-js/blob/master/docs/reachability.md

Note: IPFS files are immutable, fetched by their CID, which is a hash of their content. IPNS records are mutable, fetched by their IPNS name, which is the hash of a public key. The private key's owner can update the content. Always use IPFS files over IPNS records when possible because they are much faster to fetch.

### Schema:

```js
Address: string // a PKC author or community "address" can be a crypto domain like memes.bso, an IPNS name, an ethereum address, etc.
Publication {
  author: Author
  communityPublicKey: string // IPNS public key of the community this publication is directed to
  communityName?: string // optional crypto domain name of the community (e.g. 'memes.bso')
  // note: communityAddress is available as a convenience instance property at runtime, but is not part of the wire format
  timestamp: number // number in seconds
  signature: Signature // sign immutable fields like author, title, content, timestamp to prevent tampering
  protocolVersion: '1.0.0' // semantic version of the protocol https://semver.org/
}
Comment extends Publication /* (IPFS file) */ {
  parentCid?: string // same as postCid for top level comments, undefined for posts
  content?: string
  title?: string
  link?: string
  linkWidth?: number // author can optionally provide dimensions of image/video link which helps UI clients with infinite scrolling feeds
  linkHeight?: number
  linkHtmlTagName?: 'a' | 'img' | 'video' | 'audio' // author can optionally provide the HTML element to use for the link
  spoiler?: boolean
  nsfw?: boolean
  flairs?: Flair[] // arbitrary colored strings added by the author or mods to describe the author or comment
  quotedCids?: string[] // CIDs of comments being quoted/referenced in this reply
  crosspost?: {cid: string, comment: Comment} // this comment IS a repost of the embedded comment, which is stored verbatim so the crossposting community can moderate it independently
  gallery?: GalleryItem[] // several images, videos or audio files, shown after the link card if both are set. Never empty, absent when there is no gallery. A gallery alone counts as content
  postCid?: string // required on replies, helps faster loading post info for reply direct linking, undefined for posts, a post can't know its own CID
  // below are added by community owner, not author
  previousCid?: string // each comment/post is a linked list of other comments/posts with same comment.depth and comment.parentCid, undefined if first comment in list
  depth: number // 0 = post, 1 = top level reply, 2+ = nested reply
  thumbnailUrl?: string // optionally fetched by community owner, some web pages have thumbnail urls in their meta tags https://moz.com/blog/meta-data-templates-123
  thumbnailUrlWidth?: number // community owner can optionally provide dimensions of thumbails which helps UI clients with infinite scrolling feeds
  thumbnailUrlHeight?: number
  pseudonymityMode?: 'per-post' | 'per-reply' | 'per-author' // the community.features.pseudonymityMode this comment was pseudonymized under, undefined if the community had none when it was published
}
GalleryItem { // other props are kept as signed, since a later protocol version may add some
  url: string // 1-2000 chars. The community requires an https url whose path ends in an image, video or audio extension
  htmlTagName: 'img' | 'video' | 'audio' // must match the url's media type, e.g. 'img' for .png and .gif
  width?: number
  height?: number
  alt?: string // the author's text description of the media, as in <img alt>, max 1000 chars
}
Vote extends Publication {
  commentCid: string
  vote: 1 | -1 | 0 // 0 is needed to cancel a vote
}
CommentEdit extends Publication {
  commentCid: string
  content?: string
  deleted?: boolean
  flairs?: Flair[]
  spoiler?: boolean
  nsfw?: boolean
  reason?: string
}
CommentModeration extends Publication {
  commentCid: string
  commentModeration: {
    flairs?: Flair[]
    spoiler?: boolean
    nsfw?: boolean
    pinned?: boolean
    locked?: boolean
    archived?: boolean
    approved?: boolean
    removed?: boolean
    purged?: boolean
    reason?: string
    author?: {
      flairs?: Flair[]
      banExpiresAt?: number // a future timestamp bans the author and marks this comment, a past timestamp lifts the ban and keeps the mark, 0 removes the mark and leaves the ban as it is (see "Banning an author")
    }
  }
}
CommunityEdit extends Publication {
  communityEdit: CreateCommunityOptions
}
CommunityQuery extends Publication /* a read of private community data, nothing is stored. See docs/protocol/community-queries.md */ {
  query: {name: string, options?: object} // one query per publication. The only query is modQueue, which takes no options
  encryption: {type: 'ed25519-aes-gcm', publicKey: string} // the key the community encrypts its answer to. pkc.createCommunityQuery() makes a new one for every query and keeps the private half in memory, so an answer cannot be replayed for another query, and cannot be decrypted once the instance is gone
}
CommentUpdate /* (IPFS file) */ {
  cid: string // cid of the comment, need it in signature to prevent attack
  edit?: AuthorCommentEdit // most recent edit by comment author, commentUpdate.edit.content, commentUpdate.edit.deleted, commentUpdate.edit.flairs override Comment instance props. Validate commentUpdate.edit.signature
  upvoteCount: number
  downvoteCount: number
  replies?: Pages // only preload page 1 sorted by 'best', might preload more later, only provide sorting for posts (not comments) that have 100+ child comments
  replyCount: number // direct and indirect replies; removed, deleted, disapproved and pending replies are not counted, the present replies under them are (docs/protocol/comment-lifecycle.md, "Which Replies Count")
  childCount?: number // the direct replies replyCount counts, does not include indirect replies
  number?: number // sequential comment number assigned by the community
  postNumber?: number // sequential post number assigned by the community
  flairs?: Flair[] // arbitrary colored strings to describe the comment, added by mods, override comment.flairs and comment.edit.flairs (which are added by author)
  spoiler?: boolean
  nsfw?: boolean
  pinned?: boolean
  locked?: boolean
  archived?: boolean
  approved?: boolean // if comment was pending approval and it got approved or disapproved
  removed?: boolean // mod deleted a comment
  reason?: string // reason the mod took a mod action
  authorBanExpiresAt?: number // present only on a comment a mod banned the author from. Rely on its presence only, the value can be a timestamp in the past; for whether the author is banned now read author.community.banExpiresAt (see "Banning an author")
  updatedAt: number // timestamp in seconds the CommentUpdate was updated
  protocolVersion: '1.0.0' // semantic version of the protocol https://semver.org/
  signature: Signature // signature of the CommentUpdate by the community owner to protect against malicious gateway
  author?: { // add commentUpdate.author.community to comment.author.community, override comment.author.flairs with commentUpdate.author.community.flairs if any
    community: CommunityAuthor
  }
  lastReplyTimestamp?: number // the timestamp of the most recent reply that replyCount counts, so removing a reply un-bumps its thread
  lastChildCid?: string // the CID of the most recent direct reply that childCount counts
}
Author {
  address: string // not part of IPFS files, added to `Author` instance as convenience: author.name if there is one, else author.publicKey
  publicKey: string // not part of IPFS files, added to `Author` instance as convenience, derived from the publication's signature.publicKey
  shortAddress: string // not part of IPFS files, added to `Author` instance as convenience. Copy address, if address is a hash, remove hash prefix and trim to 12 first chars
  nameResolved?: boolean // not part of IPFS files, whether author.name resolved to the signing key
  name?: string // author chosen username
  previousCommentCid?: string // linked list of the author's comments
  displayName?: string
  wallets?: {[chainTicker: string]: Wallet}
  avatar?: Nft
  flairs?: Flair[] // (added by author originally, can be overridden by commentUpdate.author.community.flairs)
  community?: CommunityAuthor // (added by CommentUpdate) up to date author properties specific to the community it's in
}
CommunityAuthor {
  banExpiresAt?: number // (added by moderator only) timestamp in seconds of the author's latest ban in the community. It is an author aggregate that appears on the author's comments, not a mark of which comment the ban was for (that is commentUpdate.authorBanExpiresAt). The author is banned while it is in the future
  flairs?: Flair[] // (added by moderator only) for when a mod wants to edit an author's flairs
  postScore: number // total post karma in the community
  replyScore: number // total reply karma in the community
  lastCommentCid: string // last comment by the author in the community, can be used with author.previousCommentCid to get a recent author comment history in all communities
  firstCommentTimestamp: number // timestamp of the first comment by the author in the community, used for account age based challenges
}
Wallet {
  address: string
  timestamp: number // in seconds, allows partial blocking multiple authors using the same wallet
  signature: Signature // type 'eip191', signed over this exact string (BSIP-22: https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-22.md): {"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${author's key address}","walletAddress":"${wallet.address in lowercase}","timestamp":${wallet.timestamp}}
  // ...will add more stuff later, like signer or send/sign or balance
}
Nft {
  chainTicker: string // ticker of the chain, like eth, avax, sol, etc in lowercase
  timestamp: number // in seconds, needed to mitigate multiple users using the same signature
  address: string // address of the NFT contract
  id: string // tokenId or index of the specific NFT used, must be string type, not number
  signature: Signature // proof that author.address owns the nft
  // how to resolve and verify NFT signatures https://github.com/bitsocialnet/evm-contract-challenge/blob/master/docs/nft.md
}
Signature {
  signature: string // data in base64
  publicKey: string // 32 bytes base64 string
  type: 'ed25519' | 'eip191' // multiple versions/types to allow signing with metamask/other wallet or to change the signature fields or algorithm
  signedPropertyNames: string[] // the fields that were signed as part of the signature e.g. ['title', 'content', 'author', etc.] client should require that certain fields be signed or reject the publication, e.g. 'content', 'author', 'timestamp' are essential
}
Signer {
  privateKey?: string // 32 bytes base64 string
  type: 'ed25519' // eip191 is only used for wallet/NFT signatures, not for Signer instances
  publicKey?: string // 32 bytes base64 string
  address: string // public key hash, not needed for signing
  ipfsKey?: IpfsKey // a Key object used for importing into IpfsHttpClient https://docs.ipfs.io/reference/cli/#ipfs-key-import
}
Community /* (IPNS record, identified by community's public key) */ {
  address: string // instance-only convenience property, not part of the IPNS record: community.name if there is one, else community.publicKey. Validate community address in signature to prevent a crypto domain resolving to an impersonated community
  publicKey: string // instance-only convenience property, not part of the IPNS record: the IPNS name derived from the record's signature.publicKey
  name?: string // optional crypto domain name of the community (e.g. 'memes.bso')
  title?: string
  description?: string
  roles?: {[authorAddress: string]: CommunityRole} // each author address can be mapped to 1 CommunityRole
  pubsubTopic?: string // the string to publish to in the pubsub, a public key of the community owner's choice
  lastPostCid?: string // the most recent post in the linked list of posts
  lastCommentCid?: string // the most recent comment (posts and replies included), last comment is often displayed with a list of forums
  posts?: Pages // only preload page 1 sorted by 'hot', might preload more later, comments should include Comment + CommentUpdate data
  modQueue?: Pages // pageCids only (e.g. community.modQueue.pageCids.pendingApproval), the comments waiting for a mod's approval. Absent while the community keeps its mod queue private, see queries
  queries?: {modQueue?: {roles: string[], stateId: string}} // the private data the community serves through pkc.createCommunityQuery(). queries.modQueue means the mod queue is private: roles may ask for it, and stateId is a random value that changes whenever the queue does. See docs/protocol/community-queries.md
  postUpdates?: {[bucket: string]: string} // CIDs of the folders that hold each post's CommentUpdate, posts are grouped into time-based buckets, see docs/protocol/comment-lifecycle.md
  challenges: CommunityChallenge[] // public description of the challenges an author has to pass, without the private settings.challenges options
  pageSorts?: CommunityPageSorts // present when settings.pages is set, the public config of each page sort, see docs/protocol/page-sorts.md
  anchor?: {publicKey: string} // present exactly when the community is delegated, see docs/protocol/delegated-ipns.md
  statsCid?: string
  createdAt: number
  updatedAt: number
  features?: CommunityFeatures
  suggested?: CommunitySuggested
  rules?: string[]
  flairs?: {[key: 'post' | 'author']: Flair[]} // list of post/author flairs authors and mods can choose from
  protocolVersion: '1.0.0' // semantic version of the protocol https://semver.org/
  encryption: CommunityEncryption
  signature: Signature // signature of the Community update by the community owner to protect against malicious gateway
}
CommunitySuggested { // values suggested by the community owner, the client/user can ignore them without breaking interoperability
  primaryColor?: string
  secondaryColor?: string
  avatarUrl?: string
  bannerUrl?: string
  backgroundUrl?: string
  language?: string
  uiType?: string // how the owner suggests clients render this community, e.g. "author" for a profile; never affects validation or loading
  // TODO: menu links, wiki pages, sidebar widgets
}
CommunityFeatures { // any boolean that changes the functionality of the community, add "no" in front if doesn't default to false
  // implemented
  noUpvotes?: boolean
  noPostUpvotes?: boolean
  noReplyUpvotes?: boolean
  noDownvotes?: boolean
  noPostDownvotes?: boolean
  noReplyDownvotes?: boolean
  requirePostLink?: boolean // require post.link be defined and a valid https url
  requirePostLinkIsMedia?: boolean // require post.link be media, e.g. for imageboards
  requireReplyLink?: boolean // require reply.link be defined and a valid https url
  requireReplyLinkIsMedia?: boolean // require reply.link be media
  maxPostGalleryItems?: number // most comment.gallery items a post may have. Galleries are off unless set: absent or 0 rejects a post with a gallery (ERR_POST_GALLERY_NOT_ALLOWED)
  maxReplyGalleryItems?: number // same for replies (ERR_REPLY_GALLERY_NOT_ALLOWED)
  noMarkdownImages?: boolean // don't embed images in text posts markdown
  noMarkdownVideos?: boolean // don't embed videos in text posts markdown
  noMarkdownAudio?: boolean // don't embed audio in text posts markdown
  noVideos?: boolean // block all comments with video links, in link or any gallery item
  noImages?: boolean // block all comments with image links, in link or any gallery item
  noAudio?: boolean // block all comments with audio links, in link or any gallery item
  noSpoilers?: boolean // author can't set spoiler = true on any comment
  noVideoReplies?: boolean // block only replies with video links, in link or any gallery item
  noImageReplies?: boolean // block only replies with image links, in link or any gallery item
  noAudioReplies?: boolean // block only replies with audio links, in link or any gallery item
  noReplyLinks?: boolean // block all replies that have a link field set (gallery not included)
  noSpoilerReplies?: boolean // author can't set spoiler = true on replies
  noNestedReplies?: boolean // no nested replies, like old school forums and 4chan. Maximum depth is 1
  noArchive?: boolean // no archive, like 4chan /b/. Mods can't archive posts that aren't already archived (commentModeration.archived = true)
  safeForWork?: boolean // informational flag indicating this community is safe for work
  pseudonymityMode?: 'per-post' | 'per-reply' | 'per-author'
  authorFlairs?: boolean // authors can choose their own author flairs (otherwise only mods can)
  requireAuthorFlairs?: boolean // force authors to choose an author flair before posting
  postFlairs?: boolean // authors can choose their own post flairs (otherwise only mods can)
  requirePostFlairs?: boolean // force authors to choose a post flair before posting
  noCrossposts?: boolean // reject comments carrying a crosspost. Inbound only, it does not stop this community's comments being crossposted elsewhere
  maxCrosspostDepth?: number // longest crosspost chain accepted, counted in embedded records (a plain crosspost is 1). Defaults to, and is clamped to, the protocol cap of 10
  // not implemented
  noPolls?: boolean
  markdownImageReplies?: boolean
  markdownVideoReplies?: boolean
}
CommunityEncryption {
  type: 'ed25519-aes-gcm' // https://github.com/pkcprotocol/pkc-js/blob/master/docs/encryption.md
  publicKey: string // 32 bytes base64 string
}
CommunityRole {
  role: 'owner' | 'admin' | 'moderator' // any other non-empty string is accepted as a custom role, with no built-in permissions
  // TODO: custom roles with other props
}
Flair {
  text: string
  backgroundColor?: string
  textColor?: string
  expiresAt?: number // timestamp in seconds, a flair assigned to an author by a mod will follow the author in future comments, unless it expires
}
Pages {
  pages: {[key: PostsSortType | RepliesSortType]: Page} // e.g. community.posts.pages.hot.comments[0].cid = 'Qm...'
  pageCids?: {[key: PostsSortType | RepliesSortType]: pageCid} // e.g. community.posts.pageCids.topAll = 'Qm...', absent when everything fits in the preloaded page
}
Page {
  nextCid?: string // get next page (sorted by the same sort type), undefined on the last page
  comments: Comment[] // Comments should include merged Comment and CommentUpdate
}
PageIpfs /* (IPFS file) */ {
  nextCid?: string // get next page (sorted by the same sort type), undefined on the last page
  comments: PageIpfsComment[] // PageIpfs is fetched from IPFS, then Comments and CommentUpdates are merged to create the Page instance
}
PageIpfsComment {
  comment: Comment
  commentUpdate: CommentUpdate
}
PostsSortType: 'hot' | 'new' | 'active' | 'topHour' | 'topDay' | 'topWeek' | 'topMonth' | 'topYear' | 'topAll'
RepliesSortType: 'best' | 'new' | 'old' | 'newFlat' | 'oldFlat'
CommunityStats {
  hourActiveUserCount: number
  dayActiveUserCount: number
  weekActiveUserCount: number
  monthActiveUserCount: number
  yearActiveUserCount: number
  allActiveUserCount: number
  hourPostCount: number
  dayPostCount: number
  weekPostCount: number
  monthPostCount: number
  yearPostCount: number
  allPostCount: number
  hourReplyCount: number
  dayReplyCount: number
  weekReplyCount: number
  monthReplyCount: number
  yearReplyCount: number
  allReplyCount: number
}
ChallengeType {
  type: 'image/png' | 'text/plain' | 'chain/<chainTicker>'
  //...other properties for more complex types later, e.g. an array of whitelisted addresses, a token address, etc,
}
CommunityList /* (immutable IPFS file, addressed by CID, see docs/protocol/community-lists.md) */ {
  title?: string
  description?: string
  author?: Author // the curator's profile, same schema as publication.author
  communities: CommunityListEntry[]
  timestamp: number // seconds
  protocolVersion: '1.0.0'
  signature: Signature // any key can sign, including the curator's personal author key
}
CommunityListEntry { // this metadata is set by the curator of the CommunityList, not the owner of the community
  publicKey: string // IPNS public key of the community
  name?: string // optional crypto domain (e.g. 'memes.bso')
  title?: string
  description?: string
  languages?: string[] // client can detect language and hide/show community based on it
  locations?: string[] // client can detect location and hide/show community based on it
  features?: string[] // client can detect user's SFW setting and hide/show community based on it
  tags?: string[] // arbitrary keywords used for search
}
```

### Pubsub message types

```js
PubsubMessage: {
  type: 'CHALLENGEREQUEST' | 'CHALLENGE' | 'CHALLENGEANSWER' | 'CHALLENGEVERIFICATION'
  challengeRequestId: Uint8Array // (byte string in cbor) // multihash of challengeRequestMessage.signature.publicKey, each challengeRequestMessage must use a new public key
  timestamp: number // in seconds, needed because publication.timestamp is encrypted
  signature: PubsubSignature // each challengeRequestMessage must use a new public key
  protocolVersion: '1.0.0' // semantic version of the protocol https://semver.org/
  userAgent: `/pkc-js:${require('./package.json').version}/` // client name and version using this standard https://en.bitcoin.it/wiki/BIP_0014#Proposal
}
ChallengeRequestMessage extends PubsubMessage /* (sent by post author) */ {
  acceptedChallengeTypes?: string[] // list of challenge types the client can do, for example cli clients or old clients won't do all types
  encrypted: Encrypted
  /* ChallengeRequestMessage.encrypted.ciphertext decrypts to JSON {
    comment?: Comment
    vote?: Vote
    commentEdit?: CommentEdit
    commentModeration?: CommentModeration
    communityEdit?: CommunityEdit
    communityQuery?: CommunityQuery
    challengeAnswers?: {[challengeIndex: string]: string} // pre-answers to challenges in community.challenges, keyed by challenge index (the position in community.challenges, as a decimal string). A challenge with no key has no pre-answer. Non-empty when present
    challengeCommentCids?: string[] // some challenges could require including comment cids in other communities, like friendly community karma challenges
  }
  pkc-js should decrypt the encrypted fields when possible, and add them to the message for convenience, e.g. `ChallengeRequestMessage.comment` or `ChallengeRequestMessage.vote` (not part of the broadcasted pubsub message) */
}
ChallengeMessage extends PubsubMessage /* (sent by community owner) */ {
  encrypted: Encrypted
  /* ChallengeMessage.encrypted.ciphertext decrypts to JSON {
    challenges: {[challengeIndex: string]: Challenge} // only the challenges that still need an answer, keyed by challenge index (a sparse subset of community.challenges). Never empty
  }
  pkc-js should decrypt the encrypted fields when possible, and add `ChallengeMessage.challenges` property for convenience (not part of the broadcasted pubsub message) */
}
ChallengeAnswerMessage extends PubsubMessage /* (sent by post author) */ {
  encrypted: Encrypted
  /* ChallengeAnswerMessage.encrypted.ciphertext decrypts to JSON {
    challengeAnswers: {[challengeIndex: string]: string} // keyed by the challenge index of each ChallengeMessage.challenges entry, for example {'0': '2+2=4', '2': '1+7=8'}
  }
  pkc-js should decrypt the encrypted fields when possible, and add `ChallengeAnswerMessage.challengeAnswers` property for convenience (not part of the broadcasted pubsub message) */
}
ChallengeVerificationMessage extends PubsubMessage /* (sent by community owner) */ {
  challengeSuccess: bool // true if the challenge was successfully completed by the requester
  challengeErrors?: {[challengeIndex: string]: string} // challenge index => challenge error, tell the user which challenge failed and why
  reason?: string // reason for failed verification, for example post content is too long. could also be used for successful verification that bypass the challenge, for example because an author has good history
  encrypted?: Encrypted // only when a comment was published or a communityQuery was answered
  /* ChallengeVerificationMessage.encrypted.ciphertext decrypts to JSON {
    comment: Comment // must contain missing props from comment publication, like depth, previousCid, etc
    commentUpdate: CommentUpdate // only cid, signature, protocolVersion, author, number, postNumber and pendingApproval
  }
  or, for a communityQuery, to JSON {
    queryResult: {ciphertext: string, iv: string, tag: string, type: 'ed25519-aes-gcm'} // base64 bytes. Encrypted again, to communityQuery.encryption.publicKey, a key made for that one query, so only the instance that created the query reads the answer (an RPC server relaying the exchange cannot). Decrypts to the result of the query, for modQueue: {stateId: string, pageCids?: {pendingApproval: string}, key?: string}
  }
  pkc-js should decrypt the encrypted fields when possible, and add `ChallengeVerificationMessage.comment` and `ChallengeVerificationMessage.commentUpdate` properties for convenience (not part of the broadcasted pubsub message) */
}
Challenge {
  type: 'image/png' | 'text/plain' | 'chain/<chainTicker>' // tells the client how to display the challenge, start with implementing image and text only first
  challenge: string // base64 or utf8 required to complete the challenge, could be html, png, etc.
  caseInsensitive?: boolean // challenge answer capitalization is ignored, informational only option added by the challenge file
}
Encrypted {
  // examples available at https://github.com/pkcprotocol/pkc-js/blob/master/docs/encryption.md
  ciphertext: Uint8Array // (byte string in cbor) encrypted byte string with AES GCM 128 // https://en.wikipedia.org/wiki/Block_cipher_mode_of_operation#Galois/counter_(GCM)
  iv: Uint8Array // (byte string in cbor) iv for the AES GCM 128 encrypted content
  tag: Uint8Array // (byte string in cbor) authentication tag, AES GCM has authentication tag https://en.wikipedia.org/wiki/Galois/Counter_Mode
  type: 'ed25519-aes-gcm'
}
PubsubSignature {
  signature: Uint8Array // (byte string in cbor)
  publicKey: Uint8Array // (byte string in cbor) 32 bytes
  type: 'ed25519' | 'eip191' // multiple versions/types to allow signing with metamask/other wallet or to change the signature fields or algorithm
  signedPropertyNames: string[] // the fields that were signed as part of the signature e.g. ['title', 'content', 'author', etc.] client should require that certain fields be signed or reject the publication, e.g. 'content', 'author', 'timestamp' are essential
}
```

### Libraries that use pkc-js

- [bitsocial-cli](https://github.com/bitsocialnet/bitsocial-cli) - CLI client for the Bitsocial protocol
- [bitsocial-react-hooks](https://github.com/bitsocialnet/bitsocial-react-hooks) - React hooks for building Bitsocial protocol UIs
- [bso-resolver](https://github.com/bitsocialnet/bso-resolver) - Resolves .bso human readable names to PKC cryptographic identities

# API

- [PKC API](#pkc-api)
  - [`PKC(pkcOptions)`](#pkcpkcoptions)
  - [`pkc.getCommunityList({cid})`](#pkcgetcommunitylistcid)
  - [`pkc.getCommunity({address})`](#pkcgetcommunityaddress)
  - [`pkc.getComment({cid})`](#pkcgetcommentcid)
  - [`pkc.createCommunityList(createCommunityListOptions)`](#pkccreatecommunitylistcreatecommunitylistoptions)
  - [`pkc.createCommunity(createCommunityOptions)`](#pkccreatecommunitycreatecommunityoptions)
  - [`pkc.createCommunityEdit(createCommunityEditOptions)`](#pkccreatecommunityeditcreatecommunityeditoptions)
  - [`pkc.createCommunityQuery(createCommunityQueryOptions)`](#pkccreatecommunityquerycreatecommunityqueryoptions)
  - [`pkc.createComment(createCommentOptions)`](#pkccreatecommentcreatecommentoptions)
  - [`pkc.createCommentEdit(createCommentEditOptions)`](#pkccreatecommenteditcreatecommenteditoptions)
  - [`pkc.createCommentModeration(createCommentModerationOptions)`](#pkccreatecommentmoderationcreatecommentmoderationoptions)
  - [`pkc.createVote(createVoteOptions)`](#pkccreatevotecreatevoteoptions)
  - [`pkc.createSigner(createSignerOptions)`](#pkccreatesignercreatesigneroptions)
  - `pkc.communities`
  - [`pkc.getLogs(query)`](#pkcgetlogsquery)
  - `pkc.logger`
  - `pkc.clients`
  - [`pkc.getDefaults()`](#pkcgetdefaults) *(not yet implemented)*
  - `pkc.fetchCid({cid})`
  - `pkc.resolveAuthorName({name})`
  - `pkc.destroy()`
  - `PKC.getShortAddress({name})`
  - `PKC.getShortCid({cid})`
  - `PKC.setNativeFunctions(nativeFunctions)`
  - `PKC.nativeFunctions`
  - `PKC.challenges`
  - `PKC.pageSorts`
  - `PKC.createAnchorIpnsRecord({anchorSigner, minterIpnsName, sequence})`
- [PKC Events](#pkc-events)
  - [`communitieschange`](#communitieschange)
  - `error`
- [Community API](#community-api)
  - [Community roles and permissions](#community-roles-and-permissions)
  - [`community.edit(communityEditOptions)`](#communityeditcommunityeditoptions)
  - [`community.start()`](#communitystart)
  - [`community.stop()`](#communitystop)
  - [`community.update()`](#communityupdate)
  - `community.delete()`
  - [`community.export(options?)`](#communityexportoptions)
  - [`community.exportCommunityModLogs(opts?)`](#communityexportcommunitymodlogsopts)
  - `community.address`
  - `community.shortAddress`
  - [`community.roles`](#community-roles-and-permissions)
  - `community.posts`
  - `community.lastPostCid`
  - `community.pubsubTopic`
  - `community.rules`
  - `community.flairs`
  - `community.suggested`
  - `community.features`
  - `community.settings`
  - `community.createdAt`
  - `community.updatedAt`
  - `community.statsCid`
  - `community.updateCid`
  - `community.signer`
  - `community.started`
  - `community.state`
  - `community.updatingState`
  - `community.startedState`
- [Community Events](#community-events)
  - [`update`](#update)
  - [`challengerequest`](#challengerequest)
  - [`challengeanswer`](#challengeanswer)
  - `challenge`
  - `challengeverification`
  - `error`
  - [`statechange`](#statechange)
  - [`updatingstatechange`](#updatingstatechange)
  - [`startedstatechange`](#startedstatechange)
- [Comment API](#comment-api)
  - [`comment.publish()`](#commentpublish)
  - [`comment.publishChallengeAnswers()`](#commentpublishchallengeanswers-challengeanswers)
  - [`comment.update()`](#commentupdate)
  - [`comment.stop()`](#commentstop)
  - `comment.author`
  - `comment.timestamp`
  - `comment.signature`
  - `comment.previousCid`
  - `comment.postCid`
  - `comment.parentCid`
  - `comment.communityAddress`
  - `comment.shortCommunityAddress`
  - `comment.title`
  - `comment.content`
  - `comment.link`
  - `comment.linkWidth`
  - `comment.linkHeight`
  - `comment.thumbnailUrl`
  - `comment.thumbnailUrlWidth`
  - `comment.thumbnailUrlHeight`
  - `comment.flairs`
  - `comment.spoiler`
  - `comment.depth`
  - `comment.state`
  - `comment.updatingState`
  - `comment.publishingState`
  - `(only available after challengeverification event)`
  - `comment.cid`
  - `comment.shortCid`
  - `(only available after first update event)`
  - `comment.edit`
  - `comment.upvoteCount`
  - `comment.downvoteCount`
  - `comment.updatedAt`
  - `comment.pinned`
  - `comment.deleted`
  - `comment.removed`
  - `comment.locked`
  - `comment.reason`
  - `comment.replies`
  - `comment.replyCount`
- [Comment Events](#comment-events)
  - [`update`](#update)
  - [`challenge`](#challenge)
  - [`challengeverification`](#challengeverification)
  - `challengerequest`
  - `challengeanswer`
  - `error`
  - [`statechange`](#statechange-1)
  - [`updatingstatechange`](#updatingstatechange-1)
  - [`publishingstatechange`](#publishingstatechange)
- [Pages API](#pages-api)
  - [`pages.getPage({cid})`](#pagesgetpagecid)
  - `pages.pages`
  - `pages.pageCids`
- Client API
  - `client.state`
  - `client.settings`
  - `client.setSettings(pkcRpcSettings)`
  - `client.rpcCall(method, params)`
  - `client.getPeers()` *(not yet implemented)*
  - `client.getStats()` *(not yet implemented)*
- [Client Events](#client-events)
  - [`statechange`](#statechange-2)
  - [`settingschange`](#settingschange)

## PKC API
The PKC API for reading and writing to and from communities.

### `PKC(pkcOptions)`

> Create a PKC instance.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| pkcOptions | `PKCOptions` | Options for the PKC instance |

##### PKCOptions

An object which may have the following keys:

| Name | Type | Default | Description |
| ---- | ---- | ------- | ----------- |
| ipfsGatewayUrls | `string[]` or `undefined` | `['https://ipfsgateway.xyz', 'https://gateway.routing.lol', 'https://gateway.routerofbitsocial.xyz']` | Optional URLs of IPFS gateways. Gateway readers have no push channel: a new community record only becomes visible when the gateway's IPNS cache for that name expires (the record's ttl, `publishInterval` = 20s by default, or the operator's `Ipns.MaxCacheTTL` if lower) and pkc-js re-polls at that moment, so expect up to one ttl of update latency (about 10s on average) against sub-second delivery over `kuboRpcClientsOptions` or `libp2pJsClientsOptions`, which receive records over IPNS-over-pubsub. Prefer those transports when the environment allows it and use gateways as a fallback. |
| kuboRpcClientsOptions | `(string \| KuboRpcClientOptions)[]` or `undefined` | `undefined` | Optional URLs of Kubo IPFS APIs or [KuboRpcClientOptions](https://www.npmjs.com/package/@pkcprotocol/kubo-rpc-client#options). Use `'http://localhost:5001/api/v0'` to point at a local Kubo node. Cannot be combined with `libp2pJsClientsOptions`. In Node, each client sends its requests through an HTTP dispatcher of its own (pkc-js sets no global undici dispatcher) and asks the node once whether it talks HTTP/2 (h2c for an `http:` URL): with a Kubo that does, such as `@pkcprotocol/kubo`, pubsub subscriptions share connections up to the node's stream limit instead of holding one TCP connection each. Pass `http2: 'never'` to keep HTTP/1.1. |
| pubsubKuboRpcClientsOptions | `(string \| KuboRpcClientOptions)[]` or `undefined` | `[{url: 'https://pubsubprovider.xyz/api/v0'}, {url: 'https://pubsub.routing.lol/api/v0'}]` | Optional URLs or [KuboRpcClientOptions](https://www.npmjs.com/package/@pkcprotocol/kubo-rpc-client#options) used for pubsub, both publishing and subscribing. When set, these clients are used for pubsub even if `kuboRpcClientsOptions` is also set. When not set, pubsub uses the `kuboRpcClientsOptions` clients, and these defaults only when `kuboRpcClientsOptions` is not set either, like in the browser (an empty `kuboRpcClientsOptions` means no pubsub clients). With `pkcRpcClientsOptions` set, pubsub goes through the PKC RPC server: this option and `kuboRpcClientsOptions` are ignored, and no defaults apply. With `libp2pJsClientsOptions` set, the defaults are dropped too, and setting this option throws (see that row) |
| pkcRpcClientsOptions | `string[]` or `undefined` | `undefined` | Optional websocket URLs of PKC RPC servers, required to run a community from a browser/electron/webview |
| httpRoutersOptions | `string[]` or `undefined` | `['https://peers.pleb.bot', 'https://routing.lol', 'https://routerofbitsocial.xyz', 'https://bsotracker.online']` | URLs of HTTP delegated-routing endpoints, used for content routing only: provider lookups and provider announcements. With `libp2pJsClientsOptions` they are registered as the node's content routers; with `kuboRpcClientsOptions` in Node with a `dataPath` they are written into the Kubo node's `Routing` config. They are not used for IPNS records or peer routing. Each URL must start with `http://` or `https://`. |
| libp2pJsClientsOptions | `Array<{key: string, libp2pOptions?: Partial<Libp2pOptions>, heliaOptions?: Partial<HeliaOptions>, blockstoreOptions?: {maxBytes?: number, lowWaterRatio?: number}}>` or `undefined` | `undefined` | Optional in-process libp2p/Helia client. Cannot be combined with `kuboRpcClientsOptions` or `pubsubKuboRpcClientsOptions`: setting either alongside it throws `ERR_CAN_NOT_HAVE_BOTH_KUBO_AND_LIBP2P_JS_CLIENTS_DEFINED` (the default `pubsubKuboRpcClientsOptions` are dropped). At most one entry; `key` is a unique identifier. `libp2pOptions` is forwarded to [Helia's libp2p](https://github.com/ipfs/helia) (e.g. `connectionGater`, `services`, transports), `heliaOptions` to [Helia](https://github.com/ipfs/helia) (e.g. `blockstore`, `blockBrokers`; a caller-supplied `blockBrokers` replaces the default bitswap broker, and `http` is not supported since the client is composed without Helia's HTTP components). Requires `httpRoutersOptions` to be set. By default WebRTC dials are rejected, so browser nodes connect over WebSocket(/WSS) or WebTransport; pass your own `libp2pOptions.connectionGater` to override this (it fully replaces the default gater). Peer addresses are dialed WSS first, then WebTransport on UDP 443, then IPv6, then IPv4 on other UDP ports; `libp2pOptions.connectionManager` replaces that sorter. Each instance starts with a new libp2p peer id: pkc-js generates an Ed25519 key per start and the node's keychain is not used. To keep one peer id across restarts, pass your own key as `libp2pOptions.privateKey` (a `PrivateKey` from `@libp2p/crypto/keys`, e.g. `await generateKeyPair('Ed25519')`, which you store and reload yourself); it is used as given. If you pass `heliaOptions.datastore`, pkc-js leaves the key to Helia instead, which keeps it in that datastore's keychain, so a persistent datastore keeps its peer id (the keychain needs WebCrypto). Providers reachable only on private or loopback addresses are dialed after the public ones. A client keeps track of a bounded number of topic subscriptions per connected peer: gossipsub's `maxTopicBytesPerPeer`, which pkc-js sets to 8 MiB, about 8000 topics at roughly 1 KiB each (gossipsub's own default is 1 MiB). Subscriptions past the budget are ignored without an error, and the client then never publishes to that peer on those topics. Every community a peer hosts or seeds adds a pubsub topic and an IPNS record topic, so a peer serving more than about 4000 communities is past it. The limit is applied by the node that receives the subscriptions, not by the peer that has them: an app that connects to such peers raises it with its own `libp2pOptions.services.pubsub` (`gossipsub({ maxTopicBytesPerPeer, decodeRpcLimits })` from `@libp2p/gossipsub`), which replaces the default pubsub service. Raise `decodeRpcLimits.maxSubscriptions` with it: it caps how many subscriptions a single message may carry (gossipsub's default is 5000, pkc-js sets 65536), a peer announces all its topics in one message on connect, and a message over the cap is rejected whole, leaving that peer known for no topic at all. `blockstoreOptions` tunes the block cache described below. |
| dataPath | `string` or `undefined` | `.pkc` folder in the current working directory | (Node only) Optional folder path to create/resume the user and community databases. Must be on a local filesystem, not a network one (NFS, SMB): the lock that keeps two processes from running the same community is a file lock |
| resolveAuthorNames | `boolean` or `undefined` | `true` | Optionally disable resolving crypto domain author names, which can be done lazily later to save time |
| nameResolvers | `NameResolver[]` or `undefined` | `undefined` | Custom resolvers for crypto domain names. pkc-js ships none, so names like `memes.bso` do not load until you add one, see [Loading `.bso` names](#loading-bso-names). Each resolver: `{key, resolve, canResolve, normalize, provider, destroy?}`. `normalize({name})` is required, synchronous and local: it returns the one normalized spelling of a name the resolver can resolve (ENSIP-15 for `.bso`), and throws when the name has none. A name is valid only when `normalize({name}) === name`; any other spelling is refused with `ERR_AUTHOR_NAME_NOT_NORMALIZED` or `ERR_COMMUNITY_NAME_NOT_NORMALIZED` (the normalized spelling is in `error.details.normalizedName`), never rewritten, and never passed to `resolve()`. `resolve({name, abortSignal, log})` always receives a `log` from `@pkcprotocol/pkc-logger`, tagged with the `name` being resolved, whose lines land in `pkc.getLogs()`. `destroy({log})` receives the same `name-resolver:<key>` logger that `resolve()`'s `log` is a child of, without the `name` tag. |
| validatePages | `boolean` or `undefined` | `true` | If `false`, pages returned in `commentUpdate` / `Community` / `getPage` are not validated. Use only when you trust the source. |
| userAgent | `string` or `undefined` | `/pkc-js:<version>/` | User-agent string sent on outgoing HTTP requests. |
| challenges | `Record<string, ChallengeFileFactory>` or `undefined` | `undefined` | Instance-level challenge registry; keys shadow built-in challenges with the same name. See [docs/protocol/challenge-flow.md](docs/protocol/challenge-flow.md). |
| pageSorts | `Record<string, PageSortFileFactory>` or `undefined` | `undefined` | Instance-level page sort registry (`PKC.pageSorts`); keys shadow built-in sorts with the same name and are referenced by `settings.pages[].name`. See [docs/protocol/page-sorts.md](docs/protocol/page-sorts.md). |
| logger | `{instance?: Logger, buffer?: {maxBytes: number}}` or `undefined` | `undefined` | The instance's root logger, see [`pkc.getLogs(query)`](#pkcgetlogsquery). `instance` is a root created with `createLogger()` from `@pkcprotocol/pkc-logger` (hand one over to attach listeners before the instance exists, or to share one buffer between instances); `buffer.maxBytes` sizes the buffer of the root pkc-js creates otherwise (default 4 MiB, `0` disables capture). Passing both is rejected. Never sent over RPC: a server keeps its own root across `setSettings`. |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<PKC>` | A `PKC` instance |

#### Example

```js
import PKC from '@pkcprotocol/pkc-js'
const options = {
  kuboRpcClientsOptions: ['http://localhost:5001/api/v0'], // optional, must run an IPFS node to use localhost:5001/api/v0
  dataPath: import.meta.dirname
}
const pkc = await PKC(options) // should be independent instance, not singleton
pkc.on('error', console.log)
```

`pkc-js` is an ES module. From CommonJS, `require()` returns the module namespace, so the factory is on `.default` (calling the namespace itself throws `TypeError: PKC is not a function`):

```js
const PKC = require('@pkcprotocol/pkc-js').default
const { getShortAddress, getShortCid } = require('@pkcprotocol/pkc-js') // the named exports are on the namespace
```

### Loading `.bso` names

pkc-js ships no name resolver. To load names like `memes.bso`, install [`@bitsocial/bso-resolver`](https://github.com/bitsocialnet/bso-resolver) and pass it in `nameResolvers`:

```bash
npm install @bitsocial/bso-resolver
```

```js
import PKC from '@pkcprotocol/pkc-js'
import { BsoResolver } from '@bitsocial/bso-resolver'

// 'viem' uses a default public RPC. provider can also be the URL of an Ethereum mainnet RPC
const pkc = await PKC({
  nameResolvers: [new BsoResolver({ key: 'bso-viem', provider: 'viem' })]
})
pkc.on('error', console.log)
const community = await pkc.getCommunity({ name: 'business-and-finance.bso' })
```

Public RPCs limit how many requests they answer. Pass one `BsoResolver` per provider, each with its own `key`, and the next one is tried when one fails.

Without a resolver for the name, loading a community by name alone fails with `ERR_NO_RESOLVER_FOR_NAME` and is not retried: `pkc.getCommunity()` rejects with it, and a community you called `update()` on emits it as an `'error'` event. `error.details.countOfNameResolvers` is `0` when no resolver is configured at all. Loading by `publicKey` needs no resolver. For author names no error is emitted: `author.nameResolved` stays `undefined`.

With `pkcRpcClientsOptions` set, the RPC server resolves names, so the resolver has to be configured on the server, not on the client.

### Error handling

A pkc instance is an EventEmitter, and so are the publications, communities, and comments it produces. Internal child objects forward their unhandled errors up to the pkc instance, but the pkc instance itself has no default error listener.

You **must** attach an `'error'` listener on the pkc instance, or pkc-js can crash your Node.js process:

```js
pkc.on('error', (err) => console.error(err))
```

If you cannot attach a listener at the pkc level, install a process-wide fallback so an emitted error does not bring the process down:

```js
process.on('uncaughtException', (err) => console.error(err))
```

Attaching an `'error'` listener directly on a `community`, `comment`, or other publication object stops the bubble-up: in that case the error stays on the child and is not re-emitted on the pkc instance.

Failures that happen where nothing awaits the code (a pubsub or RPC callback, a timer, an event listener) are reported as `'error'` events too, never as an uncaught exception or an unhandled rejection. Examples: a frame the RPC server sent that is not valid JSON, or a notification the RPC client could not handle, arrives as `ERR_RPC_CLIENT_FAILED_TO_HANDLE_SERVER_MESSAGE` and the frame is dropped; a DB fault that ends a local community's publish loop arrives on that community. The error carries the underlying one as `details.cause` (or as the error itself). With no `'error'` listener attached, those emits throw like any other `'error'` event, and so does a listener of yours that throws. The listener is therefore the only protection your process needs, and the UI clients and bitsocial-cli already attach one.

### `pkc.clients.libp2pJsClients[key].heliaNode`

#### Block storage and eviction

The in-process libp2p/Helia client caches every block it fetches. Blocks are persisted per runtime
(on disk under `dataPath` in Node, in IndexedDB in the browser) so a restart or a page refresh does
not re-fetch content that was already verified, and the cache is bounded by a size-capped LRU:
once `maxBytes` is reached the least recently used blocks are evicted down to `lowWaterRatio` of
the cap.

Defaults are 250MB in the browser and 1GB in Node, which at a measured ~20MB/hour for 65
communities subscribed and updating is roughly 12 hours and 2 days of continuous use respectively.
Override with `blockstoreOptions`:

```js
const pkc = await PKC({
    libp2pJsClientsOptions: [{ key: 'main', blockstoreOptions: { maxBytes: 50 * 1024 * 1024 } }],
    httpRoutersOptions: ['https://peers.pleb.bot']
})
```

Nothing is pinned: every cached block is refetchable from the network, so eviction is safe and an
eviction that lands during an in-flight load costs a re-fetch rather than an error. Supplying your
own `heliaOptions.blockstore` disables all of this and hands block storage to you.

> When the instance runs an in-process libp2p/Helia node (`libp2pJsClientsOptions`), `heliaNode` returns the running [Helia](https://github.com/ipfs/helia) node so libraries that share the node (e.g. [@bitsocial/pubsub-voting](https://github.com/bitsocialnet/pubsub-voting), [bitsocial-seeder](https://github.com/bitsocialnet/bitsocial-seeder)) can drive it directly. This accessor is the public, semver-covered surface for reaching the node — a breaking change to what it returns is a breaking pkc-js release. Do not reach through the private `_helia` field.

The returned node is guaranteed to carry, in addition to Helia's own surface:

| Surface | Description |
| -------- | -------- |
| `libp2p.services.pubsub` | The [gossipsub](https://github.com/ChainSafe/js-libp2p-gossipsub) service registered at node construction |
| `libp2p.services.fetch` | The [`@libp2p/fetch`](https://github.com/libp2p/js-libp2p/tree/main/packages/protocol-fetch) service registered at node construction |
| `blockstore` | The node's block storage (bitswap-backed retrieval) |
| `libp2p.contentRouting` | The delegated-routing aggregation over `httpRoutersOptions` |

The accessor's return type is exported from the root entry as `HeliaWithLibp2pPubsub`, and the client's type as `Libp2pJsClient`.

#### Example

```js
const pkc = await PKC({ libp2pJsClientsOptions: [{ key: 'main' }], httpRoutersOptions: ['https://peers.pleb.bot'] })
const helia = pkc.clients.libp2pJsClients['main'].heliaNode
helia.libp2p.services.pubsub.subscribe('my-topic')
```

### `pkc.getCommunityList({cid})`

> Get a `CommunityList` by its CID. A `CommunityList` is an immutable, signed list of communities curated by its author, used for default feeds and client-side community search. See [docs/protocol/community-lists.md](docs/protocol/community-lists.md).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| cid | `string` | The CID of the community list |
| abortSignal | `AbortSignal` | Optional. Cancels the fetch. Rejects with `ERR_GET_COMMUNITY_LIST_ABORTED`. |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<CommunityList>` | A `CommunityList` instance. |

#### Example

```js
const communityList = await pkc.getCommunityList({cid: 'QmZbc...'})
console.log(communityList.communities.map(entry => entry.address))
```

### `pkc.getCommunity({address})`

> Get a community by its `Address`.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| address | `string` or `undefined` | The `Address` of the community. At least one of `address`, `name` or `publicKey` is required |
| name | `string` or `undefined` | Domain name of the community, e.g. `'memes.bso'` |
| publicKey | `string` or `undefined` | IPNS public key of the community. Passing it with `name` loads without waiting on a name resolver |
| abortSignal | `AbortSignal` | Optional. Cancels the fetch instead of waiting out the `community-ipns` timeout. Rejects with `ERR_GET_COMMUNITY_ABORTED`. |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<Community>` | A `Community` instance. |

#### Example

```js
const communityAddress = '12D3KooW...'
const community = await pkc.getCommunity({address: communityAddress})
console.log(community)

// Give up on a community that will not load, without waiting for the timeout
const abortController = new AbortController()
setTimeout(() => abortController.abort(), 10000)
const communityOrAborted = await pkc
  .getCommunity({address: communityAddress, abortSignal: abortController.signal})
  .catch((e) => (e.code === 'ERR_GET_COMMUNITY_ABORTED' ? undefined : Promise.reject(e)))

let currentPostCid = community.lastPostCid
const scrollAllCommunityPosts = async () => {
  while (currentPostCid) {
    const post = await pkc.getComment({cid: currentPostCid})
    console.log(post)
    currentPostCid = post.previousCid
  }
  console.log('there are no more posts')
}
scrollAllCommunityPosts()
/*
Prints:
{ ...TODO }
*/
```

### `pkc.getComment({cid})`

> Get a PKC comment by its IPFS CID. Posts are also comments.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| cid | `string` | The IPFS CID of the comment |
| abortSignal | `AbortSignal` | Optional. Cancels the fetch instead of waiting out the `comment-ipfs` timeout. Rejects with `ERR_GET_COMMENT_ABORTED`. |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<Comment>` | A `Comment` instance |

#### Example

```js
const commentCid = 'Qm...'
const comment = await pkc.getComment({cid: commentCid})
console.log('comment:', comment)
comment.on('update', updatedComment => console.log('comment with latest data', updatedComment))
if (comment.parentCid) { // comment with no parent cid is a post
  pkc.getComment({cid: comment.parentCid}).then(parentPost => console.log('parent post:', parentPost))
}
pkc.getCommunity({address: comment.communityAddress}).then(community => console.log('community:', community))
pkc.getComment({cid: comment.previousCid}).then(previousComment => console.log('previous comment:', previousComment))

// Give up on a comment that will not load, without waiting for the timeout
const abortController = new AbortController()
setTimeout(() => abortController.abort(), 10000)
const commentOrAborted = await pkc
  .getComment({cid: commentCid, abortSignal: abortController.signal})
  .catch((e) => (e.code === 'ERR_GET_COMMENT_ABORTED' ? undefined : Promise.reject(e)))
/*
Prints:
{ ...TODO }
*/
```

### `pkc.createCommunityList(createCommunityListOptions)`

> Create a `CommunityList` instance: an immutable, signed IPFS file of curated communities, addressed by CID (see [docs/protocol/community-lists.md](docs/protocol/community-lists.md)). With `{signer, ...props}` the instance can `publish()`; with `{cid}` it can `update()`/`stop()`. Publishing a revision means creating a new list and publishing a new CID; clients never auto-follow between versions.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createCommunityListOptions | `CreateCommunityListOptions` | Options for the `CommunityList` instance |

##### CreateCommunityListOptions

Either `{cid}` to load an existing list (a CIDv0 `Qm...`, as `publish()` returns), or an object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| signer | `Signer` | `Signer` that signs the list; any key works, including the curator's personal author key. The caller persists it |
| title | `string` or `undefined` | Title of the community list |
| description | `string` or `undefined` | Description of the community list |
| author | `Author` or `undefined` | The curator's profile, same schema as `publication.author`; `author.name` must be a domain |
| communities | `CommunityListEntry[]` | Entries of the list; duplicate `publicKey` entries throw |
| timestamp | `number` or `undefined` | Seconds, defaults to now |
| protocolVersion | `string` or `undefined` | Defaults to the protocol version of this pkc-js. A value passed here is kept as given |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<CommunityList>` | A `CommunityList` instance |

#### Example

```js
// curate and publish a list (requires a node that can `ipfs add`: a kubo RPC client or a PKC RPC server)
const communityList = await pkc.createCommunityList({
  signer,
  title: 'Funny communities',
  description: 'The funniest communities',
  author: {displayName: 'John'},
  communities: [
    {publicKey: '12D3KooW...', name: 'funny.bso', title: 'Funny things', tags: ['funny']},
    {publicKey: '12D3KooX...'}
  ]
})
const cid = await communityList.publish()

// load an existing list with events (the instance stops itself once there is nothing left to settle)
const loaded = await pkc.createCommunityList({cid})
loaded.on('update', () => console.log(loaded.title, loaded.author?.nameResolved))
await loaded.update()

// publish a revision: start from the signed record as fetched, without its signature, old timestamp and
// old protocolVersion (the revision gets the current ones).
// getCommunityList() resolves once the record is loaded; update() above returns before it is
const previous = await pkc.getCommunityList({cid})
const {signature, timestamp, protocolVersion, ...previousProps} = previous.raw.communityList
// createCommunityList() rejects fields it does not know: if the record carries any (written by a newer
// version; at the top level, in `author` or in an entry of `communities`), drop them from previousProps too
const revision = await pkc.createCommunityList({
  ...previousProps,
  signer,
  communities: [...previousProps.communities, {publicKey: '12D3KooY...'}]
})
const revisionCid = await revision.publish()
// passing `previous` itself does not work: options with a `cid` mean "load this list" and allow nothing else
```

### `pkc.createCommunity(createCommunityOptions)`

> Create a community instance. Should update itself on update events after `Community.update()` is called if `CreateCommunityOptions.address` exists. If the community database corresponding to `community.address` exists locally, can call `Community.edit(communityEditOptions)` to edit the community as the owner, and `Community.start()` to listen for new posts on the pubsub and publish updates as the owner.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createCommunityOptions | `CreateCommunityOptions` | Options for the `Community` instance |

##### CreateCommunityOptions

An object which may have the following keys:

| Name | Type | Default | Description |
| ---- | ---- | ------- | ----------- |
| address | `string` or `undefined` | `undefined` | `Address` of an existing community, either its domain name or its public key |
| name | `string` or `undefined` | `undefined` | Domain name of an existing community, e.g. `'memes.bso'`, or the name to give a new one |
| publicKey | `string` or `undefined` | `undefined` | IPNS public key of an existing community |
| signer | `Signer` or `undefined` | `undefined` | (Community owners only) Optional `Signer` of the community to create a community with a specific private key |
| anchor | `{publicKey: string}` or `undefined` | `undefined` | (Community owners only) Create a **delegated** community: the community's identity is this anchor IPNS name, whose private key you keep, and the node generates its own signing (minter) key. Mutually exclusive with `signer`. Every record the community publishes advertises this anchor in a signed `anchor` field, so readers who reach the record through the minter recover the identity. See [docs/protocol/delegated-ipns.md](docs/protocol/delegated-ipns.md) |
| ...community | `any` | `undefined` | `CreateCommunityOptions` can also initialize any property on the `Community` instance |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<Community>` | A `Community` instance |

#### Example

```js
import PKC from '@pkcprotocol/pkc-js'
const pkcOptions = {
  kuboRpcClientsOptions: ['http://localhost:5001/api/v0'], // optional, must run an IPFS node to use localhost:5001/api/v0
  dataPath: import.meta.dirname
}
const pkc = await PKC(pkcOptions)
pkc.on('error', console.log)

// create a new local community as the owner
const community = await pkc.createCommunity()

// create a new local community as the owner, already with settings
const community = await pkc.createCommunity({title: 'Memes', description: 'Post your memes here.'})

// create a new local community as the owner with a premade signer
const signer = await pkc.createSigner()
const community = await pkc.createCommunity({signer})
// signer.address === community.address

// create a new local community as the owner with a premade signer, already with settings
const signer = await pkc.createSigner()
const community = await pkc.createCommunity({signer, title: 'Memes', description: 'Post your memes here.'})

// create a delegated community: this node signs and publishes it, but the identity is an anchor
// key that never reaches the node. Not resolvable until the anchor record An -> Mn is published.
const community = await pkc.createCommunity({anchor: {publicKey: '12D3KooW...'}})
// community.address === anchor publicKey, community.signer.address === the node's minter key
// sign the An -> Mn record with the anchor private key, which stays on this side, then hand the bytes
// to the node. PKC.createAnchorIpnsRecord is exported for exactly this, see docs/protocol/delegated-ipns.md
const record = await PKC.createAnchorIpnsRecord({anchorSigner: As, minterIpnsName: community.signer.address, sequence: 0})
await community.publishAnchorRecord(record)

// instantiate an already existing community instance
const communityOptions = {address: '12D3KooW...',}
const community = await pkc.createCommunity(communityOptions)

// edit the community info in the database
await community.edit({
  title: 'Memes',
  description: 'Post your memes here.',
  pubsubTopic: '12D3KooW...'
})

// start publishing updates
await community.start()

// instantiate an already existing community instance and initialize any property on it
const community = await pkc.createCommunity({
  address: '12D3KooW...',
  title: 'Memes',
  posts: {
    pages: {
      hot: {
        nextCid: 'Qm...',
        comments: [{content: 'My first post', ...post}]
      }
    },
    pageCids: {topAll: 'Qm...', new: 'Qm...', ...pageCids}
  }
})
console.log(community.title) // prints 'Memes'
console.log(community.posts.pages.hot.comments[0].content) // prints 'My first post'
```

### `pkc.createCommunityEdit(createCommunityEditOptions)`

> Create a `CommunityEdit` instance, which can be used by owners and admins to edit permitted public community properties remotely over pubsub. A `CommunityEdit` is a regular `Publication` and must still be published and go through a challenge handshake. See [Community roles and permissions](#community-roles-and-permissions) for restrictions.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createCommunityEditOptions | `CreateCommunityEditOptions` | The community edit to create, extends [`CommunityEditOptions`](#communityeditoptions) |

##### CreateCommunityEditOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| communityAddress | `string` or `undefined` | `Address` of the community (derived from `communityName` or `communityPublicKey` if not provided). Providing both `communityPublicKey` and `communityName` is recommended for speed |
| communityPublicKey | `string` or `undefined` | IPNS public key of the community (can identify the community instead of `communityAddress`) |
| communityName | `string` or `undefined` | Domain name of the community, e.g. `'memes.bso'` (can identify the community instead of `communityAddress`) |
| timestamp | `number` or `undefined` | Time of publishing in seconds, `Math.round(Date.now() / 1000)` if undefined |
| author | `Author` | Author metadata for the edit. Role checks authenticate the signer; a claimed author address alone does not grant permissions |
| signer | `Signer` | Signer of the community edit, must match an `owner` or `admin` entry in `community.roles`; owner-exclusive fields require `owner` |
| communityEdit | `CommunityEditOptions` | The public properties to edit, see [`CommunityEditOptions`](#communityeditoptions) for the fields and [Community roles and permissions](#community-roles-and-permissions) for which roles may edit them. Private `settings` cannot be edited through this publication |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<CommunityEdit>` | A `CommunityEdit` instance |

#### Example

```js
const createCommunityEditOptions = {communityName: 'news.bso', communityEdit: {title: 'New title'}}
const communityEdit = await pkc.createCommunityEdit(createCommunityEditOptions)
communityEdit.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  communityEdit.publishChallengeAnswers({ challengeAnswers })
})
communityEdit.on('challengeverification', console.log)
await communityEdit.publish()
```

### `pkc.createCommunityQuery(createCommunityQueryOptions)`

> Create a `CommunityQuery` instance, which reads private community data, such as a mod queue the community does not publish. A `CommunityQuery` is a regular `Publication`: it is published once and goes through the challenge handshake, and the community stores nothing. The community answers in the challenge verification, encrypted to a key made for this one query (`communityQuery.encryption`), and the answer lands on `communityQuery.result`. The private half of that key exists only in memory on the instance, so keep `communityQuery.result`, not the encrypted `queryResult`: an instance recreated from JSON cannot decrypt it. See [docs/protocol/community-queries.md](docs/protocol/community-queries.md).

A community's record says what can be asked. When `community.queries.modQueue` is present, its mod queue is private: `community.modQueue` stays empty, `community.queries.modQueue.roles` are the roles that may ask, and `community.queries.modQueue.stateId` changes whenever the queue does, so a client only needs to publish a new query when that value differs from the `stateId` of its last answer.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createCommunityQueryOptions | `CreateCommunityQueryOptions` | The community query to create |

##### CreateCommunityQueryOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| communityAddress | `string` or `undefined` | `Address` of the community (derived from `communityName` or `communityPublicKey` if not provided). Providing both `communityPublicKey` and `communityName` is recommended for speed |
| communityPublicKey | `string` or `undefined` | IPNS public key of the community (can identify the community instead of `communityAddress`) |
| communityName | `string` or `undefined` | Domain name of the community, e.g. `'memes.bso'` (can identify the community instead of `communityAddress`) |
| timestamp | `number` or `undefined` | Time of publishing in seconds, `Math.round(Date.now() / 1000)` if undefined |
| author | `Author` | Author metadata for the query. Role checks authenticate the signer; a claimed author address alone does not grant permissions |
| signer | `Signer` | Signer of the query. Its key must hold a role the community allows for the query. It only says who is asking: the answer is encrypted to another key, made for the query |
| query | `{name: string, options?: object}` | The query to ask, one per publication. `name` picks it and `options` carries what it takes. The only query is `modQueue`, which takes no options. If the community does not answer it, or the signer has no role for it, the request is refused and `challengeVerification.reason` names it |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<CommunityQuery>` | A `CommunityQuery` instance |

#### Example

```js
const community = await pkc.createCommunity({name: 'news.bso'})
await community.update()
// later, once the record is loaded
if (community.queries?.modQueue?.roles.includes(myRole)) {
  // remember what the record showed when asking, and the stateId of the answer below: ask again only once
  // community.queries.modQueue.stateId is neither of the two
  const stateIdInRecordWhenAsked = community.queries.modQueue.stateId
  const communityQuery = await pkc.createCommunityQuery({communityName: 'news.bso', signer, query: {name: 'modQueue'}})
  communityQuery.on('challengeverification', async (challengeVerification) => {
    if (!challengeVerification.challengeSuccess) return console.log(challengeVerification.reason)
    const modQueue = communityQuery.result // same API as community.modQueue, getPage() decrypts
    // an empty queue has no page
    if (modQueue.pageCids.pendingApproval) {
      const page = await modQueue.getPage({cid: modQueue.pageCids.pendingApproval})
      console.log(page.comments)
    }
    console.log(stateIdInRecordWhenAsked, communityQuery.raw.queryResult.stateId)
  })
  await communityQuery.publish()
}
```

### `pkc.createComment(createCommentOptions)`

> Create a `Comment` instance. Posts/Replies are also comments. Should update itself on update events after `Comment.update()` is called if `CreateCommentOptions.cid` exists.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createCommentOptions | `CreateCommentOptions` | The comment to create |

##### CreateCommentOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| communityAddress | `string` or `undefined` | `Address` of the community (derived from `communityName` or `communityPublicKey` if not provided). Providing both `communityPublicKey` and `communityName` is recommended for speed |
| communityPublicKey | `string` or `undefined` | IPNS public key of the community (can identify the community instead of `communityAddress`) |
| communityName | `string` or `undefined` | Domain name of the community, e.g. `'memes.bso'` (can identify the community instead of `communityAddress`) |
| timestamp | `number` or `undefined` | Time of publishing in seconds, `Math.round(Date.now() / 1000)` if undefined |
| author | `Author` | Author of the comment |
| signer | `Signer` | Signer of the comment |
| parentCid | `string` or `undefined` | The parent comment CID, undefined if comment is a post, same as postCid if comment is top level |
| postCid | `string` or `undefined` | The CID of the post the reply is under, required when `parentCid` is set, undefined if comment is a post |
| content | `string` or `undefined` | Content of the comment, link posts have no content |
| title | `string` or `undefined` | If comment is a post, it needs a title |
| link | `string` or `undefined` | If comment is a post, it might be a link post |
| spoiler | `boolean` or `undefined` | Hide the comment thumbnail behind spoiler warning |
| nsfw | `boolean` or `undefined` | Mark the comment as not safe for work |
| flairs | `Flair[]` or `undefined` | Author or mod chosen colored labels for the comment |
| linkWidth, linkHeight, linkHtmlTagName, quotedCids, crosspost, gallery | | See `Comment` in the [schema](#schema) |
| challengeRequest | `ChallengeRequest` or `undefined` | Optional properties to pass to `ChallengeRequestPubsubMessage` |
| cid | `string` or `undefined` | (Not for publishing) Gives access to `Comment.on('update')` for a comment already fetched |
| ...comment | `any` | `CreateCommentOptions` can also initialize any property on the `Comment` instance |

##### ChallengeRequest

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| challengeAnswers | `{[challengeIndex: string]: string}` or `undefined` | Optional pre-answers to community.challenges, keyed by challenge index. A challenge with no key has no pre-answer |
| challengeCommentCids | `string[]` or `undefined` | Optional comment cids for community.challenges related to author karma/age in other communities |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<Comment>` | A `Comment` instance |

#### Example

```js
const comment = await pkc.createComment(createCommentOptions)
comment.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  comment.publishChallengeAnswers({ challengeAnswers })
})
comment.on('challengeverification', console.log)
await comment.publish()

// initialize any property on the Comment instance
const comment = await pkc.createComment({
  cid: 'Qm...',
  content: 'My first post',
  locked: true,
  upvoteCount: 100,
  replies: {
    pages: {
      best: {
        nextCid: 'Qm...',
        comments: [{content: 'My first reply', ...reply}]
      }
    },
    pageCids: {new: 'Qm...', old: 'Qm...', ...pageCids}
  }
})
console.log(comment.content) // prints 'My first post'
console.log(comment.locked) // prints true
console.log(comment.upvoteCount) // prints 100
console.log(comment.replies.pages.best.comments[0].content) // prints 'My first reply'
```

### `pkc.createCommentEdit(createCommentEditOptions)`

> Create a `CommentEdit` instance, which can be used by authors to edit their own comments. A `CommentEdit` must still be published and go through a challenge handshake.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createCommentEditOptions | `CreateCommentEditOptions` | The comment edit to create |

##### CreateCommentEditOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| communityAddress | `string` or `undefined` | `Address` of the community (derived from `communityName` or `communityPublicKey` if not provided). Providing both `communityPublicKey` and `communityName` is recommended for speed |
| communityPublicKey | `string` or `undefined` | IPNS public key of the community (can identify the community instead of `communityAddress`) |
| communityName | `string` or `undefined` | Domain name of the community, e.g. `'memes.bso'` (can identify the community instead of `communityAddress`) |
| commentCid | `string` | The comment CID to be edited (don't use 'cid' because eventually CommentEdit.cid will exist) |
| timestamp | `number` or `undefined` | Time of publishing in seconds, `Math.round(Date.now() / 1000)` if undefined |
| author | `Author` | Author of the `CommentEdit` publication, must be original author. Not used to edit the `comment.author` property, only to authenticate the `CommentEdit` publication |
| signer | `Signer` | Signer of the edit, must be original author |
| content | `string` or `undefined` | Edited content of the comment |
| deleted | `boolean` or `undefined` | Edited deleted status of the comment |
| flairs | `Flair[]` or `undefined` | Edited flairs of the comment |
| spoiler | `boolean` or `undefined` | Edited spoiler of the comment |
| nsfw | `boolean` or `undefined` | Edited nsfw status of the comment |
| reason | `string` or `undefined` | Reason of the edit |
| challengeRequest | `ChallengeRequest` or `undefined` | Optional properties to pass to `ChallengeRequestPubsubMessage` |

##### ChallengeRequest

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| challengeAnswers | `{[challengeIndex: string]: string}` or `undefined` | Optional pre-answers to community.challenges, keyed by challenge index. A challenge with no key has no pre-answer |
| challengeCommentCids | `string[]` or `undefined` | Optional comment cids for community.challenges related to author karma/age in other communities |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<CommentEdit>` | A `CommentEdit` instance |

#### Example

```js
const commentEdit = await pkc.createCommentEdit(createCommentEditOptions)
commentEdit.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  commentEdit.publishChallengeAnswers({ challengeAnswers })
})
commentEdit.on('challengeverification', console.log)
await commentEdit.publish()
```

### `pkc.createCommentModeration(createCommentModerationOptions)`

> Create a `CommentModeration` instance, which can be used by moderators to remove comments. A `CommentModeration` must still be published and go through a challenge handshake.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createCommentModerationOptions | `CreateCommentModerationOptions` | The comment moderation to create |

##### CreateCommentModerationOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| communityAddress | `string` or `undefined` | `Address` of the community (derived from `communityName` or `communityPublicKey` if not provided). Providing both `communityPublicKey` and `communityName` is recommended for speed |
| communityPublicKey | `string` or `undefined` | IPNS public key of the community (can identify the community instead of `communityAddress`) |
| communityName | `string` or `undefined` | Domain name of the community, e.g. `'memes.bso'` (can identify the community instead of `communityAddress`) |
| commentCid | `string` | The comment CID to be edited (don't use 'cid' because eventually CommentEdit.cid will exist) |
| timestamp | `number` or `undefined` | Time of publishing in seconds, `Math.round(Date.now() / 1000)` if undefined |
| author | `Author` | Author of the `CommentModeration` publication, must be moderator. Not used to edit the `comment.author` property, only to authenticate the `CommentModeration` publication |
| signer | `Signer` | Signer of the edit, must be moderator |
| commentModeration | `CommentModerationOptions` | The comment moderation options |
| challengeRequest | `ChallengeRequest` or `undefined` | Optional properties to pass to `ChallengeRequestPubsubMessage` |

##### CommentModerationOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| flairs | `Flair[]` or `undefined` | Edited flairs of the comment |
| spoiler | `boolean` or `undefined` | Edited spoiler of the comment |
| nsfw | `boolean` or `undefined` | Edited nsfw status of the comment |
| reason | `string` or `undefined` | Reason of the edit |
| pinned | `boolean` or `undefined` | Edited pinned status of the comment |
| locked | `boolean` or `undefined` | Edited locked status of the comment |
| archived | `boolean` or `undefined` | Edited archived status of the comment |
| approved | `boolean` or `undefined` | Approving a comment that's pending approval |
| removed | `boolean` or `undefined` | Edited removed status of the comment |
| purged | `boolean` or `undefined` | Purged status of the comment |
| author | `CommentModerationAuthorOptions` or `undefined` | Edited author property of the comment |

##### CommentModerationAuthorOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| banExpiresAt | `number` or `undefined` | Bans the comment's author until this timestamp (seconds) and marks this comment as the one the ban was for. A timestamp in the past lifts the ban and keeps the mark, `0` removes the mark and leaves the ban as it is. See [Banning an author](#banning-an-author) |
| flairs | `Flair[]` or `undefined` | Edited flairs of the comment author |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<CommentModeration>` | A `CommentModeration` instance |

#### Example

```js
const commentModeration = await pkc.createCommentModeration(createCommentModerationOptions)
commentModeration.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  commentModeration.publishChallengeAnswers({ challengeAnswers })
})
commentModeration.on('challengeverification', console.log)
await commentModeration.publish()
```

#### Banning an author

A ban is published on one of the author's comments, through `commentModeration.author.banExpiresAt`. It has two effects, which are published as two separate fields of `CommentUpdate`:

| Field | What it says | Where it appears |
| ---- | ---- | ---- |
| `author.community.banExpiresAt` | The author's latest ban in the community. The author cannot publish while it is in the future | On the author's comments (all of them unless the community uses a pseudonymity mode) |
| `authorBanExpiresAt` | A mod banned the author from this comment | Only on the comment the ban was published on |

`commentModeration.author.banExpiresAt` takes three kinds of value:

| Value | The author's ban | `authorBanExpiresAt` on that comment |
| ---- | ---- | ---- |
| A timestamp in the future | Banned until then | Set to the timestamp |
| A timestamp in the past | Lifted | Stays, and its value becomes the past timestamp |
| `0` | Unchanged | Removed |

The two fields are independent. `authorBanExpiresAt` follows the newest moderation on that one comment that carries a `banExpiresAt`, and a `0` there removes it. `author.community.banExpiresAt` follows the newest moderation across all of the author's comments that carries a timestamp, and skips every `0`. So `0` only ever removes a label, and only a timestamp changes the ban. `0` is an input only, neither published field is ever `0`.

| To do this | Publish on | `author.banExpiresAt` |
| ---- | ---- | ---- |
| Ban the author and label the comment | The offending comment | A timestamp in the future |
| Change the length of the ban | The labelled comment | The new timestamp |
| Unban and keep the label | The labelled comment | A timestamp in the past |
| Remove a label and keep the ban | The labelled comment | `0` |
| Move the label to another comment | Both comments, in either order | A future timestamp on the right one, `0` on the wrong one |
| Undo a mistaken ban | The labelled comment, twice | A timestamp in the past, then `0` |

`author.community.banExpiresAt` is never removed. After an unban, or after a ban runs out, it keeps the past timestamp.

What a client showing a "user was banned for this post" label should know:

- Rely only on the presence of `authorBanExpiresAt`. It stays after the ban runs out, and an unban published on the same comment leaves a timestamp in the past in it.
- For whether the author is banned right now, compare `author.community.banExpiresAt` with the current time. Its presence alone is not enough, because it keeps a past timestamp once the ban is over.
- Send `author.banExpiresAt` only when the mod is banning from that comment. Every moderation that carries a timestamp marks its comment, so pre-filling the field from `author.community.banExpiresAt` when a mod removes or locks another comment of a banned author marks that comment too.
- `0` removes the label only from the comment it is published on, and does nothing on a comment that has none. It is the way to clear a label that should not be there, with no effect on the ban.
- An unban is a timestamp in the past, and it marks the comment it is published on like any other timestamp. Publish it on the comment that already carries the label. Published on another comment, it lifts the ban but gives that comment a label too, which a `0` on it then clears.
- To undo a ban completely, publish the past timestamp first and the `0` second, on the same comment. In the other order the unban puts the label back, and one more `0` clears it. The author is unbanned either way.

```js
const banUntil = (days) => Math.round(Date.now() / 1000) + days * 24 * 60 * 60
const moderateAuthor = async (commentCid, banExpiresAt) => {
  const moderation = await pkc.createCommentModeration({ communityAddress, commentCid, signer, commentModeration: { author: { banExpiresAt } } })
  await moderation.publish()
}

await moderateAuthor(offendingCommentCid, banUntil(7)) // ban for a week, the comment gets authorBanExpiresAt
await moderateAuthor(offendingCommentCid, Math.round(Date.now() / 1000) - 1) // lift the ban, the comment keeps authorBanExpiresAt
await moderateAuthor(offendingCommentCid, 0) // the comment loses authorBanExpiresAt, the ban is not touched
```

### `pkc.createVote(createVoteOptions)`

> Create a `Vote` instance. `Vote` inherits from `Publication`, like `Comment`, so has the same API.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createVoteOptions | `CreateVoteOptions` | The vote to create |

##### CreateVoteOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| communityAddress | `string` or `undefined` | `Address` of the community (derived from `communityName` or `communityPublicKey` if not provided). Providing both `communityPublicKey` and `communityName` is recommended for speed |
| communityPublicKey | `string` or `undefined` | IPNS public key of the community (can identify the community instead of `communityAddress`) |
| communityName | `string` or `undefined` | Domain name of the community, e.g. `'memes.bso'` (can identify the community instead of `communityAddress`) |
| commentCid | `string` | The comment or post to vote on |
| timestamp | `number` or `undefined` | Time of publishing in seconds, `Math.round(Date.now() / 1000)` if undefined |
| author | `Author` | Author of the comment, will be needed for voting with NFTs or tokens |
| vote | `1` or `0` or `-1` | 0 is for resetting a vote |
| signer | `Signer` | Signer of the vote |
| challengeRequest | `ChallengeRequest` or `undefined` | Optional properties to pass to `ChallengeRequestPubsubMessage` |

##### ChallengeRequest

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| challengeAnswers | `{[challengeIndex: string]: string}` or `undefined` | Optional pre-answers to community.challenges, keyed by challenge index. A challenge with no key has no pre-answer |
| challengeCommentCids | `string[]` or `undefined` | Optional comment cids for community.challenges related to author karma/age in other communities |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<Vote>` | A `Vote` instance |

#### Example

```js
const vote = await pkc.createVote(createVoteOptions)
vote.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  vote.publishChallengeAnswers({ challengeAnswers })
})
vote.on('challengeverification', console.log)
await vote.publish()
```

### `pkc.createSigner(createSignerOptions)`

> Create a `Signer` instance to be used in `CreateCommentOptions`.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| createSignerOptions | `CreateSignerOptions` or `undefined` | The options of the signer |

##### CreateSignerOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| privateKey | `string` or `undefined` | If undefined, generate a random `privateKey` |
| type | `string` | Required if `privateKey` defined, only `'ed25519'` for now |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<Signer>` | A `Signer` instance |

#### Example

```js
const newRandomSigner = await pkc.createSigner()
const signerFromPrivateKey = await pkc.createSigner({privateKey: 'AbCd...', type: 'ed25519'})
```

### `pkc.communities`

> The communities stored locally (or, over RPC, on the RPC server), as `{ name?: string, publicKey: string, address: string, started: boolean }[]`. Listen for changes with the `communitieschange` event.

| Field | Type | Description |
| -------- | -------- | -------- |
| `name` | `string` (optional) | The community's domain name, e.g. `memes.bso`. Absent for a community without a name |
| `publicKey` | `string` | The community's IPNS public key, its identity |
| `address` | `string` | Runtime-only, computed the same way as `community.address`: `name` when there is one, else `publicKey`. It is not sent over the RPC wire, each side computes it |
| `started` | `boolean` | Whether the community is running, the same check as `community.started`: a live PKC instance on the `dataPath` has it started, in this process or another one. A start or stop by another process shows up within about two seconds |

The list updates when a community is created, deleted, renamed, started or stopped. Run one process with the RPC server and have other processes connect to it, rather than sharing a `dataPath` between processes.

#### Example

```js
// start all the communities you own and have stored locally
for (const { address, publicKey, started } of pkc.communities) {
  if (started) continue
  const community = await pkc.createCommunity({publicKey})
  console.log('starting', address) // same as community.address
  await community.start()
}
```

### `pkc.getLogs(query)`

> The log lines this instance captured, filtered by identifier tags, a regex and a time range, or, with `rpcUrl`, the lines an RPC server captured. Every logger in pkc-js is a child of the instance's root (`pkc.logger`, from `@pkcprotocol/pkc-logger`), so a line lands in that root's in-memory buffer with the tags of the object that logged it. Capture follows the `DEBUG` namespace selection: a line whose namespace is not enabled costs nothing and is not kept, so enable `DEBUG=pkc-js*` (or a narrower pattern) to fill the buffer. The buffer and the listeners attached to `pkc.logger` outlive `pkc.destroy()`.

#### Parameters

| Name | Type | Description |
| -------- | -------- | -------- |
| `query.tags` | `Record<string, string>` (optional) | Every listed key must be present on the line with exactly that value (AND). Keys are matched exactly, so one cid takes up to three queries: `{tags: {cid}}` for the comment's own lines, `{tags: {parentCid: cid}}` for its replies' lines that concern it and `{tags: {commentCid: cid}}` for the votes, edits and moderations that target it |
| `query.regex` | `{source: string, flags?: string}` (optional) | Tested against `namespace + " " + msg`. Compiled before anything is read, locally and on the server, so an invalid pattern throws `ERR_INVALID_LOG_QUERY`. Trusted input: a backtracking pattern runs synchronously, so never forward one from an untrusted source |
| `query.since`, `query.until` | `number` (optional) | Inclusive bounds on the line's epoch milliseconds |
| `query.limit` | `number` (optional) | Max lines returned, default 1000, cap 10000 |
| `query.cursor`, `query.order` | `number`, `"asc"` or `"desc"` (optional) | Resume after (`asc`, the default) or before (`desc`) a `seq`; pass the previous result's `nextCursor` |
| `query.rpcUrl` | `string` (optional) | Read that RPC server's buffer instead of the local one, through its `getLogs` method. Must equal one of this instance's `pkcRpcClientsOptions` as an exact string (no normalization), otherwise `ERR_PKC_NOT_CONNECTED_TO_RPC` with the configured URLs in `details`. The server serves only its own buffer and rejects an `rpcUrl` in its own params, so a call is never chained to a third daemon |

The tag keys pkc-js sets:

| Key | On |
| -------- | -------- |
| `challengeIndex` | The `log` argument of a challenge file's factory, `getChallenge()` and `validateChallengeSettings()`: the entry's position in `settings.challenges`, as a string |
| `publicKey` | A community's lines: start, the update loop, each challenge exchange, edit, delete and settings calls, the community's db handler, page generator, pages and clients, and the challenge and page sort files it loads (their `log` argument). Also an RPC server's lines about that community, except its auto-start lines for a community with a name, which carry `name` only (the key is not known yet there) |
| `name` | The same lines as `publicKey`, when the community has a name: the name the instance is addressed by, set before a resolver has confirmed it (see `nameResolved`), and replaced on a rename. Also the `log` argument of a name resolver's `resolve()`, where it is the name being resolved, a community's or an author's |
| `signature` | A publication's lines, from signing or receipt on: `publish()` on the client side, and each exchange on the community side (`challenge-exchange` namespace), including `getChallenge()`'s `log` |
| `authorPublicKey` | The same lines as `signature`: the key that signed the publication (`signature.publicKey`), or the local `signer.publicKey` on the instance that holds the signer |
| `communityPublicKey`, `communityName` | A publication's lines on the publishing or loading side, once each field is known: the community the comment, vote, edit or moderation belongs to. The community's own lines carry `publicKey` and `name` instead, so one community takes two queries, `{tags: {publicKey}}` and `{tags: {communityPublicKey}}`, and two more for a community with a name, which return the lines logged before its key was known: `{tags: {name}}` (an RPC server's auto-start lines, a community created by name before its first record) and `{tags: {communityName}}` (a publication created with the name only) |
| `cid` | A comment's lines once its cid is known: after the challenge verification on publish, and around its update loop. On the community side, the rest of the comment's exchange once it is stored. Also an RPC server's lines about a comment-update subscription |
| `commentCid` | A vote's, comment edit's or comment moderation's lines, on both sides of the exchange: the comment it targets |
| `parentCid` | A reply's lines that also concern its parent: fetching the update from the parent's pages, the post's update event |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<{entries: LogEntry[], nextCursor?: number}>` | `entries` are frozen `{seq, time, level, namespace, msg, tags}` records, oldest first unless `order: "desc"`; `nextCursor` is the last returned `seq`, absent when nothing matched |

Errors: `ERR_INVALID_LOG_QUERY` for an invalid regex, an unknown field or a value out of range, before anything is scanned; `ERR_PKC_NOT_CONNECTED_TO_RPC` for an `rpcUrl` that is not configured.

The shared libp2p-js client (`libp2pJsClientsOptions[].key`) is created once per key and reused by every instance that names it; its lines go to the buffer of the instance that created it, so a later instance reusing the client does not see them in its own `getLogs()`.

#### Example

```js
// DEBUG=pkc-js* node script.js
const { entries } = await pkc.getLogs({ tags: { publicKey: community.publicKey }, regex: { source: "challenge" } })
for (const entry of entries) console.log(new Date(entry.time).toISOString(), entry.namespace, entry.msg)

// the same, on the RPC daemon this instance is connected to
const remote = await pkc.getLogs({ tags: { cid: comment.cid }, rpcUrl: pkc.pkcRpcClientsOptions[0] })

// a host that wants a file: listen on the root, the entries also reach the buffer
const stop = pkc.logger.addListener((entry) => fileStream.write(JSON.stringify(entry) + "\n"))
```

### `pkc.getDefaults()` *(not yet implemented)*

> Get the default global PKC settings, e.g. the default multisubs like p/all, p/dao, etc.

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<PKCDefaults>` | A `PKCDefaults` instance. |

#### Example

```js
const pkcDefaults = await pkc.getDefaults()
const allMultisub = await pkc.getMultisub(pkcDefaults.multisubAddresses.all)
const allCommunityAddresses = allMultisub.map(community => community.address)
console.log(allCommunityAddresses)
```

## PKC Events
The PKC events.

### `communitieschange`

> `pkc.communities` property changed: a community was created, deleted, renamed, started or stopped.

#### Emits

| Type | Description |
| -------- | -------- |
| `{ communities: { name?: string, publicKey: string, address: string, started: boolean }[] }` | The new `pkc.communities` property |

## Community API
The community API for getting community updates, or creating, editing, running a community as an owner.

### Community roles and permissions

`community.roles` maps author identities to roles with different permissions. The following table describes the built-in checks on signed publications:

| Action over pubsub | `moderator` | `admin` | `owner` |
| --- | --- | --- | --- |
| Publish `CommentModeration`, such as removing comments, locking posts, or approving pending comments | Yes | Yes | Yes |
| Publish `CommunityEdit` for public properties such as `title`, `description`, `rules`, and `features` | No | Yes | Yes |
| Publish `CommunityEdit` containing `roles` | No | No | Yes |
| Publish `CommunityEdit` containing the community domain, `name` or its legacy alias `address` | No | No | Yes |
| Publish `CommunityEdit` containing private `settings` | No | No | No |

Role keys may be key-derived author addresses or domains. The node matches them against the publication's signer, not a freely claimed `author.address`. A domain role key must match the wire `author.name` and resolve to the signing key. See [Author identity in excludes, roles and address lists](docs/protocol/challenge-flow.md#author-identity-in-excludes-roles-and-address-lists).

These permissions do not bypass the challenge handshake. Operators can configure `settings.challenges[].exclude[].roles` to exempt particular roles from a challenge. All three built-in roles also allow replies and author edits under locked posts, but not votes, and are exempt from community pseudonymization.

#### Role ownership and node control

An `owner` entry in `community.roles` does not itself provide the community's private key or privileged access to its hosting node. `community.edit()` on a `LocalCommunity`, or its privileged RPC equivalent, edits the hosted community directly without authenticating an author against this role table. Private `settings`, including challenge configuration, must be changed through that path; even a role owner cannot publish them through `createCommunityEdit()`. Starting, stopping, and deleting a hosted community are likewise node-management operations, not powers granted by a role entry.

The owner-only check is field-specific, not a general category for destructive changes. It covers `roles` and the community domain, which is the `name` field or its legacy alias `address` (the node rewrites `address` into `name` before applying the edit). Every other public field accepted by `CommunityEditOptions` is editable by admins as well, while private `settings` is rejected over pubsub for every role.

The enforced boundaries live in `checkCommunityEditPublication` in [`publication-validation.ts`](src/runtime/node/community/local-community/publication-validation.ts), the `CommunityEditOptionsSchema` in [`schema.ts`](src/community/schema.ts), and the `Editing a sub remotely as a admin` and `Editing a sub remotely as an owner` suites in [`community.edit.publication.test.ts`](test/node-and-browser/publications/community-edit/community.edit.publication.test.ts).

### `community.edit(communityEditOptions)`

> Edit the content/information of a community hosted in your local database, or on the node you control through RPC. This requires access to the hosting node; an `owner` entry in `community.roles` alone is not sufficient. To publish permitted public edits as a role owner or admin, use [`pkc.createCommunityEdit()`](#pkccreatecommunityeditcreatecommunityeditoptions).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| community | `CommunityEditOptions` | The content/information of the community |

##### CommunityEditOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| name | `string` or `undefined` | Crypto domain of the community, e.g. `'memes.bso'`. Changing it renames the community (its address and DB move to the new name) and hides the comments signed with the old name; `undefined` drops the name and the address becomes the public key, see [Changing a community's name](docs/protocol/names-and-addresses.md#changing-a-communitys-name). Owner-only over pubsub, see [Community roles and permissions](#community-roles-and-permissions) |
| address | `string` or `undefined` | Legacy alias of `name`, kept for backward compatibility: a domain passed here is applied as `name`, the community's public key drops the name. Passing both `name` and `address` with different values throws `ERR_COMMUNITY_EDIT_NAME_AND_ADDRESS_MISMATCH`, see [Changing a community's name](docs/protocol/names-and-addresses.md#changing-a-communitys-name) |
| title | `string` or `undefined` | Title of the community |
| description | `string` or `undefined` | Description of the community |
| rules | `string[]` or `undefined` | Rules of the community |
| roles | `{[authorAddress: string]: CommunityRole}` or `undefined` | Author identities assigned `owner`, `admin`, or `moderator`; see [Community roles and permissions](#community-roles-and-permissions) |
| pubsubTopic | `string` or `undefined` | The string to publish to in the pubsub, a public key of the community owner's choice |
| features | `CommunityFeatures` or `undefined` | The features of the community |
| suggested | `CommunitySuggested` or `undefined` | The suggested client settings for the community |
| flairs | `{[key: 'post' or 'author']: Flair[]}` or `undefined` | The list of flairs (colored labels for comments or authors) authors or mods can choose from |
| settings | `CommunitySettings` or `undefined` | The private community.settings property of the community, not shared in the community IPNS |

`community.pageSorts` is read-only and cannot be passed to `community.edit()`: it is what the community publishes about its configured page sorts (`settings.pages`), keyed by sort name per scope: `{ posts?: {[sortName]: { name?, description?, publicOptions? }}, replies?: ... }`. `publicOptions` is the full option set the sort runs with (reserved options included) minus `privateOptions`, so a client that installed the same package can re-sort a page locally with its `score` (see "Client side" in [docs/protocol/page-sorts.md](docs/protocol/page-sorts.md)). Absent when `settings.pages` is unset.

##### CommunitySettings

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| fetchThumbnailUrls | `boolean` or `undefined` | Fetch the thumbnail URLs of comments `comment.link` property, could reveal the IP address of the community node |
| fetchThumbnailUrlsProxyUrl | `string` or `undefined` | The HTTP proxy URL used to fetch thumbnail URLs |
| challenges | `CommunityChallengeSetting[]` or `undefined` | The challenges an author has to pass to publish, an empty array removes all challenges. See [docs/protocol/challenge-settings.md](docs/protocol/challenge-settings.md) |
| maxPendingApprovalCount | `number` or `undefined` | Most comments kept waiting for a mod's approval, the oldest is dropped once the count is hit. Defaults to `500` |
| purgeDisapprovedCommentsOlderThan | `number` or `undefined` | Seconds after which a disapproved comment is purged from the community |
| disablePubsubChallengeExchange | `boolean` or `undefined` | Make the community read-only over the network. The node stops subscribing to the challenge/publication pubsub topic and the published record omits `pubsubTopic`, so clients know not to attempt a challenge exchange and fail fast with `ERR_COMMUNITY_CHALLENGE_EXCHANGE_DISABLED`. The owner can still publish through the local shortcut (same process or through the RPC server running the community). The configured `community.pubsubTopic` is kept while the setting is on, including across a restart, and is published again as-is when the setting is turned off |
| modQueue | `{visibility: 'private' \| 'public'}` | Whether the comments waiting for approval are published. `'public'` publishes them in `community.modQueue`, readable by anyone. `'private'` keeps them out of the record and serves them through [`pkc.createCommunityQuery()`](#pkccreatecommunityquerycreatecommunityqueryoptions) to the roles in `queries.modQueue.roles`. Always set on a community: creation and every edit that carries `settings` store it, as `'private'` when it is left out, so only a written `'public'` publishes the queue. A community created with this version starts private; one that existed before keeps a public queue. `'private'` cannot be combined with `disablePubsubChallengeExchange`: a community created with that setting defaults to `'public'`, and an edit that turns it on has to say `'public'` itself or is refused. See [docs/protocol/community-queries.md](docs/protocol/community-queries.md) |
| queries | `{modQueue?: {roles?: string[]}}` or `undefined` | Who may ask each query of [`pkc.createCommunityQuery()`](#pkccreatecommunityquerycreatecommunityqueryoptions). `queries.modQueue.roles` are the roles that may read a private mod queue, every role (`owner`, `admin`, `moderator`) when omitted. It does not decide whether the queue is private: `modQueue.visibility` does, and the `modQueue` query is answered only while it is `'private'` |
| pages | `CommunityPagesSettings` or `undefined` | Which page sorts to generate and which to embed in the record, per scope: `{ posts?: CommunityPageSortSetting[], replies?: CommunityPageSortSetting[] }`. Unset generates today's default sorts. Any change regenerates every CommentUpdate. See [docs/protocol/page-sorts.md](docs/protocol/page-sorts.md) |

##### CommunityPageSortSetting

One entry of `settings.pages.posts` / `settings.pages.replies`, mirroring `CommunityChallengeSetting`:

| Name | Type | Description |
| ---- | ---- | ----------- |
| name | `string` or `undefined` | (only if path is undefined) The key in `PKC.pageSorts`: a built-in (`hot`, `new`, `old`, `best`, `top`, `topHour`, `topDay`, `topWeek`, `topMonth`, `topYear`, `topAll`, `active`, `controversial`, `newFlat`, `oldFlat`) or a registered package |
| path | `string` or `undefined` | (only if name is undefined) The path to the page sort js file |
| sortName | `string` or `undefined` | The key this entry publishes under (`posts.pages` / `posts.pageCids` / `community.pageSorts`, or `replies.*`), replacing the file's own `sortName`. Lets one file be listed more than once per scope, e.g. `{ name: "top", sortName: "topFortnight", options: { maxAge: "2w" } }`. Two entries of a scope resolving to the same key are rejected. Any non-empty string except `__proto__`, `constructor`, `prototype` and the other keys a plain object inherits (`toString`, `valueOf`, ...) |
| options | `{[optionName: string]: string}` or `undefined` | Options passed to the file. `maxAge` (`"7d"`, `"2w"`), `pinnedFirst` (`"true"`/`"false"`) and the `exclude*` moderation flags are reserved options every sort accepts |
| preloaded | `boolean` or `undefined` | Embed this sort's first page in the record (`posts.pages` / `commentUpdate.replies.pages`). Default `false`; the first preloaded entry is the client's default sort |
| privateOptions | `string[]` or `undefined` | Option names withheld from the public `community.pageSorts`; everything else the sort runs with is published. Package options only: a reserved option (`maxAge`, `pinnedFirst`, `exclude*`) cannot be private |

#### Example

```js
// TODO
```

### `community.start()`

> Start listening for new posts on the pubsub, and publishing them in the community's IPNS record. Only usable if the community database corresponding to `community.address` exists locally  (ie. you are the community owner).

A publishing cycle that fails emits `error` and the community tries again on its next cycle. When the cause was a request to the Kubo RPC that could not connect, broke, or got no answer in time, the error is `ERR_KUBO_RPC_CONNECTION_FAILED`, with `details.retriableError: true`, `details.kuboRpcUrl` and the original error in `details.error`, and `startedState` is `'waiting-retry'` rather than `'failed'`. Comments that are updating through the community keep updating after it.

#### Example

```js
const options = {
  title: 'Your community title'
}
const community = await pkc.createCommunity(options)
// edit the community info in the database
await community.edit({
  title: 'Memes',
  description: 'Post your memes here.',
  pubsubTopic: '12D3KooW...'
})
// start publishing updates/new posts
await community.start()
```

### `community.stop()`

> Stop polling the network for new community updates started by community.update(). Also stop listening for new posts on the pubsub started by community.start(), and stop publishing them.

Always `await` both `community.update()` and `community.stop()`. In particular, wait for `stop()` to finish before calling `update()` again on the same instance: an `update()` made while `stop()` is still running can be ignored or undone by it, which leaves the instance without updates.

### `community.update()`

> Start polling the network for new posts published in the community, update itself and emit the 'update' event. Only usable if community.address exists.

Attach your `update` and `error` listeners before calling `update()`, as in the examples below. Some events can be delivered while `update()` is still resolving (for example the initial snapshot of a community that is already updating, or a warm-start update on the default transport), so a listener attached afterwards can miss them. The one exception is events the server emitted while subscribing over PKC RPC (fresh subscriptions made by `community.update()`, `comment.update()`, `publish()`, and `community.start()`): those are delivered on a later tick, so even a listener attached immediately after the awaited call resolves, before yielding to the event loop, still receives them. This also means properties populated by those events (for example `community.updatedAt` after `update()`) may not be set yet when the call resolves; react to the events rather than reading properties synchronously afterwards. If a community has no `error` listener of its own, its errors bubble up to the `pkc` instance's `error` event instead.

#### Example

```js
const options = {
  address: '12D3KooW...'
}
const community = await pkc.createCommunity(options)
community.on('update', async (updatedCommunityInstance) => {
  console.log(updatedCommunityInstance)

  // if you want to stop polling for new updates after only the first one
  await community.stop()
})
community.on('error', (error) => {
  console.error(error)
})
await community.update()
```

### `community.export(options?)`

> Write a backup of the community's database to a sqlite file. Only usable by the community owner: a read-only `RemoteCommunity` throws `ERR_COMMUNITY_NOT_LOCAL`. The promise resolves with an `exportId` once the export is queued; the copy itself runs in the background. Follow it through `community.exports` and the `exportschange` event, which both carry the community's export records. The full behaviour, including the RPC methods and the download endpoint of an RPC server, is in [`src/rpc/EXPORT_COMMUNITY_SPEC.md`](src/rpc/EXPORT_COMMUNITY_SPEC.md).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| options | `ExportCommunityUserOptions` or `undefined` | Options of the export |

##### ExportCommunityUserOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| includePrivateKey | `boolean` or `undefined` | Keep the community signer's private key in the file. Defaults to `false`, which removes it. An RPC server started with `allowPrivateKeyExport: false` refuses `true` |
| exportPath | `string` or `undefined` | Where to write the file. Defaults to `<dataPath>/exports/<exportId>.sqlite`. Not available over RPC (`ERR_EXPORT_PATH_NOT_SUPPORTED_OVER_RPC`) |
| signal | `AbortSignal` or `undefined` | Aborting it cancels the export; this is the only way to cancel one |

#### Returns

`Promise<{ exportId: string }>`

##### CommunityExportRecord

Each entry of `community.exports` and of the `exportschange` payload:

| Name | Type | Description |
| ---- | ---- | ----------- |
| exportId | `string` | Id returned by `community.export()` |
| name | `string` or `undefined` | Name of the community, if it has one |
| publicKey | `string` | Public key of the community |
| includePrivateKey | `boolean` | The option the export was requested with |
| progress | `number` | From `0` to `1`; `1` means the file is complete |
| size | `number` or `undefined` | Size of the file in bytes, once complete |
| sha256 | `string` or `undefined` | Hex sha256 of the file, once complete |
| url | `string` or `undefined` | Once complete: a `file://` URL locally, or an `http(s)://<rpc server>/exports/<exportId>` URL for an RPC client. The RPC server deletes the file after it has been downloaded once. Where the RPC server asks for its auth key, send it with the download as an `Authorization: Bearer <authKey>` header. A web page hosted on another site cannot do that, so it cannot download an export that needs the key |
| error | `{code: string, message: string}` or `undefined` | Set if the export failed or was cancelled (`ERR_EXPORT_CANCELLED`) |

#### Example

```js
const community = await pkc.createCommunity({ address: '12D3KooW...' })
community.on('exportschange', (records) => {
  for (const record of records) {
    if (record.error) console.log('export failed', record.exportId, record.error.code)
    else if (record.progress === 1) console.log('export ready', record.url, record.sha256)
  }
})
const { exportId } = await community.export()
```

### `community.exportCommunityModLogs(opts?)`

> Read the community moderation log — the `commentModeration` records (removals, approvals, locks, spoilers, pins, bans, flairs, etc.) stored in your local community database. Only usable if the community database corresponding to `community.address` exists locally (ie. you are the community owner); a read-only `RemoteCommunity` throws `ERR_COMMUNITY_NOT_LOCAL`. Works whether the community is started or stopped.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| opts | `ExportCommunityModLogsOptions` or `undefined` | Optional filters and ordering |

##### ExportCommunityModLogsOptions

An object which may have the following keys:

| Name | Type | Description |
| ---- | ---- | ----------- |
| startTimestamp | `number` or `undefined` | Only include moderations with `timestamp >= startTimestamp` (unix seconds) |
| endTimestamp | `number` or `undefined` | Only include moderations with `timestamp <= endTimestamp` (unix seconds) |
| commentCid | `string` or `undefined` | Only include moderations targeting this comment CID |
| limit | `number` or `undefined` | Maximum number of rows to return. Must be a positive integer (`>= 1`) when provided. Omit to return all matching rows |
| order | `'ASC'` or `'DESC'` or `undefined` | Sort by `timestamp`. Defaults to `'DESC'` (newest first) |

#### Returns

`Promise<{ moderations: CommentModerationTableRow[] }>` — the matching moderation rows, with JSON columns (`signature`, `author`, `commentModeration`, `extraProps`) parsed into objects. The `{ moderations }` wrapper leaves room to add totals/pagination later without breaking callers.

#### Example

```js
const community = await pkc.createCommunity({ address: '12D3KooW...' })
// newest 100 moderation actions targeting a specific comment
const { moderations } = await community.exportCommunityModLogs({
  commentCid: 'Qm...',
  limit: 100
})
for (const mod of moderations) {
  console.log(mod.timestamp, mod.modSignerAddress, mod.commentModeration)
}
```

## Community Events
The community events.

### `update`

> The community's IPNS record has been updated, which means new posts may have been published.

#### Emits

| Type | Description |
| -------- | -------- |
| `Community` | The updated `Community` instance (the instance emits itself), i.e. `this` |

#### Example

```js
const options = {
  address: '12D3KooW...'
}
const community = await pkc.createCommunity(options)
community.on('update', (updatedCommunity) => console.log(updatedCommunity))
await community.update()

// stop updating in 10 minutes
setTimeout(() => community.stop(), 600000)
```

### `challengerequest`

> When the user publishes a comment, he makes a `'challengerequest'` to the pubsub, the community owner will send back a `challenge`, eg. a captcha that the user must complete.

#### Emits

| Type | Description |
| -------- | -------- |
| `ChallengeRequestMessage` | The comment of the user and the challenge request |

Object is of the form:

```js
{ // ...TODO }
```

#### Example

```js
{ // ...TODO }
```

### `challengeanswer`

> After receiving a `Challenge`, the user will send back a `challengeanswer`.

#### Emits

| Type | Description |
| -------- | -------- |
| `ChallengeAnswerMessage` | The challenge answer |

Object is of the form:

```js
{ // ...TODO }
```

### `statechange`

> `Community.state` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `'stopped' \| 'updating' \| 'started'` | The `Community.state` property |

### `updatingstatechange`

> `Community.updatingState` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `'stopped' \| 'resolving-name' \| 'fetching-ipns' \| 'fetching-ipfs' \| 'publishing-ipns' \| 'waiting-retry' \| 'failed' \| 'succeeded'` | The `Community.updatingState` property |

### `startedstatechange`

> `Community.startedState` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `'stopped' \| 'publishing-ipns' \| 'failed' \| 'succeeded' \| 'waiting-retry'` | The `Community.startedState` property. `'waiting-retry'`: the last publishing cycle failed on something the next cycle tries again by itself, such as `ERR_KUBO_RPC_CONNECTION_FAILED` |

## Comment API
The comment API for publishing a comment as an author, or getting comment updates. `Comment`, `Vote` and `CommentEdit` inherit `Publication` class and all have a similar API. A `Comment` updates itself on update events after `Comment.update()` is called if `Comment.cid` exists.

### `comment.publish()`

> Publish the comment to the pubsub. You must then wait for the `'challenge'` event and answer with a `ChallengeAnswer`.

A publication instance (`Comment`, `Vote`, `CommentEdit`, `CommentModeration`, `CommunityEdit`) runs one challenge exchange. Once `publish()` has got past its pre-flight (loading the community, then signing and validating the publication), or once `stop()` has ended a `publish()` that was called, a second `publish()` on the same instance rejects with `ERR_PUBLICATION_PUBLISH_ALREADY_CALLED`, whatever came of the first: still in progress, succeeded, failed, or stopped with `stop()`. The error's `details` carry `state`, `publishingState`, `receivedChallenge` and `receivedChallengeVerification`, so you can tell what happened to the first attempt.

The one exception is a `publish()` that rejected during pre-flight, because the community could not be loaded or the publication could not be signed or validated. Nothing left the instance, so you can call `publish()` on it again. A `publish()` call made while another one is still running on the same instance rejects.

To publish again after that point, create a new instance and call `publish()` on that one. Call `stop()` on the old instance first if it is still publishing.

#### Example

```js
const comment = await pkc.createComment(commentObject)
comment.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  comment.publishChallengeAnswers({ challengeAnswers })
})
comment.on('challengeverification', console.log)
await comment.publish()
```

#### Example: publishing again

```js
// a new publication, signed again with a new timestamp (for example after a wrong challenge answer)
const retry = await pkc.createComment(commentObject)

// or the same signed publication (for example when the verification never arrived).
// A community that already stored it answers with the stored comment instead of rejecting a duplicate
const sameSignedComment = await pkc.createComment(comment.raw.pubsubMessageToPublish)

await comment.stop() // only needed while the old instance is still publishing
await retry.publish()
```

### `comment.publishChallengeAnswers({ challengeAnswers })`

> Publish your answers to the challenges e.g. the captcha answers.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| challengeAnswers | `{[challengeIndex: string]: string}` | The challenge answers, keyed by the challenge index of each entry in `challengeMessage.challenges`. A challenge you leave out fails as unanswered |

#### Example

```js
const comment = await pkc.createComment(commentObject)
comment.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  comment.publishChallengeAnswers({ challengeAnswers })
})
comment.on('challengeverification', console.log)
await comment.publish()
```

### `comment.update()`

> Start polling the network for comment updates (replies, upvotes, edits, etc), update itself and emit the update event. Only usable if comment.cid exists.

#### Example

```js
const commentCid = 'Qm...'
const comment = await pkc.getComment({cid: commentCid})
comment.on('update', async (updatedCommentInstance) => {
  console.log(updatedCommentInstance)

  // if you want to stop polling for new updates after only the first one
  await comment.stop()
})
await comment.update()

// if you already fetched the comment and only want the updates
const commentDataFetchedEarlier = {content, author, cid, ...comment}
const comment = await pkc.createComment(commentDataFetchedEarlier)
comment.on('update', () => {
  console.log('the comment instance updated itself:', comment)
})
await comment.update()
```

### `comment.stop()`

> Stop polling the network for new comment updates started by comment.update().

Always `await` both `comment.update()` and `comment.stop()`. In particular, wait for `stop()` to finish before calling `update()` again on the same instance: an `update()` made while `stop()` is still running can be ignored or undone by it, which leaves the instance without updates.

## Comment Events
The comment events.

### `update`

> The comment has been updated, which means vote counts and replies may have changed. To start polling the network for updates, call `Comment.update()`. If the previous `CommentUpdate` is the same, do not emit `update`.

#### Emits

| Type | Description |
| -------- | -------- |
| `Comment` | The updated `Comment`, i.e. itself, `this` |

Object is of the form:

```js
{ // ...TODO }
```

#### Example

```js
const comment = await pkc.getComment({cid: commentCid})
comment.on('update', (updatedComment) => {
  console.log(updatedComment)
})
await comment.update()

// stop looking for updates after 10 minutes
setTimeout(() => comment.stop(), 600000)
```

### `challenge`

> After publishing a comment, the community owner will send back a `challenge`, eg. a captcha that the user must complete.

#### Emits

| Type | Description |
| -------- | -------- |
| `ChallengeMessage` | The challenge the user must complete |

Object is of the form:

```js
{ // ...TODO }
```

#### Example

```js
const comment = await pkc.createComment(commentObject)
comment.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  comment.publishChallengeAnswers({ challengeAnswers })
})
comment.on('challengeverification', console.log)
await comment.publish()
```

### `challengeverification`

> After publishing a challenge answer, the community owner will send back a `challengeverification` to let the network know if the challenge was completed successfully.

#### Emits

| Type | Description |
| -------- | -------- |
| `ChallengeVerificationMessage` | The challenge verification result |
| `Comment` or `undefined` | The `Comment` instance if the publication is a comment and the verification contains comment data, otherwise `undefined` |

Object is of the form:

```js
{ // ...TODO }
```

#### Example

```js
const comment = await pkc.createComment(commentObject)
comment.on('challenge', async (challengeMessage) => {
  const challengeAnswers = await askUserForChallengeAnswers(challengeMessage.challenges)
  comment.publishChallengeAnswers({ challengeAnswers })
})
comment.on('challengeverification', (challengeVerification) => console.log('published post cid is', challengeVerification.commentUpdate?.cid))
await comment.publish()
```

### `statechange`

> `Comment.state` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `'stopped' \| 'updating' \| 'publishing'` | The `Comment.state` property |

### `updatingstatechange`

> `Comment.updatingState` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `'stopped' \| 'resolving-author-name' \| 'fetching-ipfs' \| 'fetching-update-ipfs' \| 'resolving-community-name' \| 'fetching-community-ipns' \| 'fetching-community-ipfs' \| 'waiting-retry' \| 'failed' \| 'succeeded'` | The `Comment.updatingState` property |

### `publishingstatechange`

> `Comment.publishingState` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `'stopped' \| 'resolving-community-name' \| 'fetching-community-ipns' \| 'fetching-community-ipfs' \| 'publishing-challenge-request' \| 'waiting-challenge' \| 'waiting-challenge-answers' \| 'publishing-challenge-answer' \| 'waiting-challenge-verification' \| 'failed' \| 'succeeded'` | The `Comment.publishingState` property |

## Pages API
The pages API for scrolling pages of a community or replies to a post/comment. `Community.posts` and `Comment.replies` are `Pages` instances. `Community.posts.pages.hot` is a `Page` instance.

### `pages.getPage({cid})`

> Get a `Page` instance using an IPFS CID from `Pages.pageCids[sortType]`, e.g. `Community.posts.pageCids.hot` or `Comment.replies.pageCids.best`.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| cid | `string` | The IPFS CID of the page |

#### Returns

| Type | Description |
| -------- | -------- |
| `Promise<Page>` | A `Page` instance |

#### Example

```js
// get sorted posts in a community
const community = await pkc.getCommunity({address: communityAddress})
const pageSortedByTopYear = await community.posts.getPage({cid: community.posts.pageCids.topYear})
const postsSortedByTopYear = pageSortedByTopYear.comments
console.log(postsSortedByTopYear)

// get sorted replies to a post or comment
const post = await pkc.getComment({cid: commentCid})
post.on('update', async updatedPost => {
  let replies
  // try to get sorted replies by sort type 'new'
  // sorted replies pages are not always available, for example if the post only has a few replies
  if (updatedPost.replies?.pageCids?.new) {
    const repliesPageSortedByNew = await updatedPost.replies.getPage({cid: updatedPost.replies.pageCids.new})
    replies = repliesPageSortedByNew.comments
  }
  else {
    // the 'best' sort type is always preloaded by default on replies and can be used as fallback
    // on community.posts only 'hot' is preloaded by default
    replies = updatedPost.replies.pages.best.comments
  }
  console.log(replies)
})
```

## Client Events
The client events.

### `statechange`

> `Client.state` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `'stopped' \| 'resolving-author-name' \| 'fetching-ipfs' \| 'fetching-update-ipfs' \| 'resolving-community-name' \| 'fetching-community-ipns' \| 'fetching-community-ipfs' \| 'fetching-ipns' \| 'publishing-ipns' \| 'subscribing-pubsub' \| 'publishing-challenge-request' \| 'waiting-challenge' \| 'waiting-challenge-answers' \| 'publishing-challenge-answer' \| 'waiting-challenge-verification' \| 'waiting-challenge-requests' \| 'publishing-challenge' \| 'publishing-challenge-verification' \| 'connecting' \| 'connected' \| 'failed'` | The `Client.state` property. Which states a client goes through depends on its kind and on whether it belongs to a comment, a community or the pkc instance |

#### Example

```js
const onStateChange = (state) => console.log('client state changed:', state)
const { clients } = comment
for (const clientUrl in clients.ipfsGateways) {
  clients.ipfsGateways[clientUrl].on('statechange', onStateChange)
}
for (const clientUrl in clients.kuboRpcClients) {
  clients.kuboRpcClients[clientUrl].on('statechange', onStateChange)
}
for (const clientUrl in clients.pubsubKuboRpcClients) {
  clients.pubsubKuboRpcClients[clientUrl].on('statechange', onStateChange)
}
for (const clientKey in clients.libp2pJsClients) {
  clients.libp2pJsClients[clientKey].on('statechange', onStateChange)
}
for (const clientUrl in clients.pkcRpcClients) {
  clients.pkcRpcClients[clientUrl].on('statechange', onStateChange)
}
for (const resolverKey in clients.nameResolvers) {
  clients.nameResolvers[resolverKey].on('statechange', onStateChange)
}
```

### RPC client connection states

`pkc.clients.pkcRpcClients[url].state` and its `statechange` event report the connection to the RPC server. The client retries a lost connection until `pkc.destroy()` is called, so a process that wants to give up has to call it.

| State | Meaning |
| -------- | -------- |
| `connecting` | Opening the connection, or retrying after losing it |
| `connected` | Connected. Subscriptions are re-issued automatically after a reconnect |
| `stopped` | Not connected and not trying to. Also passes briefly right after a connection closes, before `connecting` |
| `failed` | Gave up and will not retry. Today this only happens when the server rejects the client with a 403 (`ERR_RPC_AUTH_REQUIRED`) |

Errors during an outage:

| Code | Where | Meaning |
| -------- | -------- | -------- |
| `ERR_RPC_RECONNECT_FAILED` | `pkc.on('error')`, once per failed attempt | A reconnect attempt failed. `details` has `rpcServerUrl`, `closeCode`, `closeReason`, `attempt`, `nextRetryMs` and `error` |
| `ERR_RPC_CONNECTION_LOST` | Rejects the call | The socket closed before the response arrived. The server may have run the call |
| `ERR_FAILED_TO_OPEN_CONNECTION_TO_RPC` | Rejects the call and `pkc.on('error')` | A call made while disconnected waited 20 seconds for the connection |

### `settingschange`

> `Client.settings` property changed.

#### Emits

| Type | Description |
| -------- | -------- |
| `PKCRpcSettings` | The `Client.settings` property |
