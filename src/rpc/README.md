## Get started running the PKC JSON-RPC websocket server

```js
const {PKCWsServer} = require('@pkcprotocol/pkc-js/rpc')
const port = 8080
const pkcOptions = {kuboRpcClientsOptions: ['http://localhost:5001/api/v0']}
const pkcWebSocketServer = await PKCWsServer({port, pkcOptions})

// debug raw JSON RPC messages in console (optional)
pkcWebSocketServer.ws.on('connection', (socket, request) => {
  console.log('connection')
  socket.on('message', (message) => console.log(message.toString()))
})

// handle pkc and wss errors
pkcWebSocketServer.on('error', console.log)

console.log(`test server pkc wss listening on port ${port}`)
```

`PKCWsServer(options)` takes these options, all optional:

| Name | Type | Default | Description |
| ---- | ---- | ------- | ----------- |
| port | `number` | | Port to listen on. `0` asks the OS for a free port |
| listenAddress | `string` | `"localhost"` | Address `port` is bound on. The default accepts connections from this machine only, on `127.0.0.1` and `::1`. To accept connections from other machines, or from containers, set the address of one interface, or `0.0.0.0` (IPv4) or `::` (IPv6, and IPv4 on most systems) for all of them. Those connections need `authKey`. Has no effect with `server`, which the caller binds |
| server | `http.Server` or `https.Server` | | An existing HTTP(S) server to attach to, in place of `port` |
| pkcOptions | `PKCOptions` | | Options of the `PKC` instance the server creates |
| authKey | `string` | `undefined` | Connections that do not come from localhost are rejected unless the request path is `/<authKey>`, e.g. `ws://host:port/<authKey>`. A connection through a proxy (one that sends `X-Forwarded-For`) does not count as localhost |
| requireAuthKey | `boolean` | `false` | Ask every connection for `authKey`, also the ones from localhost. Needs an `authKey` that a URL path does not change: letters, digits, `-` and `_` are safe. See [Who can connect](#who-can-connect) |
| startStartedCommunitiesOnStartup | `boolean` | `true` | Start the communities that were running when the server last stopped |
| autoStartConcurrency | `number` | `5` | How many of those communities are started in parallel. `0` or `1` starts them one at a time |
| allowPrivateKeyExport | `boolean` | `true` | When `false`, `exportCommunity` with `includePrivateKey: true` is rejected with `ERR_PRIVATE_KEY_EXPORT_NOT_ALLOWED` |
| exportFileMaxAgeMs | `number` | `86400000` (24 hours) | On startup, export files older than this are deleted. `0` disables the deletion. See [EXPORT_COMMUNITY_SPEC.md](EXPORT_COMMUNITY_SPEC.md) |

## Who can connect

Like Kubo's RPC API, the server trusts its own machine by default and lets the operator ask for more:

- A connection from localhost needs no auth key, unless it comes from a web page that is not itself on localhost.
- Any other connection needs `authKey`.
- With `requireAuthKey: true` every connection needs `authKey`, like Kubo's `API.Authorizations`.

A client that connects without the key gets full control of the server's communities. That includes their private keys, unless `allowPrivateKeyExport` is `false`.

Turn `requireAuthKey` on when:

- **A reverse proxy or tunnel on the same machine forwards to the server.** Its connections come from localhost, so remote clients would not need the key. The server only notices a proxy that adds `X-Forwarded-For`, which SSH tunnels and TCP forwarders cannot do.
- **The machine runs containers with host networking, or has OS users, that you do not trust.** Make sure they cannot read the key where you store it.

It does not protect against a program running as the same OS user as the server, which can read the community databases directly.

Downloads from `/exports/<exportId>` follow the same rule: wherever a connection needs the key, so does the download. It takes the key from an `Authorization: Bearer <authKey>` header and never from the URL, and answers `401` without it. The random `exportId` is needed as well.

**Not supported: a web page hosted on another site downloading an export that needs the key.** A link cannot carry the header, and the server sends no CORS headers, so the browser blocks a scripted request that does. This affects a page on another origin whose server is on another machine or runs with `requireAuthKey`. It does not affect non-browser clients, pages this server's own origin serves, or a link to a server on the user's machine with default settings, which needs no key.

## Name resolution

Name resolution (`.bso` domains) happens **server-side**. The RPC server must have `nameResolvers` configured in its `pkcOptions` — for example, by registering `@bitsocial/bso-resolver`. RPC clients do **not** need `nameResolvers`; they pass domain names directly to methods like `communityUpdateSubscribe` and the server resolves them.

```js
const pkcOptions = {
  kuboRpcClientsOptions: ['http://localhost:5001/api/v0'],
  nameResolvers: [bsoResolver({provider: 'https://cloudflare-eth.com'})]
}
const pkcWebSocketServer = await PKCWsServer({port, pkcOptions})
```

If the server has no resolvers configured, requests with domain names will fail with `ERR_NO_RESOLVER_FOR_NAME`.

## Get started making client requests

```js
const WebSocketClient = require('rpc-websockets').Client // or any JSON RPC websocket compatible library
const webSocketClient = new WebSocketClient(`ws://localhost:${port}`)

// debug raw JSON RPC messages in console (optional)
webSocketClient.socket.on('message', (message) => console.log('from server:', message.toString()))

// wait for websocket connection  to open
await new Promise((resolve) => webSocketClient.on('open', resolve))

// save all subscription messages (ie json rpc messages without 'id', also called json rpc 'notifications')
// NOTE: it is possible to receive a subscription message before receiving the subscription id
const subscriptionsMessages = {}
webSocketClient.socket.on('message', (jsonMessage) => {
  const message = JSON.parse(jsonMessage)
  const subscriptionId = message?.params?.subscription
  if (subscriptionId) {
    if (!subscriptionsMessages[subscriptionId]) {
      subscriptionsMessages[subscriptionId] = []
    }
    subscriptionsMessages[subscriptionId].push(message)
    // delete the message after 1 minute to not cause memory leak
    setTimeout(() => subscriptionsMessages[subscriptionId].shift(), 60000)
  }
})

class Subscription extends EventEmitter {
  constructor(subscriptionId) {
    super()
    let emittingMessages = false
    // an arrow function, so `this` is the subscription
    const emitMessage = (jsonMessage) => {
      const message = JSON.parse(jsonMessage)
      if (subscriptionId === message?.params?.subscription) {
        this.emit('message', message)
      }
    }
    this.on('newListener', (eventName) => {
      // emit, in order, the subscription messages received before the first listener started. 'newListener'
      // fires before the listener is registered, so they are emitted right after: emitting here would reach
      // nobody (and an initial snapshot sent before the subscription id would be lost)
      if (eventName === 'message' && this.listenerCount('message') === 0) {
        const receivedBefore = [...(subscriptionsMessages[subscriptionId] || [])]
        queueMicrotask(() => receivedBefore.forEach((message) => this.emit('message', message)))
      }
      // emit all new messages
      if (!emittingMessages) {
        emittingMessages = true
        webSocketClient.socket.on('message', emitMessage)
      }
    })
    // stop listening if listener is removed
    this.on('removeListener', (eventName) => {
      if (eventName === 'message' && this.listenerCount('message') === 0) {
        emittingMessages = false
        webSocketClient.socket.off('message', emitMessage)
      }
    })
  }
}

// get comment
const commentCid = 'Qm...'
const comment = await webSocketClient.call('getComment', [{cid: commentCid}])
console.log(comment)

// get comment updates
const {subscriptionId} = await webSocketClient.call('commentUpdateSubscribe', [{cid: commentCid}])
new Subscription(subscriptionId).on('message', console.log)
```

# JSON-RPC Websocket API

The server registers the following methods. Param shapes are defined in `src/clients/rpc-client/schema.ts`; all params are passed as the single element of a one-element array, e.g. `webSocketClient.call('getComment', [{cid}])`.

- `method: getComment, params: [{cid: string, communityPublicKey?: string, communityName?: string}], result: CommentIpfs`
- `method: getCommunityPage, params: [{cid: string, communityName?: string, communityPublicKey?: string, type: "posts" | "modqueue", pageMaxSize: number}], result: {page, runtimeFields?}` (at least one of `communityName` or `communityPublicKey` is required)
- `method: getCommentPage, params: [{cid: string, commentCid: string, communityName?: string, communityPublicKey?: string, pageMaxSize: number}], result: {page, runtimeFields?}`
- `method: createCommunity, params: [createCommunityOptions: CreateNewLocalCommunityUserOptions], result: RpcInternalCommunityRecordBeforeFirstUpdate`
- `method: editCommunity, params: [{name?: string, publicKey?: string, editOptions: CommunityEditOptions}], result: RpcLocalCommunityUpdateResult`
- `method: deleteCommunity, params: [{name?: string, publicKey?: string}], result: {success: true}`
- `method: prepareAnchorPublish, params: [{name?: string, publicKey?: string}], result: {nextSequence: string, currentAnchorRecordSequence: string, hasPersistedAnchorRecord: boolean}` — delegated communities only (#234): asks the node, which is the online party, which IPNS sequence to sign next. Errors rather than answering 0 when neither the node nor the network knows one
- `method: publishAnchorRecord, params: [{name?: string, publicKey?: string, recordBase64: string}], result: {sequence: string, value: string, anchorPublicKey: string}` — hands the node an anchor record the client signed with its own key. The node verifies it is signed by the community's anchor, points at the node's own minter, and carries a strictly greater sequence, then publishes and keeps re-providing it. Sequences are strings because JSON numbers cannot hold an IPNS uint64
- `method: fetchCid, params: [{cid: string}], result: {content: string}`
- `method: resolveAuthorName, params: [{name: string, cache?: NameResolveCacheOptions}], result: {resolvedAuthorName: string | null}`
- `method: setSettings, params: [{pkcOptions: PKCOptions}], result: {success: true}`. The server ignores `dataPath`, `nameResolvers`, `logger`, `challenges` and `pageSorts` in `pkcOptions` and keeps its own: the challenges and page sorts registered on the server stay registered, and neither key counts when the server decides whether the options changed. Every started community is restarted under the new options, and open subscriptions carry over.
- `method: publishCommunityList, params: [{communityListRawString: string}], result: {cid: string}` — the client signs the `CommunityList` locally and sends the exact signed string; the server checks its size, schema and signature, then adds those bytes to IPFS (see `docs/protocol/community-lists.md`)
- `method: fetchCommunityList, params: [{cid: string}], result: {communityListRawString: string}` — returns the raw record so the client can check the bytes against the cid and verify the signature itself
- `method: exportCommunity, params: [{name?: string, publicKey?: string, includePrivateKey?: boolean}], result: {exportId: string}` — starts a database export of a local community; follow it with `exportsSubscribe`. At least one of `name` or `publicKey` is required. See [EXPORT_COMMUNITY_SPEC.md](EXPORT_COMMUNITY_SPEC.md)
- `method: cancelExport, params: [{exportId: string}], result: {success: true}` — idempotent, an unknown `exportId` also returns success
- `method: exportCommunityModLogs, params: [{name?: string, publicKey?: string, startTimestamp?: number, endTimestamp?: number, commentCid?: string, limit?: number, order?: "ASC" | "DESC"}], result: {moderations: CommentModerationTableRow[]}` — at least one of `name` or `publicKey` is required; see `community.exportCommunityModLogs()` in the root README

# JSON-RPC Pubsub Websocket API

Each subscribe/publish method returns `{subscriptionId: number}` and streams JSON-RPC notifications until `unsubscribe` is called.

- `method: startCommunity, params: [{name?: string, publicKey?: string}]`: starts a local community and streams its events. Notifications use `method: "startCommunity"` (not `startCommunityNotification`) and these events: `update` (`{community, localCommunity, runtimeFields}`, or `{localCommunity}` before the first update), `startedstatechange` (`{state}`), `challengerequest`, `challenge` and `challengeanswer` (the encoded pubsub message), `challengeverification` (`{challengeVerification}`) and `error`. A client attaching to a community that is already running receives one `update` snapshot at once
- `method: startedCommunitySubscribe, params: [{name?: string, publicKey?: string}]`: same notifications as `startCommunity`, for a client re-establishing its `start()` after a reconnect. It attaches if the community is running and starts it only if it was started and never explicitly stopped since; otherwise it errors with `ERR_RPC_COMMUNITY_NOT_RUNNING`. It never overrides a stop.
- `method: stopCommunity, params: [{name?: string, publicKey?: string}], result: {success: true}`
- [`method: commentUpdateSubscribe, params: [{cid: string, communityPublicKey?: string, communityName?: string}]`](#commentupdatesubscribe)
- [`method: communityUpdateSubscribe, params: [{name?: string, publicKey?: string}]`](#communityupdatesubscribe)
- [`method: publishComment, params: [CommentChallengeRequestToEncrypt]`](#publishcomment)
- `method: publishVote, params: [VoteChallengeRequestToEncrypt]`
- `method: publishCommentEdit, params: [CommentEditChallengeRequestToEncrypt]`
- `method: publishCommentModeration, params: [CommentModerationChallengeRequestToEncrypt]`
- `method: publishCommunityEdit, params: [CommunityEditChallengeRequestToEncrypt]`
- `method: publishChallengeAnswers, params: [{subscriptionId: number, challengeAnswers: {[challengeIndex: string]: string}}], result: {success: true}`: `challengeAnswers` is a non-empty object keyed by the index of the challenge each answer is for, e.g. `{"0": "1+1=2", "2": "6"}`. An array is rejected
- [`method: communitiesSubscribe, params: []`](#communitiessubscribe)
- [`method: settingsSubscribe, params: []`](#settingssubscribe)
- `method: exportsSubscribe, params: [{name?: string, publicKey?: string}]` (at least one of `name` or `publicKey`): notifications use `method: "exportschange"` and `event: "exportschange"` with `result: {records: CommunityExportRecord[]}`, the community's current exports first and again on every change. Unsubscribing does not cancel an export. See [EXPORT_COMMUNITY_SPEC.md](EXPORT_COMMUNITY_SPEC.md)
- [`method: unsubscribe, params: [{subscriptionId: number}], result: {success: true}`](#unsubscribe)

## commentUpdateSubscribe

Subscribe to a comment update to receive notifications when the comment is updated, e.g. has a new reply

### Parameters:

| Name | Type | Description |
| ---- | ---- | ----------- |
| cid | `string` | CID of the comment |

### Result:

`{subscriptionId: number}` - Subscription id \(needed to unsubscribe\)

### Code sample:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "commentUpdateSubscribe",
  "params": [
    {
      "cid": "Qm..."
    }
  ]
}
```

### Response:

```json
{ "jsonrpc": "2.0", "result": { "subscriptionId": 23784 }, "id": 1 }
```

#### Notification Format:

The notification format is the same as seen in the pkc-js [Comment Events](https://github.com/pkcprotocol/pkc-js#comment-events)

`comment` event, sent once when the comment's `CommentIpfs` is loaded:

```json
{
  "jsonrpc": "2.0",
  "method": "commentUpdateNotification",
  "params": {
    "result": {
      "comment": {...},
      "runtimeFields": {
        "author": { "nameResolved": true }
      }
    },
    "event": "comment",
    "subscription": 23784
  }
}
```

`update` event:

```json
{
  "jsonrpc": "2.0",
  "method": "commentUpdateNotification",
  "params": {
    "result": {
      "commentUpdate": {
        "cid": "Qm...",
        "upvoteCount": 1,
        "downvoteCount": 0,
        "replyCount": 0,
        "updatedAt": 1689886478
      }
    },
    "event": "update",
    "subscription": 23784
  }
}
```

`runtimeupdate` event, sent when `author.nameResolved` changes after the `comment` event and no `CommentUpdate` has been loaded yet. Once a `CommentUpdate` is loaded, the change arrives in an `update` event that repeats the record with the new `runtimeFields`:

```json
{
  "jsonrpc": "2.0",
  "method": "commentUpdateNotification",
  "params": {
    "result": {
      "author": { "nameResolved": false }
    },
    "event": "runtimeupdate",
    "subscription": 23784
  }
}
```

`updatingstatechange` event:

```json
{
  "jsonrpc": "2.0",
  "method": "commentUpdateNotification",
  "params": {
    "result": { "state": "fetching-ipfs" },
    "event": "updatingstatechange",
    "subscription": 23784
  }
}
```

`statechange` event:

```json
{
  "jsonrpc": "2.0",
  "method": "commentUpdateNotification",
  "params": {
    "result": { "state": "updating" },
    "event": "statechange",
    "subscription": 23784
  }
}
```

## communityUpdateSubscribe

Subscribe to a community update to receive notifications when the community is updated, e.g. has a new post

### Parameters:

| Name | Type | Description |
| ---- | ---- | ----------- |
| name | `string` | domain name of the community, e.g. `memes.bso` \(at least one of `name` or `publicKey`\) |
| publicKey | `string` | IPNS public key of the community |

### Result:

`{subscriptionId: number}` - Subscription id \(needed to unsubscribe\)

### Code sample:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "communityUpdateSubscribe",
  "params": [
    {
      "name": "memes.bso"
    }
  ]
}
```

### Response:

```json
{ "jsonrpc": "2.0", "result": { "subscriptionId": 23784 }, "id": 1 }
```

#### Notification Format:

The notification format is the same as seen in the pkc-js [Community Events](https://github.com/pkcprotocol/pkc-js#community-events)

`update` event, for a remote community:

```json
{
  "jsonrpc": "2.0",
  "method": "communityUpdateNotification",
  "params": {
    "result": {
      "community": {
        "title": "Memes",
        "description": "Publish memes here",
        "updatedAt": 1689886478
      },
      "runtimeFields": {
        "updateCid": "Qm...",
        "updatingState": "succeeded",
        "nameResolved": true,
        "ipnsHops": ["12D3KooW..."]
      }
    },
    "event": "update",
    "subscription": 23784
  }
}
```

For a community that is local to the RPC server, `result` is `{community, localCommunity, runtimeFields}`, or only `{localCommunity}` before its first update; `localCommunity` carries the owner-side props such as `settings` and `signer` \(without its private key\). When a remote community's record is cleared after a key migration, `result` is `{resetInstance: true, runtimeFields: {newPublicKey, nameResolved, updatingState}}`. For a community that is started on the RPC server, changes of its `startedState` are also sent as `updatingstatechange` events. An `error` event is sent as well; there is no `statechange` event for communities.

`updatingstatechange` event:

```json
{
  "jsonrpc": "2.0",
  "method": "communityUpdateNotification",
  "params": {
    "result": { "state": "fetching-ipfs" },
    "event": "updatingstatechange",
    "subscription": 23784
  }
}
```

## publishComment

Publish a comment and subscribe to receive notifications of the challenge pubsub message received and other publishing state changes

### Parameters:

| Name | Type | Description |
| ---- | ---- | ----------- |
| comment | `CommentPubsubMessage` | The signed comment to publish |
| challengeAnswers | `{[challengeIndex: string]: string}` or `undefined` | Answers sent with the request, keyed by the index of the challenge each one is for |
| challengeCommentCids | `string[]` or `undefined` | Comment CIDs for challenges that ask for them |

### Result:

`{subscriptionId: number}` - Subscription id \(needed to unsubscribe and publishChallengeAnswers\)

### Code sample:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "publishComment",
  "params": [{
    "comment": {
      "title": "Hello",
      "content": "World",
      "author": {"name": "john.bso"},
      "signature": {
        "signature": "...",
        "publicKey": "...",
        "type": "ed25519",
        "signedPropertyNames": ["title", "content", "author"]
      }
    },
    "challengeAnswers": {"0": "some answer"}
  }]
}
```

### Response:

```json
{ "jsonrpc": "2.0", "result": { "subscriptionId": 23784 }, "id": 1 }
```

#### Notification Format:

The notification format is the same as seen in the pkc-js [Comment Events](https://github.com/pkcprotocol/pkc-js#comment-events)

`challenge` event:

```json
{
  "jsonrpc": "2.0",
  "method": "publishCommentNotification",
  "params": {
    "result": {
      "type": "CHALLENGE",
      "challengeRequestId": "...",
      "challenges": {
        "0": {"type": "text/plain", "challenge": "2+2"},
        "1": {"type": "text/plain", "challenge": "5+5"}
      }
    },
    "event": "challenge",
    "subscription": 23784
  }
}
```

`challengeverification` event. The message is wrapped in `challengeVerification`; `publishComment` also sends `runtimeFields`, the other publish methods send only `challengeVerification`:

```json
{
  "jsonrpc": "2.0",
  "method": "publishCommentNotification",
  "params": {
    "result": {
      "challengeVerification": {
        "type": "CHALLENGEVERIFICATION",
        "challengeSuccess": true,
        "comment": {
          "title": "Hello",
          "content": "World",
          "author": {"name": "john.bso"},
          "signature": {
            "signature": "...",
            "publicKey": "...",
            "type": "ed25519",
            "signedPropertyNames": ["title", "content", "author"]
          }
        },
        "commentUpdate": {
          "cid": "Qm...",
          "signature": {
            "signature": "...",
            "publicKey": "...",
            "type": "ed25519",
            "signedPropertyNames": ["cid"]
          }
        }
      },
      "runtimeFields": {
        "author": { "nameResolved": true }
      }
    },
    "event": "challengeverification",
    "subscription": 23784
  }
}
```

`publishingstatechange` and `statechange` events send `{ "state": "..." }`, like the state events above. Only `publishComment` sends `statechange`.

Every publish method also sends `challengerequest` and `challengeanswer` (the encoded pubsub message) and `error`. The other four use the same events under their own notification names: `publishVoteNotification`, `publishCommentEditNotification`, `publishCommentModerationNotification` and `publishCommunityEditNotification`.

`error` events carry the error with its `stack` removed, and `details` name the state the instance moved to: `newPublishingState` and `newState` for the publish methods, `newUpdatingState` or `newPublishingState` for `commentUpdateSubscribe`, `newUpdatingState` or `newStartedState` for `communityUpdateSubscribe` and `startCommunity`. When `publish()` itself throws, the call still returns `{subscriptionId}` and the failure arrives as an `error` event whose `details.publishThrowError` is `true`.

## communitiesSubscribe

Subscribe to the communities list managed by the pkc rpc to receive notifications when they change

### Result:

`{subscriptionId: number}` - Subscription id \(needed to unsubscribe\)

### Code sample:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "communitiesSubscribe",
  "params": []
}
```

### Response:

```json
{ "jsonrpc": "2.0", "result": { "subscriptionId": 23784 }, "id": 1 }
```

#### Notification Format:

The notification format is the same as seen in the pkc-js [PKC Events](https://github.com/pkcprotocol/pkc-js#pkc-events). Each entry is one community stored on the RPC server: `name` (absent for a community without a domain), `publicKey`, and `started` (whether its start lock is held). A notification is sent on subscribe and whenever a community is created, deleted, renamed, started or stopped.

`communitieschange` event:

```json
{
  "jsonrpc": "2.0",
  "method": "communitiesNotification",
  "params": {
    "result": {
      "communities": [
        { "name": "memes.bso", "publicKey": "12D3KooW...", "started": true },
        { "publicKey": "12D3KooW...", "started": false }
      ]
    },
    "event": "communitieschange",
    "subscription": 23784
  }
}
```

## settingsSubscribe

Subscribe to the pkc rpc settings to receive notifications when they change

### Result:

`{subscriptionId: number}` - Subscription id \(needed to unsubscribe\)

### Code sample:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "settingsSubscribe",
  "params": []
}
```

### Response:

```json
{ "jsonrpc": "2.0", "result": { "subscriptionId": 23784 }, "id": 1 }
```

#### Notification Format:

The notification format is the same as seen in the pkc-js [PKC Events](https://github.com/pkcprotocol/pkc-js#pkc-events). `challenges` and `pageSorts` list the challenges and page sorts the server can run (built-in and registered), with their functions left out. Each entry has a `source`: `"built-in"` when the server's pkc-js ships it, `"registered"` when it was registered on the server, where it takes the place of a built-in of the same name.

`settingschange` event:

```json
{
  "jsonrpc": "2.0",
  "method": "settingsNotification",
  "params": {
    "result": {
      "pkcOptions": {...},
      "challenges": {
        "challenge-name": {"source": "built-in", ...}
      },
      "pageSorts": {
        "sort-name": {"source": "registered", ...}
      }
    },
    "event": "settingschange",
    "subscription": 23784
  }
}
```

`challengeschange` and `pagesortschange` events: a challenge or a page sort was registered on, replaced on or removed from the server while it runs (`pkc.registerChallenges`, `pkc.unregisterChallenges`, `pkc.registerPageSorts`, `pkc.unregisterPageSorts` on the server's PKC instance). `names` are the keys of `challenges` (or `pageSorts`) whose entry changed. The server sends a `settingschange` with the registries as they are now before the event, so a client that only needs the current registries can ignore both.

```json
{
  "jsonrpc": "2.0",
  "method": "settingsNotification",
  "params": {
    "result": { "names": ["challenge-name"] },
    "event": "challengeschange",
    "subscription": 23784
  }
}
```

## unsubscribe

Unsubscribe from notifications

### Parameters:

| Name | Type | Description |
| ---- | ---- | ----------- |
| subscriptionId | `number` | id of the account subscription to cancel |

### Result:

`{success: true}` - unsubscribe success message, also returned for an unknown subscription id

### Code sample:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "unsubscribe",
  "params": [{ "subscriptionId": 23784 }]
}
```

### Response:

```json
{ "jsonrpc": "2.0", "result": { "success": true }, "id": 1 }
```
