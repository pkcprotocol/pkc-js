# Changelog

## [0.0.203](https://github.com/pkcprotocol/pkc-js/compare/v0.0.202...v0.0.203) (2027-01-01)

### Bug Fixes

* **deps:** patch node-forge and ws advisories, move libp2p and helia to latest ([#762](https://github.com/pkcprotocol/pkc-js/issues/762)) ([#784](https://github.com/pkcprotocol/pkc-js/issues/784)) ([02dc7c3](https://github.com/pkcprotocol/pkc-js/commit/02dc7c3b4d077244ddc1ae3c446ae36f3be12094))

## [0.0.202](https://github.com/pkcprotocol/pkc-js/compare/v0.0.201...v0.0.202) (2027-01-01)

### Bug Fixes

* **resolver:** say how to add a name resolver when none can handle a name ([#782](https://github.com/pkcprotocol/pkc-js/issues/782)) ([1b25988](https://github.com/pkcprotocol/pkc-js/commit/1b25988e4953dbabbf42962f64bb4cca9c0eddae)), references [#781](https://github.com/pkcprotocol/pkc-js/issues/781)

## [0.0.201](https://github.com/pkcprotocol/pkc-js/compare/v0.0.200...v0.0.201) (2026-12-29)

### Bug Fixes

* **community:** count active users and look up authors without one SQL variable per author ([#774](https://github.com/pkcprotocol/pkc-js/issues/774)) ([b798f8f](https://github.com/pkcprotocol/pkc-js/commit/b798f8f869e84cec318d507d7f296c040920c2e0)), closes [#516](https://github.com/pkcprotocol/pkc-js/issues/516), references [#767](https://github.com/pkcprotocol/pkc-js/issues/767) [#767](https://github.com/pkcprotocol/pkc-js/issues/767) [#767](https://github.com/pkcprotocol/pkc-js/issues/767)

## [0.0.200](https://github.com/pkcprotocol/pkc-js/compare/v0.0.199...v0.0.200) (2026-12-29)

### Bug Fixes

* **deps:** bump probe-image-size ([#754](https://github.com/pkcprotocol/pkc-js/issues/754)) ([96a5035](https://github.com/pkcprotocol/pkc-js/commit/96a503552119a42fd006b8e3daa2321b03d212a7))
* **publication:** let RPC verification report the publication outcome once ([#753](https://github.com/pkcprotocol/pkc-js/issues/753)) ([65f3371](https://github.com/pkcprotocol/pkc-js/commit/65f337116b5b0d2e0e2a85da75707b8ab10ff90f))

## [0.0.199](https://github.com/pkcprotocol/pkc-js/compare/v0.0.198...v0.0.199) (2026-12-29)

### ⚠ BREAKING CHANGES

* **rpc:** GET /exports/<exportId> now needs the RPC auth key wherever a WebSocket connection does (another machine, behind a proxy that adds X-Forwarded-For, a web page not on localhost, or everywhere with requireAuthKey). Send it as an `Authorization: Bearer <authKey>` header; it is not accepted in the URL. A request without it gets 401. A web page hosted on another origin cannot send the header, so it cannot download an export that needs the key.

### Bug Fixes

* **community:** send kubo a timeout with repo.gc and block.rm ([#761](https://github.com/pkcprotocol/pkc-js/issues/761)) ([aca426a](https://github.com/pkcprotocol/pkc-js/commit/aca426a1cf7eb0cd58ab4ff0f0975f088c0b80bb)), references [#748](https://github.com/pkcprotocol/pkc-js/issues/748)
* **kubo:** bump the kubo fork to 0.43.2-pkc.13 and kubo-rpc-client to 7.1.0-pkc.12 ([#764](https://github.com/pkcprotocol/pkc-js/issues/764)) ([1c4f058](https://github.com/pkcprotocol/pkc-js/commit/1c4f05888548e790e75bcb0809bbc0c8ba067b95))
* **rpc:** ask export downloads for the auth key wherever a connection needs it ([#760](https://github.com/pkcprotocol/pkc-js/issues/760)) ([d97661e](https://github.com/pkcprotocol/pkc-js/commit/d97661ec73b3a0c618949e6f9841ff66aeaa58f6)), closes [#743](https://github.com/pkcprotocol/pkc-js/issues/743) [bitsocialnet/BSIPs#113](https://github.com/bitsocialnet/BSIPs/issues/113)

## [0.0.198](https://github.com/pkcprotocol/pkc-js/compare/v0.0.197...v0.0.198) (2026-12-19)

## [0.0.197](https://github.com/pkcprotocol/pkc-js/compare/v0.0.196...v0.0.197) (2026-12-19)

### Bug Fixes

* **defaults:** replace third-party gateways, pubsub provider and HTTP routers ([#740](https://github.com/pkcprotocol/pkc-js/issues/740)) ([d8cf153](https://github.com/pkcprotocol/pkc-js/commit/d8cf153345a8574b77ca7399e665abe05d06d781)), references [#729](https://github.com/pkcprotocol/pkc-js/issues/729)

## [0.0.196](https://github.com/pkcprotocol/pkc-js/compare/v0.0.195...v0.0.196) (2026-12-19)

### Bug Fixes

* **community:** store every finished export and share exports between a community's instances ([#734](https://github.com/pkcprotocol/pkc-js/issues/734)) ([1b5cb7e](https://github.com/pkcprotocol/pkc-js/commit/1b5cb7ec802774806f389babe40d0e2f3d7d6f38)), closes [#668](https://github.com/pkcprotocol/pkc-js/issues/668) [#632](https://github.com/pkcprotocol/pkc-js/issues/632) [#622](https://github.com/pkcprotocol/pkc-js/issues/622)

## [0.0.195](https://github.com/pkcprotocol/pkc-js/compare/v0.0.194...v0.0.195) (2026-12-19)

### ⚠ BREAKING CHANGES

* **deps:** pkc-js now requires Node ^22.23.5, ^24.22.3 or >=26.15.1. Upgrade Node before upgrading pkc-js; projects with engine-strict enabled will refuse other Node versions.

### Bug Fixes

* **kubo:** import signers with the kubo client, only ignore "key already exists" errors ([#725](https://github.com/pkcprotocol/pkc-js/issues/725)) ([#737](https://github.com/pkcprotocol/pkc-js/issues/737)) ([367187c](https://github.com/pkcprotocol/pkc-js/commit/367187ca01b07c2c27f6c9f3369b84e22c99b17b))

### Build

* **deps:** require Node 26.15.1 ([#738](https://github.com/pkcprotocol/pkc-js/issues/738)) ([d9f8bcf](https://github.com/pkcprotocol/pkc-js/commit/d9f8bcf93a171f32cfc50a662df7f623ab975b44))

## [0.0.194](https://github.com/pkcprotocol/pkc-js/compare/v0.0.193...v0.0.194) (2026-12-18)

### Features

* **rpc:** add opt-in requireAuthKey for localhost connections too ([#736](https://github.com/pkcprotocol/pkc-js/issues/736)) ([9ff648c](https://github.com/pkcprotocol/pkc-js/commit/9ff648caa7f36a2c5f27229baeae53b083d53ca3))

## [0.0.193](https://github.com/pkcprotocol/pkc-js/compare/v0.0.192...v0.0.193) (2026-12-18)

### ⚠ BREAKING CHANGES

* **rpc:** PKCWsServer({ port }) only accepts connections from its own
  machine. To accept them from other machines or from containers, pass
  listenAddress, for example "0.0.0.0". Callers that pass their own server are
  not affected.

### Features

* **rpc:** listen on loopback by default, add a listenAddress option ([#735](https://github.com/pkcprotocol/pkc-js/issues/735)) ([f630fc1](https://github.com/pkcprotocol/pkc-js/commit/f630fc19656b18b56611c3892dc28e4c9519cc13))

## [0.0.192](https://github.com/pkcprotocol/pkc-js/compare/v0.0.191...v0.0.192) (2026-12-18)

### Bug Fixes

* **comment:** comment.update() no longer stalls on a stopping instance or a post not yet published ([#733](https://github.com/pkcprotocol/pkc-js/issues/733)) ([069eb4d](https://github.com/pkcprotocol/pkc-js/commit/069eb4df8b1f41d11bfc96319f6eaa63ef5eb194)), closes [#712](https://github.com/pkcprotocol/pkc-js/issues/712) [#595](https://github.com/pkcprotocol/pkc-js/issues/595)

## [0.0.191](https://github.com/pkcprotocol/pkc-js/compare/v0.0.190...v0.0.191) (2026-12-18)

### Bug Fixes

* **kubo:** release uploads on the node when they time out or are aborted ([#732](https://github.com/pkcprotocol/pkc-js/issues/732)) ([ea2c605](https://github.com/pkcprotocol/pkc-js/commit/ea2c60515c57c7e2ead9f73a1b055a7583bf7e08))

## [0.0.190](https://github.com/pkcprotocol/pkc-js/compare/v0.0.189...v0.0.190) (2026-12-15)

### Bug Fixes

* **community:** announce a delegated community's anchor topic to the HTTP routers ([#697](https://github.com/pkcprotocol/pkc-js/issues/697)) ([0d9621a](https://github.com/pkcprotocol/pkc-js/commit/0d9621ac43153ed962967c02332f0317b043d0f1)), references [bitsocialnet/BSIPs#20](https://github.com/bitsocialnet/BSIPs/issues/20)

## [0.0.189](https://github.com/pkcprotocol/pkc-js/compare/v0.0.188...v0.0.189) (2026-12-15)

### Features

* **logger:** tag lines with community name, author key, community and target cid ([#539](https://github.com/pkcprotocol/pkc-js/issues/539)) ([#730](https://github.com/pkcprotocol/pkc-js/issues/730)) ([5fd7a16](https://github.com/pkcprotocol/pkc-js/commit/5fd7a1687b7e17e12140a36051653700cf98fccf))

## [0.0.188](https://github.com/pkcprotocol/pkc-js/compare/v0.0.187...v0.0.188) (2026-12-15)

### Performance

* **community:** run a publish cycle only when one is due ([#664](https://github.com/pkcprotocol/pkc-js/issues/664)) ([4ff04b4](https://github.com/pkcprotocol/pkc-js/commit/4ff04b4dd78d3b7adde0b0635663911c8557bfd8)), references [#643](https://github.com/pkcprotocol/pkc-js/issues/643) [#643](https://github.com/pkcprotocol/pkc-js/issues/643) [#643](https://github.com/pkcprotocol/pkc-js/issues/643) [#643](https://github.com/pkcprotocol/pkc-js/issues/643) [#643](https://github.com/pkcprotocol/pkc-js/issues/643)

## [0.0.187](https://github.com/pkcprotocol/pkc-js/compare/v0.0.186...v0.0.187) (2026-12-15)

### Bug Fixes

* **community:** stop() waits for an accepted publication to be stored before closing the DB ([#724](https://github.com/pkcprotocol/pkc-js/issues/724)) ([414051b](https://github.com/pkcprotocol/pkc-js/commit/414051b5880f6308ae6fa01982a327c89801f3b4)), closes [#721](https://github.com/pkcprotocol/pkc-js/issues/721)

## [0.0.186](https://github.com/pkcprotocol/pkc-js/compare/v0.0.185...v0.0.186) (2026-12-14)

### Performance

* **community:** keep pubsub subscriptions through the kubo client, drop the pubsub.ls() poll ([#644](https://github.com/pkcprotocol/pkc-js/issues/644)) ([#727](https://github.com/pkcprotocol/pkc-js/issues/727)) ([cff3ea8](https://github.com/pkcprotocol/pkc-js/commit/cff3ea8bc5af9b3217cfd8b7c445e005e4c21613)), references [#701](https://github.com/pkcprotocol/pkc-js/issues/701) [pkcprotocol/kubo-rpc-client#9](https://github.com/pkcprotocol/kubo-rpc-client/issues/9)

## [0.0.185](https://github.com/pkcprotocol/pkc-js/compare/v0.0.184...v0.0.185) (2026-12-13)

### Bug Fixes

* **pubsub:** say a subscribe failed because no local TCP port was free ([#714](https://github.com/pkcprotocol/pkc-js/issues/714)) ([8a69bed](https://github.com/pkcprotocol/pkc-js/commit/8a69bed57976a6aaf5610c76f14a9627fe70e6c1))

## [0.0.184](https://github.com/pkcprotocol/pkc-js/compare/v0.0.183...v0.0.184) (2026-12-11)

### Features

* **kubo:** switch to @pkcprotocol/kubo-rpc-client and drop the global HTTP dispatcher ([#701](https://github.com/pkcprotocol/pkc-js/issues/701)) ([0324480](https://github.com/pkcprotocol/pkc-js/commit/0324480d8db692bae5ca3f618b4da29818617c60)), closes [#700](https://github.com/pkcprotocol/pkc-js/issues/700) [#679](https://github.com/pkcprotocol/pkc-js/issues/679), references [#670](https://github.com/pkcprotocol/pkc-js/issues/670) [#607](https://github.com/pkcprotocol/pkc-js/issues/607) [#584](https://github.com/pkcprotocol/pkc-js/issues/584) [#679](https://github.com/pkcprotocol/pkc-js/issues/679)

## [0.0.183](https://github.com/pkcprotocol/pkc-js/compare/v0.0.182...v0.0.183) (2026-12-11)

### ⚠ BREAKING CHANGES

* **deps:** pkc-js now requires Node ^22.23.5, ^24.22.3 or >=26.13.1 (engines.node, up
  from ">=22.19.0"). Upgrade Node before upgrading pkc-js; projects with engine-strict set
  will refuse to install it on other Node versions.

### Build

* **deps:** require Node 22.23.5 and update the release and commit tooling ([#705](https://github.com/pkcprotocol/pkc-js/issues/705)) ([fe2b0a0](https://github.com/pkcprotocol/pkc-js/commit/fe2b0a0d17c1917177f5073592c8b1766be89591)), closes [#704](https://github.com/pkcprotocol/pkc-js/issues/704)

## [0.0.182](https://github.com/pkcprotocol/pkc-js/compare/v0.0.181...v0.0.182) (2026-12-10)

### Bug Fixes

* **deps:** patch security advisories in the test and release tooling ([#686](https://github.com/pkcprotocol/pkc-js/issues/686)) ([63cd52a](https://github.com/pkcprotocol/pkc-js/commit/63cd52a15b7b3fd93c04e7550cc13f83d47b8252))

## [0.0.181](https://github.com/pkcprotocol/pkc-js/compare/v0.0.180...v0.0.181) (2026-12-10)

### Bug Fixes

* **comment:** stop() and pkc.destroy() no longer throw when two stops overlap on one comment ([#698](https://github.com/pkcprotocol/pkc-js/issues/698)) ([cd7ce56](https://github.com/pkcprotocol/pkc-js/commit/cd7ce56c56e7fe029fe939a06bade8c647c5bdbd)), closes [#695](https://github.com/pkcprotocol/pkc-js/issues/695) [#695](https://github.com/pkcprotocol/pkc-js/issues/695) [#695](https://github.com/pkcprotocol/pkc-js/issues/695) [#695](https://github.com/pkcprotocol/pkc-js/issues/695) [#695](https://github.com/pkcprotocol/pkc-js/issues/695) [#695](https://github.com/pkcprotocol/pkc-js/issues/695) [#695](https://github.com/pkcprotocol/pkc-js/issues/695) [#695](https://github.com/pkcprotocol/pkc-js/issues/695)

## [0.0.180](https://github.com/pkcprotocol/pkc-js/compare/v0.0.179...v0.0.180) (2026-12-09)

### Features

* **community:** keep comments updating through a Kubo RPC blip, add a waiting-retry state ([#696](https://github.com/pkcprotocol/pkc-js/issues/696)) ([787887e](https://github.com/pkcprotocol/pkc-js/commit/787887e64de09d5b928e5c9c6a35503d50359dfc)), closes [#584](https://github.com/pkcprotocol/pkc-js/issues/584) [#584](https://github.com/pkcprotocol/pkc-js/issues/584)

### Bug Fixes

* **community:** keep unreferenced pins in a table so no cycle, restart or migration leaks them ([#676](https://github.com/pkcprotocol/pkc-js/issues/676)) ([b4b43ca](https://github.com/pkcprotocol/pkc-js/commit/b4b43ca298562ab3c52eec8a271724c710de72d4)), closes [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671) [#671](https://github.com/pkcprotocol/pkc-js/issues/671)

## [0.0.179](https://github.com/pkcprotocol/pkc-js/compare/v0.0.178...v0.0.179) (2026-12-09)

### Bug Fixes

* **signatures:** reject a comment update whose edit lacks communityPublicKey ([#690](https://github.com/pkcprotocol/pkc-js/issues/690)) ([247db1a](https://github.com/pkcprotocol/pkc-js/commit/247db1afdcd2c2f9727f412f9b964f9647975413)), closes [bitsocialnet/BSIPs#87](https://github.com/bitsocialnet/BSIPs/issues/87) [#689](https://github.com/pkcprotocol/pkc-js/issues/689) [#689](https://github.com/pkcprotocol/pkc-js/issues/689) [#689](https://github.com/pkcprotocol/pkc-js/issues/689) [#689](https://github.com/pkcprotocol/pkc-js/issues/689)

## [0.0.178](https://github.com/pkcprotocol/pkc-js/compare/v0.0.177...v0.0.178) (2026-12-08)

### Bug Fixes

* **names:** test the spelling with every resolver for the name before any lookup ([#688](https://github.com/pkcprotocol/pkc-js/issues/688)) ([ff9cb4c](https://github.com/pkcprotocol/pkc-js/commit/ff9cb4c340cfc125352cd11f23bc79f2b2beddbc)), closes [bitsocialnet/BSIPs#86](https://github.com/bitsocialnet/BSIPs/issues/86)

## [0.0.177](https://github.com/pkcprotocol/pkc-js/compare/v0.0.176...v0.0.177) (2026-12-08)

### ⚠ BREAKING CHANGES

* **community:** the upgrade to DB version 52 permanently deletes every comment, comment edit and comment moderation in the format from before the community rename (signed subplebbitAddress or author.address), with every reply under such a comment, and every comment moderation whose comment is no longer stored except author bans and author flairs. The pre-migration backup is removed after a successful upgrade, so back up the community data directory before upgrading if you want to keep these records. A database below version 37 is refused: open it once with 0.0.171 first. subplebbitAddress in any create* options and raw.subplebbitIpfs in createCommunity options now throw an error naming the field to use, and records carrying subplebbitAddress, author.address or a community address field are invalid.

### Features

* **community:** purge pre-rename records and stop reading them ([#677](https://github.com/pkcprotocol/pkc-js/issues/677)) ([b29ade0](https://github.com/pkcprotocol/pkc-js/commit/b29ade0e3d20c2595862e8b66447b7e0e1883eaf)), closes [#669](https://github.com/pkcprotocol/pkc-js/issues/669)

## [0.0.176](https://github.com/pkcprotocol/pkc-js/compare/v0.0.175...v0.0.176) (2026-12-08)

### Bug Fixes

* **deps:** bump ws to 8.23.1 and node-forge to 1.4.4, group Dependabot security PRs ([#682](https://github.com/pkcprotocol/pkc-js/issues/682)) ([9627aeb](https://github.com/pkcprotocol/pkc-js/commit/9627aeb1a2d719c6e16c8ec507e4384af61aa3cd))

## [0.0.175](https://github.com/pkcprotocol/pkc-js/compare/v0.0.174...v0.0.175) (2026-12-08)

### ⚠ BREAKING CHANGES

* **names:** every entry of the nameResolvers option needs a synchronous normalize({ name }) method, or PKC() rejects the options; with @bitsocial/bso-resolver that means 0.3.0 or later, in the same upgrade. ERR_COMMUNITY_NAME_HAS_CAPITAL_LETTER, ERR_AUTHOR_NAME_HAS_CAPITAL_LETTER, ERR_ROLE_ADDRESS_NAME_HAS_CAPITAL_LETTER, ERR_CHALLENGE_EXCLUDE_NAME_HAS_CAPITAL_LETTER and ERR_CHALLENGE_ADDRESS_LIST_NAME_HAS_CAPITAL_LETTER are renamed to end in _NOT_NORMALIZED and carry the spelling to use in details.normalizedName. A name that is not normalized is no longer refused when no configured resolver can resolve it, which is always the case on an RPC client: its server refuses it at publish(). A local community already stored under a name that is not in normalized form can no longer be loaded, by name or by key: rename it before upgrading.

### Bug Fixes

* **names:** a name is valid only in the normalized form its resolver defines ([#678](https://github.com/pkcprotocol/pkc-js/issues/678)) ([4b4ab84](https://github.com/pkcprotocol/pkc-js/commit/4b4ab84fa093e22cbb16befee79483306050d430)), closes [#673](https://github.com/pkcprotocol/pkc-js/issues/673)

## [0.0.174](https://github.com/pkcprotocol/pkc-js/compare/v0.0.173...v0.0.174) (2026-12-07)

## [0.0.173](https://github.com/pkcprotocol/pkc-js/compare/v0.0.172...v0.0.173) (2026-12-07)

### ⚠ BREAKING CHANGES

* **comment-update:** comment.pseudonymityAuthorTag and commentUpdate.pseudonymityAuthorTag are removed and communities stop publishing the tag. Clients that matched it to recognise an account's own posts on pseudonymous boards will find no matches from upgraded communities and should drop that check; account export and import carry own posts to a second device.

### Features

* **community:** queue lifecycle operations, abort challenge exchanges on edit or stop ([#660](https://github.com/pkcprotocol/pkc-js/issues/660)) ([7c6d298](https://github.com/pkcprotocol/pkc-js/commit/7c6d298ab345fb1a9cbd50acc4519409e58f23ba)), closes [#654](https://github.com/pkcprotocol/pkc-js/issues/654) [#654](https://github.com/pkcprotocol/pkc-js/issues/654) [#656](https://github.com/pkcprotocol/pkc-js/issues/656) [#656](https://github.com/pkcprotocol/pkc-js/issues/656) [#656](https://github.com/pkcprotocol/pkc-js/issues/656) [#656](https://github.com/pkcprotocol/pkc-js/issues/656) [#654](https://github.com/pkcprotocol/pkc-js/issues/654) [#654](https://github.com/pkcprotocol/pkc-js/issues/654) [#656](https://github.com/pkcprotocol/pkc-js/issues/656) [#654](https://github.com/pkcprotocol/pkc-js/issues/654) [#654](https://github.com/pkcprotocol/pkc-js/issues/654) [#656](https://github.com/pkcprotocol/pkc-js/issues/656) [#656](https://github.com/pkcprotocol/pkc-js/issues/656)

### Bug Fixes

* **comment-update:** stop publishing pseudonymityAuthorTag and remove the field ([#662](https://github.com/pkcprotocol/pkc-js/issues/662)) ([d32e7b0](https://github.com/pkcprotocol/pkc-js/commit/d32e7b0338699121f80376f8b936ba7f7733752e)), closes [#661](https://github.com/pkcprotocol/pkc-js/issues/661)

## [0.0.172](https://github.com/pkcprotocol/pkc-js/compare/v0.0.171...v0.0.172) (2026-12-04)

### Bug Fixes

* **deps:** compute CIDv0 with ipfs-unixfs-importer 17, dropping ipfs-only-hash and protobufjs 6 ([#659](https://github.com/pkcprotocol/pkc-js/issues/659)) ([429d1c3](https://github.com/pkcprotocol/pkc-js/commit/429d1c3e2889b70b0994ff9d0cce5be10bd4bfe9)), closes [#658](https://github.com/pkcprotocol/pkc-js/issues/658)

## [0.0.171](https://github.com/pkcprotocol/pkc-js/compare/v0.0.170...v0.0.171) (2026-12-01)

### ⚠ BREAKING CHANGES

* **challenges:** getChallenge and validateChallengeSettings no longer receive challengeSettings.
Read the entry from the factory's challengeSettings (bind it in the returned hooks: getChallenge:
(args) => getChallenge({ ...args, challengeSettings })) or as
community.settings.challenges[challengeIndex]. validateChallengeSettings now receives { community,
challengeIndex, log } and runs on every community.edit(), so an edit is refused while any
challenge rejects the post-edit community, including one whose package is uninstalled.

### Features

* **challenges:** challenge hooks get the community and challengeIndex, not challengeSettings ([#651](https://github.com/pkcprotocol/pkc-js/issues/651)) ([c23d63e](https://github.com/pkcprotocol/pkc-js/commit/c23d63e326ba5936c2d9005038e107cd0ee172a0)), closes [#649](https://github.com/pkcprotocol/pkc-js/issues/649) [#650](https://github.com/pkcprotocol/pkc-js/issues/650)

### Performance

* **db:** make the migration's duplicate-signature sweep linear ([#655](https://github.com/pkcprotocol/pkc-js/issues/655)) ([a292529](https://github.com/pkcprotocol/pkc-js/commit/a292529115ce5cf920201344b9d6974ffd494534)), closes [#652](https://github.com/pkcprotocol/pkc-js/issues/652) [#652](https://github.com/pkcprotocol/pkc-js/issues/652)

## [0.0.170](https://github.com/pkcprotocol/pkc-js/compare/v0.0.169...v0.0.170) (2026-12-01)

### Performance

* **community:** apply own subscribes to the shared pubsub topic list, do not read it again ([#637](https://github.com/pkcprotocol/pkc-js/issues/637)) ([be36e48](https://github.com/pkcprotocol/pkc-js/commit/be36e48c72bd645ffed8d043d3c2f697e4c22cab))
* **community:** give each kubo pubsub subscription a connection of its own, outside any pool ([#639](https://github.com/pkcprotocol/pkc-js/issues/639)) ([302b03a](https://github.com/pkcprotocol/pkc-js/commit/302b03ae8ee904e0421b9bfb5e5613b30dc7789a))
* replace lru-cache with an own cache that allocates per entry ([#638](https://github.com/pkcprotocol/pkc-js/issues/638)) ([74da502](https://github.com/pkcprotocol/pkc-js/commit/74da5029ff2385360dd3dd46e55c379c62cc070b))

## [0.0.169](https://github.com/pkcprotocol/pkc-js/compare/v0.0.168...v0.0.169) (2026-12-01)

### ⚠ BREAKING CHANGES

* **names:** `.bso` is now its own registry contract and no longer an alias of `.eth`, so `x.bso` and `x.eth` have diverged into two different names that can have different owners. Names are compared as exact strings everywhere and no letter case is folded. A comment signed for `x.eth` is not a member of the community `x.bso`, and clients reject any page that carries one, so a `.bso` community has to purge them to stay valid: on upgrade pkc-js purges, once and permanently, the comments signed for a `.eth` community name with the replies under them, and the comment edits and comment moderations signed that way (author bans issued through those moderations end). Back up your communities (the whole data path) before upgrading, since the purged rows cannot be restored any other way. Respell `.eth` entries in `roles`, `exclude.names` and whitelist or blacklist `addresses` to the name the author publishes under. A domain with an uppercase letter in those lists is now rejected on edit. Upgrade communities before clients, and stop any process running an older version on the same data path first.

### Bug Fixes

* **names:** treat x.bso and x.eth as different names ([#640](https://github.com/pkcprotocol/pkc-js/issues/640)) ([769b9b3](https://github.com/pkcprotocol/pkc-js/commit/769b9b38ebfc7fe3f5a95e74944780533f30a28c))

## [0.0.168](https://github.com/pkcprotocol/pkc-js/compare/v0.0.167...v0.0.168) (2026-11-30)

### Bug Fixes

* **rpc:** keep started communities across setSettings and auto-start, end late subscriptions ([#519](https://github.com/pkcprotocol/pkc-js/issues/519)) ([c408d2e](https://github.com/pkcprotocol/pkc-js/commit/c408d2e1709c1a577950c55c3a4ddc90f2d08d48)), closes [#516](https://github.com/pkcprotocol/pkc-js/issues/516) [#517](https://github.com/pkcprotocol/pkc-js/issues/517) [#537](https://github.com/pkcprotocol/pkc-js/issues/537) [#537](https://github.com/pkcprotocol/pkc-js/issues/537) [#632](https://github.com/pkcprotocol/pkc-js/issues/632)

## [0.0.167](https://github.com/pkcprotocol/pkc-js/compare/v0.0.166...v0.0.167) (2026-11-28)

### Bug Fixes

* align size limits, signature type, wallet entries and rename validation with the BSIPs ([#621](https://github.com/pkcprotocol/pkc-js/issues/621)) ([fc3eeef](https://github.com/pkcprotocol/pkc-js/commit/fc3eeef2acf8bc781c0358a96cf56ee1dca97a5a)), closes [#485](https://github.com/pkcprotocol/pkc-js/issues/485) [#485](https://github.com/pkcprotocol/pkc-js/issues/485) [#485](https://github.com/pkcprotocol/pkc-js/issues/485) [#619](https://github.com/pkcprotocol/pkc-js/issues/619) [#620](https://github.com/pkcprotocol/pkc-js/issues/620) [#485](https://github.com/pkcprotocol/pkc-js/issues/485) [#485](https://github.com/pkcprotocol/pkc-js/issues/485) [#485](https://github.com/pkcprotocol/pkc-js/issues/485) [#485](https://github.com/pkcprotocol/pkc-js/issues/485) [#485](https://github.com/pkcprotocol/pkc-js/issues/485)

## [0.0.166](https://github.com/pkcprotocol/pkc-js/compare/v0.0.165...v0.0.166) (2026-11-28)

### Bug Fixes

* **browser:** make every client work without crypto.subtle, libp2p-js included ([#581](https://github.com/pkcprotocol/pkc-js/issues/581)) ([74ae687](https://github.com/pkcprotocol/pkc-js/commit/74ae687f57ccfefe79955faefbedaadb16afde73)), closes [#506](https://github.com/pkcprotocol/pkc-js/issues/506)

## [0.0.165](https://github.com/pkcprotocol/pkc-js/compare/v0.0.164...v0.0.165) (2026-11-27)

### ⚠ BREAKING CHANGES

* **logger:** `log` is required wherever pkc-js types a challenge factory, `getChallenge`, a
page sort factory or a name resolver's `resolve()`, and `validateChallengeSettings` /
`validatePageSortSettings` now receive `{ ..., log }`. A name resolver's `destroy()` now receives
`{ log }`, so code that calls it directly must pass one. Implementations that ignore `log` are
unaffected. Code that calls these functions directly (a package's own tests, a client re-sorting
pages with a page sort factory) must pass a `log`.
`validateChallengeFileFactory(factory, { name, log })` and
`validatePageSortFileFactory(factory, { name, log })` now require the caller's `log`.

### Features

* **logger:** require the log passed to challenges, page sorts and name resolvers ([#626](https://github.com/pkcprotocol/pkc-js/issues/626)) ([a910aa4](https://github.com/pkcprotocol/pkc-js/commit/a910aa477ed29bc600d10d6ba4e81dca985588c9)), closes [#625](https://github.com/pkcprotocol/pkc-js/issues/625)

## [0.0.164](https://github.com/pkcprotocol/pkc-js/compare/v0.0.163...v0.0.164) (2026-11-27)

### Features

* **logger:** per-identifier logs via tagged loggers, pkc.getLogs and a getLogs RPC method ([#506](https://github.com/pkcprotocol/pkc-js/issues/506)) ([14af7b8](https://github.com/pkcprotocol/pkc-js/commit/14af7b80789af3d297a1750ce0ea23b9d9ff91c4)), closes [#493](https://github.com/pkcprotocol/pkc-js/issues/493) [#5f7600cef](https://github.com/pkcprotocol/pkc-js/issues/5f7600cef)

### Build

* **deps:** upgrade @pkcprotocol/pkc-logger 0.3.0 -> 0.3.1 ([#624](https://github.com/pkcprotocol/pkc-js/issues/624)) ([5dd8d0b](https://github.com/pkcprotocol/pkc-js/commit/5dd8d0be96574fc78232a8c01e73142185e09146))

## [0.0.163](https://github.com/pkcprotocol/pkc-js/compare/v0.0.162...v0.0.163) (2026-11-24)

### Bug Fixes

* **community:** a community loaded by key no longer key-migrates on a name its record claims ([#606](https://github.com/pkcprotocol/pkc-js/issues/606)) ([1855946](https://github.com/pkcprotocol/pkc-js/commit/18559462d4422e972abee9588983419c1314452c))

## [0.0.162](https://github.com/pkcprotocol/pkc-js/compare/v0.0.161...v0.0.162) (2026-11-24)

### Bug Fixes

* **gateways:** sort gateways and pubsub providers by their score ([#487](https://github.com/pkcprotocol/pkc-js/issues/487)) ([41eecf3](https://github.com/pkcprotocol/pkc-js/commit/41eecf3227623c7c785f5d88250906019dd1a847))

## [0.0.161](https://github.com/pkcprotocol/pkc-js/compare/v0.0.160...v0.0.161) (2026-11-24)

### Bug Fixes

* raise the libp2p-js per-peer pubsub topic budget and release kubo IPNS subscriptions ([#604](https://github.com/pkcprotocol/pkc-js/issues/604)) ([c3dda5f](https://github.com/pkcprotocol/pkc-js/commit/c3dda5f90b3fbfe3a34051ddbe67535297ede037)), closes [#602](https://github.com/pkcprotocol/pkc-js/issues/602) [#602](https://github.com/pkcprotocol/pkc-js/issues/602)

## [0.0.160](https://github.com/pkcprotocol/pkc-js/compare/v0.0.159...v0.0.160) (2026-11-24)

### Bug Fixes

* **pages:** keep the RPC page state while fetching, and fetch pages of sorts not seen yet ([#609](https://github.com/pkcprotocol/pkc-js/issues/609)) ([2b1c6fc](https://github.com/pkcprotocol/pkc-js/commit/2b1c6fcf6577d0527184c6a02f1b47c9f176d0da))

## [0.0.159](https://github.com/pkcprotocol/pkc-js/compare/v0.0.158...v0.0.159) (2026-11-23)

### Features

* **comment-update:** add community-issued pseudonymityAuthorTag ([#600](https://github.com/pkcprotocol/pkc-js/issues/600)) ([7264bba](https://github.com/pkcprotocol/pkc-js/commit/7264bba690e923cc3cfb71ba2a3f50cbe7b5a3c5)), closes [#381](https://github.com/pkcprotocol/pkc-js/issues/381)

### Bug Fixes

* **helia:** keep libp2p-js fetches working when an install has two multiformats copies ([#580](https://github.com/pkcprotocol/pkc-js/issues/580)) ([5e046b4](https://github.com/pkcprotocol/pkc-js/commit/5e046b4cd99f2d22049e18710935d5187d6fc8bb))
* report failures of unawaited entry points as errors instead of ending the process ([#598](https://github.com/pkcprotocol/pkc-js/issues/598)) ([4b640ee](https://github.com/pkcprotocol/pkc-js/commit/4b640ee6bb4e4035a16fef479202f6cda7cfe67a))

## [0.0.158](https://github.com/pkcprotocol/pkc-js/compare/v0.0.157...v0.0.158) (2026-11-23)

### Features

* **comment-update:** mark the comment an author was banned from (authorBanExpiresAt) ([#560](https://github.com/pkcprotocol/pkc-js/issues/560)) ([afe2e3e](https://github.com/pkcprotocol/pkc-js/commit/afe2e3e7e48bf1c4b52cbd23c53d31a06e596024)), closes [#363](https://github.com/pkcprotocol/pkc-js/issues/363)

### Bug Fixes

* **community:** rewrite the posts of a postUpdates bucket that MFS lost ([#593](https://github.com/pkcprotocol/pkc-js/issues/593)) ([ef4a93e](https://github.com/pkcprotocol/pkc-js/commit/ef4a93effcacdfa0738496d85e491a68b51420a5)), closes [#590](https://github.com/pkcprotocol/pkc-js/issues/590)

## [0.0.157](https://github.com/pkcprotocol/pkc-js/compare/v0.0.156...v0.0.157) (2026-11-23)

### Performance

* **community:** idle communities stop polling, and share the node-wide Kubo calls ([#579](https://github.com/pkcprotocol/pkc-js/issues/579)) ([c5b3bde](https://github.com/pkcprotocol/pkc-js/commit/c5b3bdec288edf8be029591a8b41e73295254526)), closes [#576](https://github.com/pkcprotocol/pkc-js/issues/576) [#430](https://github.com/pkcprotocol/pkc-js/issues/430) [#576](https://github.com/pkcprotocol/pkc-js/issues/576) [#576](https://github.com/pkcprotocol/pkc-js/issues/576) [#430](https://github.com/pkcprotocol/pkc-js/issues/430)

## [0.0.156](https://github.com/pkcprotocol/pkc-js/compare/v0.0.155...v0.0.156) (2026-11-23)

## [0.0.155](https://github.com/pkcprotocol/pkc-js/compare/v0.0.154...v0.0.155) (2026-11-23)

### Features

* **wallets:** verify and enforce author.wallets proofs per BSIP-22 ([#577](https://github.com/pkcprotocol/pkc-js/issues/577)) ([087b854](https://github.com/pkcprotocol/pkc-js/commit/087b8540e49f383af6fd126485a60a469ed559b0)), closes [#566](https://github.com/pkcprotocol/pkc-js/issues/566)

### Performance

* **pkc:** keep local communities in a registry, with one start lock per PKC instance ([#586](https://github.com/pkcprotocol/pkc-js/issues/586)) ([d32fd05](https://github.com/pkcprotocol/pkc-js/commit/d32fd0569ca7e2289102a7375f392cbad2585d44)), closes [#576](https://github.com/pkcprotocol/pkc-js/issues/576) [#585](https://github.com/pkcprotocol/pkc-js/issues/585)

## [0.0.154](https://github.com/pkcprotocol/pkc-js/compare/v0.0.153...v0.0.154) (2026-11-21)

### Bug Fixes

* **ci:** skip Claude reviews on draft PRs [skip ci] [skip github-alerts] ([6b4e0f5](https://github.com/pkcprotocol/pkc-js/commit/6b4e0f549f440d5c8550f5d3df4fab039707ac5c))
* **community:** hold the start lock in the kernel so a killed process frees it at once ([#564](https://github.com/pkcprotocol/pkc-js/issues/564)) ([b8c8f53](https://github.com/pkcprotocol/pkc-js/commit/b8c8f53505596e670dbca9b6a8b64f391c4c8bdd)), closes [#546](https://github.com/pkcprotocol/pkc-js/issues/546) [#561](https://github.com/pkcprotocol/pkc-js/issues/561) [#546](https://github.com/pkcprotocol/pkc-js/issues/546)
* **publication:** publish once per instance, and fix the publish and update state-machine bugs ([#534](https://github.com/pkcprotocol/pkc-js/issues/534)) ([eb06f44](https://github.com/pkcprotocol/pkc-js/commit/eb06f44d145107e9a7058c218d59b253ae927d7a)), closes [#503](https://github.com/pkcprotocol/pkc-js/issues/503) [#270](https://github.com/pkcprotocol/pkc-js/issues/270) [#516](https://github.com/pkcprotocol/pkc-js/issues/516) [#517](https://github.com/pkcprotocol/pkc-js/issues/517) [#530](https://github.com/pkcprotocol/pkc-js/issues/530) [#516](https://github.com/pkcprotocol/pkc-js/issues/516) [#503](https://github.com/pkcprotocol/pkc-js/issues/503) [#362](https://github.com/pkcprotocol/pkc-js/issues/362) [#571](https://github.com/pkcprotocol/pkc-js/issues/571)

## [0.0.153](https://github.com/pkcprotocol/pkc-js/compare/v0.0.152...v0.0.153) (2026-11-17)

### Bug Fixes

* **comment-update:** sign and store challenge commentUpdate extra keys ([#573](https://github.com/pkcprotocol/pkc-js/issues/573)) ([1c2a0c8](https://github.com/pkcprotocol/pkc-js/commit/1c2a0c8529f9a9874b2d2186b23a621b0ae7fadd)), closes [#572](https://github.com/pkcprotocol/pkc-js/issues/572)

## [0.0.152](https://github.com/pkcprotocol/pkc-js/compare/v0.0.151...v0.0.152) (2026-11-17)

### ⚠ BREAKING CHANGES

* **challenges:** carry challenge answers as per-index records, not arrays (#569)

### Features

* **challenges:** carry challenge answers as per-index records, not arrays ([#569](https://github.com/pkcprotocol/pkc-js/issues/569)) ([c255031](https://github.com/pkcprotocol/pkc-js/commit/c255031b20854cf1af4b0c6a1953352e27c9f91a)), closes [#567](https://github.com/pkcprotocol/pkc-js/issues/567)

## [0.0.151](https://github.com/pkcprotocol/pkc-js/compare/v0.0.150...v0.0.151) (2026-11-17)

### Bug Fixes

* **comment:** look up community peers at once in getComment() and update() ([#563](https://github.com/pkcprotocol/pkc-js/issues/563)) ([d9acf5a](https://github.com/pkcprotocol/pkc-js/commit/d9acf5a6c2b42e0e30ef43d782152339d622f090)), closes [#562](https://github.com/pkcprotocol/pkc-js/issues/562) [#562](https://github.com/pkcprotocol/pkc-js/issues/562) [#562](https://github.com/pkcprotocol/pkc-js/issues/562)

## [0.0.150](https://github.com/pkcprotocol/pkc-js/compare/v0.0.149...v0.0.150) (2026-11-16)

### Bug Fixes

* write post updates by bucket swap only, end pubsub warmups on stop ([#555](https://github.com/pkcprotocol/pkc-js/issues/555)) ([3450989](https://github.com/pkcprotocol/pkc-js/commit/3450989ef22bf7efe231cb4ec3abff04549f4a35)), closes [#541](https://github.com/pkcprotocol/pkc-js/issues/541) [#551](https://github.com/pkcprotocol/pkc-js/issues/551) [#456](https://github.com/pkcprotocol/pkc-js/issues/456) [ipfs/kubo#11494](https://github.com/ipfs/kubo/issues/11494) [#556](https://github.com/pkcprotocol/pkc-js/issues/556) [#551](https://github.com/pkcprotocol/pkc-js/issues/551) [ipfs/kubo#11494](https://github.com/ipfs/kubo/issues/11494) [#556](https://github.com/pkcprotocol/pkc-js/issues/556)

## [0.0.149](https://github.com/pkcprotocol/pkc-js/compare/v0.0.148...v0.0.149) (2026-11-16)

### Bug Fixes

* **community:** drop the own-name IPNS resolve, publish with the stored sequence ([#548](https://github.com/pkcprotocol/pkc-js/issues/548)) ([3448445](https://github.com/pkcprotocol/pkc-js/commit/344844581a0f436db77d675277b55651f1c50d9c)), closes [#239](https://github.com/pkcprotocol/pkc-js/issues/239) [#553](https://github.com/pkcprotocol/pkc-js/issues/553) [#239](https://github.com/pkcprotocol/pkc-js/issues/239) [#553](https://github.com/pkcprotocol/pkc-js/issues/553)

## [0.0.148](https://github.com/pkcprotocol/pkc-js/compare/v0.0.147...v0.0.148) (2026-11-16)

### Bug Fixes

* **community:** ignore forged challenge messages, rate-limit per community, unpin raced approvals ([#523](https://github.com/pkcprotocol/pkc-js/issues/523)) ([8ef97a1](https://github.com/pkcprotocol/pkc-js/commit/8ef97a15ef4937024c158de68645b75d7df3fb16))

## [0.0.147](https://github.com/pkcprotocol/pkc-js/compare/v0.0.146...v0.0.147) (2026-11-16)

### Bug Fixes

* **community:** stop on a lost start lock, atomic table migration, no deferred delete of a live DB ([#521](https://github.com/pkcprotocol/pkc-js/issues/521)) ([3b01e27](https://github.com/pkcprotocol/pkc-js/commit/3b01e27640cb9444913d72fd1ff50a6b291cb9d8))
* retry failed CommentUpdate lookups, undo failed renames, fix flaky state and modqueue tests ([#544](https://github.com/pkcprotocol/pkc-js/issues/544)) ([2cc042c](https://github.com/pkcprotocol/pkc-js/commit/2cc042cb7b3a9c0a61a7800299bf172a888e0e02)), closes [#515](https://github.com/pkcprotocol/pkc-js/issues/515) [#514](https://github.com/pkcprotocol/pkc-js/issues/514) [#513](https://github.com/pkcprotocol/pkc-js/issues/513) [#497](https://github.com/pkcprotocol/pkc-js/issues/497) [#540](https://github.com/pkcprotocol/pkc-js/issues/540) [#540](https://github.com/pkcprotocol/pkc-js/issues/540) [#514](https://github.com/pkcprotocol/pkc-js/issues/514) [#514](https://github.com/pkcprotocol/pkc-js/issues/514) [#543](https://github.com/pkcprotocol/pkc-js/issues/543) [#540](https://github.com/pkcprotocol/pkc-js/issues/540) [#543](https://github.com/pkcprotocol/pkc-js/issues/543) [#543](https://github.com/pkcprotocol/pkc-js/issues/543)

## [0.0.146](https://github.com/pkcprotocol/pkc-js/compare/v0.0.145...v0.0.146) (2026-11-15)

### Bug Fixes

* **community:** order overlapping start(), stop() and update() calls, store edits at once ([#527](https://github.com/pkcprotocol/pkc-js/issues/527)) ([7971c56](https://github.com/pkcprotocol/pkc-js/commit/7971c56109ac9f474634eb4c3176c8bb8b34bd39)), closes [#516](https://github.com/pkcprotocol/pkc-js/issues/516)
* **publication:** report a silent challenge deadline as a missing response, not provider errors ([#552](https://github.com/pkcprotocol/pkc-js/issues/552)) ([7b090d3](https://github.com/pkcprotocol/pkc-js/commit/7b090d321be9287f802779546e29e58b56ca3646)), closes [#362](https://github.com/pkcprotocol/pkc-js/issues/362)

## [0.0.145](https://github.com/pkcprotocol/pkc-js/compare/v0.0.144...v0.0.145) (2026-11-15)

## [0.0.144](https://github.com/pkcprotocol/pkc-js/compare/v0.0.143...v0.0.144) (2026-11-13)

### Bug Fixes

* **pkc:** deliver shared resolves and fetches to every caller, start gateway timeouts per request ([#536](https://github.com/pkcprotocol/pkc-js/issues/536)) ([b9405ff](https://github.com/pkcprotocol/pkc-js/commit/b9405ff1c79bd25c5bd754e22a898dee5e450b07)), closes [#353](https://github.com/pkcprotocol/pkc-js/issues/353)

## [0.0.143](https://github.com/pkcprotocol/pkc-js/compare/v0.0.142...v0.0.143) (2026-11-13)

### Features

* **community:** let a settings.pages entry choose its wire key ([#483](https://github.com/pkcprotocol/pkc-js/issues/483)) ([#538](https://github.com/pkcprotocol/pkc-js/issues/538)) ([6a1c5ff](https://github.com/pkcprotocol/pkc-js/commit/6a1c5ffe7ade88ac544695ab822eed34b0491940))

### Performance

* **community:** make the author cascade cheap on one-author boards ([#471](https://github.com/pkcprotocol/pkc-js/issues/471)) ([#494](https://github.com/pkcprotocol/pkc-js/issues/494)) ([4a916e8](https://github.com/pkcprotocol/pkc-js/commit/4a916e881c8f21b98558bf3e72ab6845519a0cab))

## [0.0.142](https://github.com/pkcprotocol/pkc-js/compare/v0.0.141...v0.0.142) (2026-11-10)

### Bug Fixes

* stop leaking publications, RPC communities and SQLite statements; add leak suite and soak ([#503](https://github.com/pkcprotocol/pkc-js/issues/503)) ([bb1a124](https://github.com/pkcprotocol/pkc-js/commit/bb1a124d3e7e0fa75c85c13c5bbc364733e02df2)), closes [#488](https://github.com/pkcprotocol/pkc-js/issues/488) [#490](https://github.com/pkcprotocol/pkc-js/issues/490) [#496](https://github.com/pkcprotocol/pkc-js/issues/496) [#488](https://github.com/pkcprotocol/pkc-js/issues/488) [#490](https://github.com/pkcprotocol/pkc-js/issues/490) [#488](https://github.com/pkcprotocol/pkc-js/issues/488) [#490](https://github.com/pkcprotocol/pkc-js/issues/490) [#488](https://github.com/pkcprotocol/pkc-js/issues/488) [#496](https://github.com/pkcprotocol/pkc-js/issues/496) [#496](https://github.com/pkcprotocol/pkc-js/issues/496) [#490](https://github.com/pkcprotocol/pkc-js/issues/490) [#502](https://github.com/pkcprotocol/pkc-js/issues/502) [#502](https://github.com/pkcprotocol/pkc-js/issues/502)

## [0.0.141](https://github.com/pkcprotocol/pkc-js/compare/v0.0.140...v0.0.141) (2026-11-10)

## [0.0.140](https://github.com/pkcprotocol/pkc-js/compare/v0.0.139...v0.0.140) (2026-11-10)

### Bug Fixes

* **community:** measure a page's DAG size as one file when chunking, not per entry ([#504](https://github.com/pkcprotocol/pkc-js/issues/504)) ([#510](https://github.com/pkcprotocol/pkc-js/issues/510)) ([54ad72e](https://github.com/pkcprotocol/pkc-js/commit/54ad72e415490294ac0475db52aa82ae2b61bc77))

## [0.0.139](https://github.com/pkcprotocol/pkc-js/compare/v0.0.138...v0.0.139) (2026-11-10)

### Features

* **helia:** dial seeders over WebTransport from browsers, private-only providers last ([#492](https://github.com/pkcprotocol/pkc-js/issues/492)) ([de66d90](https://github.com/pkcprotocol/pkc-js/commit/de66d90bfbc61fafc6e0e97027c2fb65623542e8)), closes [#166](https://github.com/pkcprotocol/pkc-js/issues/166) [#475](https://github.com/pkcprotocol/pkc-js/issues/475) [#495](https://github.com/pkcprotocol/pkc-js/issues/495) [#475](https://github.com/pkcprotocol/pkc-js/issues/475)

## [0.0.138](https://github.com/pkcprotocol/pkc-js/compare/v0.0.137...v0.0.138) (2026-11-09)

### Bug Fixes

* **ci:** release only after a push to master, not a fork PR's CI run ([#501](https://github.com/pkcprotocol/pkc-js/issues/501)) ([f8baf41](https://github.com/pkcprotocol/pkc-js/commit/f8baf41645579494427af1776f3a76e46f4e7464))

## [0.0.137](https://github.com/pkcprotocol/pkc-js/compare/v0.0.136...v0.0.137) (2026-11-09)

## [0.0.136](https://github.com/pkcprotocol/pkc-js/compare/v0.0.135...v0.0.136) (2026-11-08)

### Bug Fixes

* **rpc:** require the auth key for web pages connecting over loopback ([5f7600c](https://github.com/pkcprotocol/pkc-js/commit/5f7600cef1a1b5ecbdf29603b9217998f3047b65))

## [0.0.135](https://github.com/pkcprotocol/pkc-js/compare/v0.0.134...v0.0.135) (2026-11-03)

### Bug Fixes

* **rpc:** reconnect after a clean server shutdown and report connection loss ([#480](https://github.com/pkcprotocol/pkc-js/issues/480)) ([d1d97f6](https://github.com/pkcprotocol/pkc-js/commit/d1d97f6c56a3d1ae82db5fb0a00c2608e50758a5)), closes [#479](https://github.com/pkcprotocol/pkc-js/issues/479) [#479](https://github.com/pkcprotocol/pkc-js/issues/479) [#482](https://github.com/pkcprotocol/pkc-js/issues/482)

## [0.0.134](https://github.com/pkcprotocol/pkc-js/compare/v0.0.133...v0.0.134) (2026-11-03)

### Bug Fixes

* **pages:** rebuild reply pages exactly as signed so the update cycle can't wedge ([#477](https://github.com/pkcprotocol/pkc-js/issues/477)) ([#478](https://github.com/pkcprotocol/pkc-js/issues/478)) ([e3f2d9a](https://github.com/pkcprotocol/pkc-js/commit/e3f2d9a11c34e3633d86cda2e0281ebb8c103581))

## [0.0.133](https://github.com/pkcprotocol/pkc-js/compare/v0.0.132...v0.0.133) (2026-11-02)

### Bug Fixes

* **community:** finish a rename before restarting so its cycle can't race the postUpdates move ([#470](https://github.com/pkcprotocol/pkc-js/issues/470)) ([b335791](https://github.com/pkcprotocol/pkc-js/commit/b3357912c7ad0b0ec029ef0cc82c62fc33ce74f2)), closes [#469](https://github.com/pkcprotocol/pkc-js/issues/469) [#469](https://github.com/pkcprotocol/pkc-js/issues/469) [#469](https://github.com/pkcprotocol/pkc-js/issues/469) [#469](https://github.com/pkcprotocol/pkc-js/issues/469)
* **signatures:** reject forged CommentUpdate.edit (other comment, unsigned fields, cache) ([#474](https://github.com/pkcprotocol/pkc-js/issues/474)) ([1acb264](https://github.com/pkcprotocol/pkc-js/commit/1acb26404dd0b5317b880351102e564bf05a9c50)), closes [#473](https://github.com/pkcprotocol/pkc-js/issues/473)

## [0.0.132](https://github.com/pkcprotocol/pkc-js/compare/v0.0.131...v0.0.132) (2026-10-30)

### Features

* **comment:** add comment.gallery for multiple media per comment ([#436](https://github.com/pkcprotocol/pkc-js/issues/436)) ([#457](https://github.com/pkcprotocol/pkc-js/issues/457)) ([f2db558](https://github.com/pkcprotocol/pkc-js/commit/f2db5587bd0a4ee1d1621d0ab4d91c7f08b8765d))

### Bug Fixes

* **deps:** node-forge 1.4.2 (GHSA-86w9-cpqp-85rv), uuid 14, undici 8, libp2p/helia patch bumps ([#467](https://github.com/pkcprotocol/pkc-js/issues/467)) ([321c139](https://github.com/pkcprotocol/pkc-js/commit/321c139a603b2c1b18f238de66e4e3d22ce54c01)), closes [#466](https://github.com/pkcprotocol/pkc-js/issues/466)

## [0.0.131](https://github.com/pkcprotocol/pkc-js/compare/v0.0.130...v0.0.131) (2026-10-30)

### Bug Fixes

* **pkc:** fail createCommunity after an early invalid communities list, contain lock check errors ([#465](https://github.com/pkcprotocol/pkc-js/issues/465)) ([15f6708](https://github.com/pkcprotocol/pkc-js/commit/15f670859efa0807835a9c342964259f3406e966))

## [0.0.130](https://github.com/pkcprotocol/pkc-js/compare/v0.0.129...v0.0.130) (2026-10-30)

## [0.0.129](https://github.com/pkcprotocol/pkc-js/compare/v0.0.128...v0.0.129) (2026-10-30)

### ⚠ BREAKING CHANGES

* **pkc:** pkc.communities entries are objects instead of address
strings, and communitieschange listeners receive { communities }.

### Features

* **pkc:** list communities as { name, publicKey, address, started } entries ([#460](https://github.com/pkcprotocol/pkc-js/issues/460)) ([276ea3c](https://github.com/pkcprotocol/pkc-js/commit/276ea3c093ed745b78619f90a192cd3625ea8514)), closes [#455](https://github.com/pkcprotocol/pkc-js/issues/455) [#141](https://github.com/pkcprotocol/pkc-js/issues/141)

## [0.0.128](https://github.com/pkcprotocol/pkc-js/compare/v0.0.127...v0.0.128) (2026-10-29)

### Performance

* **comment:** skip a post's unchanged CommentUpdate by its postUpdates file cid ([#312](https://github.com/pkcprotocol/pkc-js/issues/312)) ([#459](https://github.com/pkcprotocol/pkc-js/issues/459)) ([a101ed7](https://github.com/pkcprotocol/pkc-js/commit/a101ed7b7126a9ce40ed20cd5f3e21d8b0f48ace))

## [0.0.127](https://github.com/pkcprotocol/pkc-js/compare/v0.0.126...v0.0.127) (2026-10-29)

### Bug Fixes

* **pages:** stop page doubling at 32 MiB so a large sort no longer throws RangeError ([#360](https://github.com/pkcprotocol/pkc-js/issues/360)) ([#458](https://github.com/pkcprotocol/pkc-js/issues/458)) ([08c2c9d](https://github.com/pkcprotocol/pkc-js/commit/08c2c9d4b01af646a2800f46c6a47f630be9e71f))

## [0.0.126](https://github.com/pkcprotocol/pkc-js/compare/v0.0.125...v0.0.126) (2026-10-27)

### Bug Fixes

* deflake state-order, startup-burst and RPC-timeout tests ([#435](https://github.com/pkcprotocol/pkc-js/issues/435) [#437](https://github.com/pkcprotocol/pkc-js/issues/437) [#265](https://github.com/pkcprotocol/pkc-js/issues/265) [#266](https://github.com/pkcprotocol/pkc-js/issues/266) [#253](https://github.com/pkcprotocol/pkc-js/issues/253)) ([#449](https://github.com/pkcprotocol/pkc-js/issues/449)) ([00d4231](https://github.com/pkcprotocol/pkc-js/commit/00d4231e0a702c4e6935604aedda7a50e36b9a92)), closes [#330](https://github.com/pkcprotocol/pkc-js/issues/330) [#456](https://github.com/pkcprotocol/pkc-js/issues/456)

## [0.0.125](https://github.com/pkcprotocol/pkc-js/compare/v0.0.124...v0.0.125) (2026-10-27)

### Features

* **community-list:** add CommunityList, immutable signed lists of curated communities ([#309](https://github.com/pkcprotocol/pkc-js/issues/309)) ([b619f17](https://github.com/pkcprotocol/pkc-js/commit/b619f17c9b12e7c650aacde532943a1adb1ffb5d)), closes [#21](https://github.com/pkcprotocol/pkc-js/issues/21) [#342](https://github.com/pkcprotocol/pkc-js/issues/342) [#353](https://github.com/pkcprotocol/pkc-js/issues/353)

### Bug Fixes

* **deps:** bump undici, zod, ws, uuid and probe-image-size for security advisories ([#452](https://github.com/pkcprotocol/pkc-js/issues/452)) ([f65551c](https://github.com/pkcprotocol/pkc-js/commit/f65551c080ee79689859b7d3188ec4de285a4fae))

## [0.0.124](https://github.com/pkcprotocol/pkc-js/compare/v0.0.123...v0.0.124) (2026-10-23)

### Bug Fixes

* **community:** match author names across .bso/.eth and letter case ([#424](https://github.com/pkcprotocol/pkc-js/issues/424)) ([#445](https://github.com/pkcprotocol/pkc-js/issues/445)) ([88dbac3](https://github.com/pkcprotocol/pkc-js/commit/88dbac3d1de69084d2c48c84641db3a7b1e8fd9e))

## [0.0.123](https://github.com/pkcprotocol/pkc-js/compare/v0.0.122...v0.0.123) (2026-10-23)

### Bug Fixes

* **community:** reject publications whose author.name has an uppercase letter ([#447](https://github.com/pkcprotocol/pkc-js/issues/447)) ([#448](https://github.com/pkcprotocol/pkc-js/issues/448)) ([134cacc](https://github.com/pkcprotocol/pkc-js/commit/134cacc15ae443a7b2a050dc059bdc105617faa4))

## [0.0.122](https://github.com/pkcprotocol/pkc-js/compare/v0.0.121...v0.0.122) (2026-10-23)

### Bug Fixes

* **helia:** turn off the delegated-routing Cache API cache and delete leftovers ([#442](https://github.com/pkcprotocol/pkc-js/issues/442)) ([f49e396](https://github.com/pkcprotocol/pkc-js/commit/f49e39648794ffd7177344e21ac438d4f5ddebfd)), closes [ipfs/helia-delegated-routing-v1-http-api#208](https://github.com/ipfs/helia-delegated-routing-v1-http-api/issues/208)

## [0.0.121](https://github.com/pkcprotocol/pkc-js/compare/v0.0.120...v0.0.121) (2026-10-23)

### Bug Fixes

* **signer:** reject AES-GCM decryption when the authentication tag does not match ([#418](https://github.com/pkcprotocol/pkc-js/issues/418)) ([#441](https://github.com/pkcprotocol/pkc-js/issues/441)) ([6cdd530](https://github.com/pkcprotocol/pkc-js/commit/6cdd5301c0a28f40e56c7c23b80461ab47bcb605))

## [0.0.120](https://github.com/pkcprotocol/pkc-js/compare/v0.0.119...v0.0.120) (2026-10-23)

### Bug Fixes

* **community:** apply one identity rule to pages and to name edits ([#401](https://github.com/pkcprotocol/pkc-js/issues/401), [#430](https://github.com/pkcprotocol/pkc-js/issues/430)) ([#414](https://github.com/pkcprotocol/pkc-js/issues/414)) ([c6b6f93](https://github.com/pkcprotocol/pkc-js/commit/c6b6f93219a3d6c4e4d419c462a2e7693c1ef0c2)), closes [#413](https://github.com/pkcprotocol/pkc-js/issues/413)

## [0.0.119](https://github.com/pkcprotocol/pkc-js/compare/v0.0.118...v0.0.119) (2026-10-21)

### Features

* **community:** author profiles as a community configuration, with suggested.uiType ([#31](https://github.com/pkcprotocol/pkc-js/issues/31)) ([#268](https://github.com/pkcprotocol/pkc-js/issues/268)) ([1bd1b5c](https://github.com/pkcprotocol/pkc-js/commit/1bd1b5c4d2ab1141b03d34dbf98f0a5c80433cc9)), closes [#32](https://github.com/pkcprotocol/pkc-js/issues/32) [#237](https://github.com/pkcprotocol/pkc-js/issues/237) [#287](https://github.com/pkcprotocol/pkc-js/issues/287) [#294](https://github.com/pkcprotocol/pkc-js/issues/294) [#267](https://github.com/pkcprotocol/pkc-js/issues/267)

## [0.0.118](https://github.com/pkcprotocol/pkc-js/compare/v0.0.117...v0.0.118) (2026-10-20)

### Bug Fixes

* **challenges:** name unregistered challenges and refuse to start until they load ([#429](https://github.com/pkcprotocol/pkc-js/issues/429)) ([9ddba5a](https://github.com/pkcprotocol/pkc-js/commit/9ddba5a7fb5cf86747fbe19a6e2c482bfa116212)), closes [#428](https://github.com/pkcprotocol/pkc-js/issues/428) [#428](https://github.com/pkcprotocol/pkc-js/issues/428) [#428](https://github.com/pkcprotocol/pkc-js/issues/428)

## [0.0.117](https://github.com/pkcprotocol/pkc-js/compare/v0.0.116...v0.0.117) (2026-10-20)

### Bug Fixes

* **rpc:** keep RPC subscriptions alive across websocket reconnects ([#425](https://github.com/pkcprotocol/pkc-js/issues/425)) ([#426](https://github.com/pkcprotocol/pkc-js/issues/426)) ([c6ef875](https://github.com/pkcprotocol/pkc-js/commit/c6ef8759f985b3830cca1a57671e8a5bea6c3fc6))

## [0.0.116](https://github.com/pkcprotocol/pkc-js/compare/v0.0.115...v0.0.116) (2026-10-20)

### Bug Fixes

* **community:** keep a purge and its moderation row when MFS cleanup fails ([#420](https://github.com/pkcprotocol/pkc-js/issues/420)) ([#421](https://github.com/pkcprotocol/pkc-js/issues/421)) ([3db8af3](https://github.com/pkcprotocol/pkc-js/commit/3db8af3a2bda422586e704b41945fe1c257408d8))

## [0.0.115](https://github.com/pkcprotocol/pkc-js/compare/v0.0.114...v0.0.115) (2026-10-19)

### Features

* **community:** reload challenge and page sort packages in running communities ([#415](https://github.com/pkcprotocol/pkc-js/issues/415)) ([2a95dcb](https://github.com/pkcprotocol/pkc-js/commit/2a95dcb76897c17961d7dcdbbf3ef11d71ca56eb))

### Bug Fixes

* **community:** stop a failing exchange rolling back another exchange's insert ([#417](https://github.com/pkcprotocol/pkc-js/issues/417)) ([#419](https://github.com/pkcprotocol/pkc-js/issues/419)) ([9571e37](https://github.com/pkcprotocol/pkc-js/commit/9571e3732edc827143e000464410c2cc61a8dfc9)), closes [#387](https://github.com/pkcprotocol/pkc-js/issues/387) [#387](https://github.com/pkcprotocol/pkc-js/issues/387)
* **pubsub:** retry and fall back when a pubsub subscribe fails to connect ([#422](https://github.com/pkcprotocol/pkc-js/issues/422)) ([#423](https://github.com/pkcprotocol/pkc-js/issues/423)) ([74f5b83](https://github.com/pkcprotocol/pkc-js/commit/74f5b83f76b1ad147dccfdb9af930428cc55ea99))

## [0.0.114](https://github.com/pkcprotocol/pkc-js/compare/v0.0.113...v0.0.114) (2026-10-18)

### Bug Fixes

* **ci:** run one release at a time so overlapping runs cannot publish the same version ([c036a2e](https://github.com/pkcprotocol/pkc-js/commit/c036a2e41b10216b4259384c9ba142bb0a6fb6fc)), closes [#408](https://github.com/pkcprotocol/pkc-js/issues/408)
* **release:** publish the [#408](https://github.com/pkcprotocol/pkc-js/issues/408) tombstone fix as 0.0.114 ([f2d0229](https://github.com/pkcprotocol/pkc-js/commit/f2d02295b94b72a8c515f8bf0bd10764b7086141))

## [0.0.113](https://github.com/pkcprotocol/pkc-js/compare/v0.0.112...v0.0.113) (2026-10-18)

### Bug Fixes

* **community:** skip removed/deleted replies in reply counts and bumps, keep the replies under them ([#404](https://github.com/pkcprotocol/pkc-js/issues/404)) ([29e0206](https://github.com/pkcprotocol/pkc-js/commit/29e020614277af10fb047f73cc3311cb4472f2ed)), closes [#403](https://github.com/pkcprotocol/pkc-js/issues/403) [#403](https://github.com/pkcprotocol/pkc-js/issues/403) [#405](https://github.com/pkcprotocol/pkc-js/issues/405) [#405](https://github.com/pkcprotocol/pkc-js/issues/405) [#403](https://github.com/pkcprotocol/pkc-js/issues/403) [#405](https://github.com/pkcprotocol/pkc-js/issues/405)
* **pages:** pass tombstone replies to requireReplies page sorts ([#408](https://github.com/pkcprotocol/pkc-js/issues/408)) ([0ac709c](https://github.com/pkcprotocol/pkc-js/commit/0ac709c8f07cded5d71290f88ced4c9c565ad6bd)), closes [#407](https://github.com/pkcprotocol/pkc-js/issues/407) [#407](https://github.com/pkcprotocol/pkc-js/issues/407) [#407](https://github.com/pkcprotocol/pkc-js/issues/407) [#407](https://github.com/pkcprotocol/pkc-js/issues/407)

## [0.0.112](https://github.com/pkcprotocol/pkc-js/compare/v0.0.111...v0.0.112) (2026-10-18)

### Bug Fixes

* **types:** let a page entry pass as PageSortReplyEntry under exactOptionalPropertyTypes ([470b742](https://github.com/pkcprotocol/pkc-js/commit/470b74295ec99d9ae2049c5c79e003146a07c7eb)), closes [#402](https://github.com/pkcprotocol/pkc-js/issues/402)

## [0.0.111](https://github.com/pkcprotocol/pkc-js/compare/v0.0.110...v0.0.111) (2026-10-18)

### Bug Fixes

* **community:** give an author's concurrent publications one pseudonymity alias ([#399](https://github.com/pkcprotocol/pkc-js/issues/399)) ([#400](https://github.com/pkcprotocol/pkc-js/issues/400)) ([df73eec](https://github.com/pkcprotocol/pkc-js/commit/df73eece358e19e37ac2509db3d444afd0112b65))

## [0.0.110](https://github.com/pkcprotocol/pkc-js/compare/v0.0.109...v0.0.110) (2026-10-17)

### Features

* **types:** export page sort settings entry and score argument types ([#397](https://github.com/pkcprotocol/pkc-js/issues/397)) ([#398](https://github.com/pkcprotocol/pkc-js/issues/398)) ([3f35c22](https://github.com/pkcprotocol/pkc-js/commit/3f35c22c1822094dc5df082e98b76f3a3a6fcc2e))

## [0.0.109](https://github.com/pkcprotocol/pkc-js/compare/v0.0.108...v0.0.109) (2026-10-16)

### Bug Fixes

* **clients:** decode streamed gateway bodies with stream:true to keep split multi-byte chars ([#395](https://github.com/pkcprotocol/pkc-js/issues/395)) ([#396](https://github.com/pkcprotocol/pkc-js/issues/396)) ([fba1c51](https://github.com/pkcprotocol/pkc-js/commit/fba1c5143a4aa25f9f1939094671a4fe8df7f54b)), closes [#321](https://github.com/pkcprotocol/pkc-js/issues/321)

## [0.0.108](https://github.com/pkcprotocol/pkc-js/compare/v0.0.107...v0.0.108) (2026-10-16)

### Features

* **community:** configurable page sorts via settings.pages ([#73](https://github.com/pkcprotocol/pkc-js/issues/73)) ([#346](https://github.com/pkcprotocol/pkc-js/issues/346)) ([6882fa2](https://github.com/pkcprotocol/pkc-js/commit/6882fa286c1eeb71bd1ac3d8f93ff2e56ad641fe)), closes [#348](https://github.com/pkcprotocol/pkc-js/issues/348) [#351](https://github.com/pkcprotocol/pkc-js/issues/351) [#351](https://github.com/pkcprotocol/pkc-js/issues/351) [#352](https://github.com/pkcprotocol/pkc-js/issues/352) [#352](https://github.com/pkcprotocol/pkc-js/issues/352) [#355](https://github.com/pkcprotocol/pkc-js/issues/355) [#355](https://github.com/pkcprotocol/pkc-js/issues/355) [#355](https://github.com/pkcprotocol/pkc-js/issues/355) [#142](https://github.com/pkcprotocol/pkc-js/issues/142) [#304](https://github.com/pkcprotocol/pkc-js/issues/304) [#355](https://github.com/pkcprotocol/pkc-js/issues/355) [#355](https://github.com/pkcprotocol/pkc-js/issues/355) [#355](https://github.com/pkcprotocol/pkc-js/issues/355) [#359](https://github.com/pkcprotocol/pkc-js/issues/359) [#359](https://github.com/pkcprotocol/pkc-js/issues/359) [#351](https://github.com/pkcprotocol/pkc-js/issues/351) [#386](https://github.com/pkcprotocol/pkc-js/issues/386) [#387](https://github.com/pkcprotocol/pkc-js/issues/387) [#386](https://github.com/pkcprotocol/pkc-js/issues/386) [#386](https://github.com/pkcprotocol/pkc-js/issues/386) [#389](https://github.com/pkcprotocol/pkc-js/issues/389) [#389](https://github.com/pkcprotocol/pkc-js/issues/389) [#389](https://github.com/pkcprotocol/pkc-js/issues/389) [#352](https://github.com/pkcprotocol/pkc-js/issues/352) [#352](https://github.com/pkcprotocol/pkc-js/issues/352)

### Bug Fixes

* **helia:** keep the newest IPNS record under concurrent local store writes ([#321](https://github.com/pkcprotocol/pkc-js/issues/321)) ([#394](https://github.com/pkcprotocol/pkc-js/issues/394)) ([2f5aa9f](https://github.com/pkcprotocol/pkc-js/commit/2f5aa9fdae5051c6a50a984774d62d18159860e9))

## [0.0.107](https://github.com/pkcprotocol/pkc-js/compare/v0.0.106...v0.0.107) (2026-10-16)

### Features

* **helia:** report ERR_COMMUNITY_UNREACHABLE_FROM_THIS_CLIENT for relay-only providers ([#377](https://github.com/pkcprotocol/pkc-js/issues/377)) ([#392](https://github.com/pkcprotocol/pkc-js/issues/392)) ([494ed7c](https://github.com/pkcprotocol/pkc-js/commit/494ed7ceca6535a2939611cbb25d452a076b9cf1)), closes [#215](https://github.com/pkcprotocol/pkc-js/issues/215)

### Bug Fixes

* **rpc:** emit updatingstatechange for succeeded, failed and waiting-retry over RPC ([#364](https://github.com/pkcprotocol/pkc-js/issues/364)) ([#393](https://github.com/pkcprotocol/pkc-js/issues/393)) ([41a38c9](https://github.com/pkcprotocol/pkc-js/commit/41a38c94fdda0ee6ee7ff9248afcf4199801a32a))

## [0.0.106](https://github.com/pkcprotocol/pkc-js/compare/v0.0.105...v0.0.106) (2026-10-16)

### Bug Fixes

* **community:** reject publications it cannot store verbatim instead of freezing the board ([#387](https://github.com/pkcprotocol/pkc-js/issues/387)) ([#388](https://github.com/pkcprotocol/pkc-js/issues/388)) ([a679a36](https://github.com/pkcprotocol/pkc-js/commit/a679a36f0fb3f0012f9035c54c9cd55675ed8d49))

## [0.0.105](https://github.com/pkcprotocol/pkc-js/compare/v0.0.104...v0.0.105) (2026-10-14)

### Bug Fixes

* **community:** retry IPNS resolve on undici connect timeout instead of stopping updates ([#384](https://github.com/pkcprotocol/pkc-js/issues/384)) ([#385](https://github.com/pkcprotocol/pkc-js/issues/385)) ([bc7fd42](https://github.com/pkcprotocol/pkc-js/commit/bc7fd4254e92fa561ef921cd42e9c62bbf39c81c)), closes [#265](https://github.com/pkcprotocol/pkc-js/issues/265) [#383](https://github.com/pkcprotocol/pkc-js/issues/383) [#346](https://github.com/pkcprotocol/pkc-js/issues/346) [#383](https://github.com/pkcprotocol/pkc-js/issues/383) [#265](https://github.com/pkcprotocol/pkc-js/issues/265) [#265](https://github.com/pkcprotocol/pkc-js/issues/265)
* **node:** stop listCommunitiesSync leaking an fd per directory under communities/ ([#382](https://github.com/pkcprotocol/pkc-js/issues/382)) ([ab2f3be](https://github.com/pkcprotocol/pkc-js/commit/ab2f3be3ca6011251d51f4c1da165c3df55943c1)), closes [#380](https://github.com/pkcprotocol/pkc-js/issues/380) [#380](https://github.com/pkcprotocol/pkc-js/issues/380)

## [0.0.104](https://github.com/pkcprotocol/pkc-js/compare/v0.0.103...v0.0.104) (2026-10-11)

### Bug Fixes

* **community:** report why an author name could not be verified, not a silent non-match ([#358](https://github.com/pkcprotocol/pkc-js/issues/358)) ([f35bff0](https://github.com/pkcprotocol/pkc-js/commit/f35bff09eb3f6c49cb374d160442cd92dc29706a)), closes [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#354](https://github.com/pkcprotocol/pkc-js/issues/354) [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#354](https://github.com/pkcprotocol/pkc-js/issues/354) [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#353](https://github.com/pkcprotocol/pkc-js/issues/353) [#353](https://github.com/pkcprotocol/pkc-js/issues/353)

## [0.0.103](https://github.com/pkcprotocol/pkc-js/compare/v0.0.102...v0.0.103) (2026-10-11)

### Bug Fixes

* **community:** make CommunityEdit.name owner-only like the legacy address field ([#374](https://github.com/pkcprotocol/pkc-js/issues/374)) ([2855535](https://github.com/pkcprotocol/pkc-js/commit/2855535028dcd02ab48ff944d6402ea0c5921c8d)), closes [#373](https://github.com/pkcprotocol/pkc-js/issues/373) [#373](https://github.com/pkcprotocol/pkc-js/issues/373)

## [0.0.102](https://github.com/pkcprotocol/pkc-js/compare/v0.0.101...v0.0.102) (2026-10-11)

### Features

* **community:** add features.noArchive to block archiving posts ([#366](https://github.com/pkcprotocol/pkc-js/issues/366)) ([c088cd2](https://github.com/pkcprotocol/pkc-js/commit/c088cd299d947d1c5efc9d456769c5f09db70c1e))

## [0.0.101](https://github.com/pkcprotocol/pkc-js/compare/v0.0.100...v0.0.101) (2026-09-08)

### Bug Fixes

* **community:** bind excludes, roles and address lists to the signer and drop exclude.address ([#294](https://github.com/pkcprotocol/pkc-js/issues/294)) ([1c8fb8e](https://github.com/pkcprotocol/pkc-js/commit/1c8fb8e09e05b1429b6411641b3bbf00ed44c371)), closes [#295](https://github.com/pkcprotocol/pkc-js/issues/295) [#333](https://github.com/pkcprotocol/pkc-js/issues/333)

## [0.0.100](https://github.com/pkcprotocol/pkc-js/compare/v0.0.99...v0.0.100) (2026-09-07)

### Bug Fixes

* **publication:** drop duplicate challenge deliveries and reject a second challenge answer ([#349](https://github.com/pkcprotocol/pkc-js/issues/349)) ([#350](https://github.com/pkcprotocol/pkc-js/issues/350)) ([2522fae](https://github.com/pkcprotocol/pkc-js/commit/2522fae41550c5bc7508f995d5d0893bfe727b64)), closes [#340](https://github.com/pkcprotocol/pkc-js/issues/340)

### Performance

* **community:** pace gateway polls on max-age, fix If-None-Match, publish 20s record ttl ([#338](https://github.com/pkcprotocol/pkc-js/issues/338)) ([bdec5c3](https://github.com/pkcprotocol/pkc-js/commit/bdec5c3f1d079afda8cb402505b70276d1cda096)), closes [#328](https://github.com/pkcprotocol/pkc-js/issues/328) [#328](https://github.com/pkcprotocol/pkc-js/issues/328) [#328](https://github.com/pkcprotocol/pkc-js/issues/328) [#328](https://github.com/pkcprotocol/pkc-js/issues/328)

## [0.0.99](https://github.com/pkcprotocol/pkc-js/compare/v0.0.98...v0.0.99) (2026-09-06)

### Bug Fixes

* answer overlapping challenge requests once and keep a challenged exchange alive ([#228](https://github.com/pkcprotocol/pkc-js/issues/228) [#340](https://github.com/pkcprotocol/pkc-js/issues/340)) ([#341](https://github.com/pkcprotocol/pkc-js/issues/341)) ([5556ae3](https://github.com/pkcprotocol/pkc-js/commit/5556ae34a6dfac473fe13597386e43ad5942d240))
* **helia:** end in-flight block fetches on caller abort and pkc.destroy() ([#345](https://github.com/pkcprotocol/pkc-js/issues/345)) ([77d0e5a](https://github.com/pkcprotocol/pkc-js/commit/77d0e5abe42fb192e721df2f8e9f1b346e7c953b)), closes [#325](https://github.com/pkcprotocol/pkc-js/issues/325)

## [0.0.98](https://github.com/pkcprotocol/pkc-js/compare/v0.0.97...v0.0.98) (2026-09-04)

### Bug Fixes

* **community:** wake the publish loop on votes, comment edits and mod-queue comments ([#333](https://github.com/pkcprotocol/pkc-js/issues/333)) ([7963bfd](https://github.com/pkcprotocol/pkc-js/commit/7963bfd547e795e5e7df44b75177f05be74eb4dd)), closes [#226](https://github.com/pkcprotocol/pkc-js/issues/226) [#334](https://github.com/pkcprotocol/pkc-js/issues/334) [#335](https://github.com/pkcprotocol/pkc-js/issues/335) [#226](https://github.com/pkcprotocol/pkc-js/issues/226)

## [0.0.97](https://github.com/pkcprotocol/pkc-js/compare/v0.0.96...v0.0.97) (2026-09-04)

### Bug Fixes

* **community:** flush the pre-purge update cid even when the purge lands mid-publish-cycle ([#336](https://github.com/pkcprotocol/pkc-js/issues/336)) ([#337](https://github.com/pkcprotocol/pkc-js/issues/337)) ([60963d5](https://github.com/pkcprotocol/pkc-js/commit/60963d502ad5178c9615ba7ac5dbb060d9675713)), closes [#305](https://github.com/pkcprotocol/pkc-js/issues/305)

## [0.0.96](https://github.com/pkcprotocol/pkc-js/compare/v0.0.95...v0.0.96) (2026-09-03)

### Bug Fixes

* **community:** announce key migration to joiners attaching in the recordless window ([#323](https://github.com/pkcprotocol/pkc-js/issues/323) [#332](https://github.com/pkcprotocol/pkc-js/issues/332)) ([#327](https://github.com/pkcprotocol/pkc-js/issues/327)) ([6232a2f](https://github.com/pkcprotocol/pkc-js/commit/6232a2fe7f501c8b60e38b9495deaaf8a1ffca08))

## [0.0.95](https://github.com/pkcprotocol/pkc-js/compare/v0.0.94...v0.0.95) (2026-09-03)

### Performance

* **helia:** serve subscribed IPNS names from cache while the push channel is healthy ([#330](https://github.com/pkcprotocol/pkc-js/issues/330)) ([#331](https://github.com/pkcprotocol/pkc-js/issues/331)) ([0125580](https://github.com/pkcprotocol/pkc-js/commit/012558033e786d2d546ec7f5f5971e0474257a99)), closes [#329](https://github.com/pkcprotocol/pkc-js/issues/329) [#329](https://github.com/pkcprotocol/pkc-js/issues/329) [#329](https://github.com/pkcprotocol/pkc-js/issues/329) [301/#307](https://github.com/301/pkc-js/issues/307) [308/#311](https://github.com/308/pkc-js/issues/311) [#311](https://github.com/pkcprotocol/pkc-js/issues/311)

## [0.0.94](https://github.com/pkcprotocol/pkc-js/compare/v0.0.93...v0.0.94) (2026-09-03)

### Bug Fixes

* **rpc:** make client and server destroy() wait for their websockets to close ([#326](https://github.com/pkcprotocol/pkc-js/issues/326)) ([8af4868](https://github.com/pkcprotocol/pkc-js/commit/8af4868e75ca84627291036dc2007fe9b3b97176)), closes [#325](https://github.com/pkcprotocol/pkc-js/issues/325)

### Performance

* **community:** drive kubo/helia updates from gossip pushes instead of a 1s poll ([#308](https://github.com/pkcprotocol/pkc-js/issues/308) [#307](https://github.com/pkcprotocol/pkc-js/issues/307)) ([#311](https://github.com/pkcprotocol/pkc-js/issues/311)) ([bf7aedb](https://github.com/pkcprotocol/pkc-js/commit/bf7aedbe6e4038d9f937f0ead66b186519551f55)), closes [#312](https://github.com/pkcprotocol/pkc-js/issues/312) [#312](https://github.com/pkcprotocol/pkc-js/issues/312) [#312](https://github.com/pkcprotocol/pkc-js/issues/312) [#312](https://github.com/pkcprotocol/pkc-js/issues/312) [#312](https://github.com/pkcprotocol/pkc-js/issues/312) [#145](https://github.com/pkcprotocol/pkc-js/issues/145) [#138](https://github.com/pkcprotocol/pkc-js/issues/138) [#312](https://github.com/pkcprotocol/pkc-js/issues/312) [#312](https://github.com/pkcprotocol/pkc-js/issues/312)

## [0.0.93](https://github.com/pkcprotocol/pkc-js/compare/v0.0.92...v0.0.93) (2026-09-02)

### Bug Fixes

* **rpc:** deliver subscribe-time errors to late listeners across update, publish, and start ([#299](https://github.com/pkcprotocol/pkc-js/issues/299)) ([#313](https://github.com/pkcprotocol/pkc-js/issues/313)) ([eff51d0](https://github.com/pkcprotocol/pkc-js/commit/eff51d08705d74f45957b007f62b5706d16d5576)), closes [#314](https://github.com/pkcprotocol/pkc-js/issues/314) [#314](https://github.com/pkcprotocol/pkc-js/issues/314) [#314](https://github.com/pkcprotocol/pkc-js/issues/314) [#314](https://github.com/pkcprotocol/pkc-js/issues/314) [#316](https://github.com/pkcprotocol/pkc-js/issues/316) [#315](https://github.com/pkcprotocol/pkc-js/issues/315) [#316](https://github.com/pkcprotocol/pkc-js/issues/316)

## [0.0.92](https://github.com/pkcprotocol/pkc-js/compare/v0.0.91...v0.0.92) (2026-09-01)

### Bug Fixes

* **community:** defer unpinning superseded cids so repo.gc cannot race clients still fetching them ([#306](https://github.com/pkcprotocol/pkc-js/issues/306)) ([871703c](https://github.com/pkcprotocol/pkc-js/commit/871703c2a3294228582b15cf08e3d0fa6c6dc653)), closes [#305](https://github.com/pkcprotocol/pkc-js/issues/305)

## [0.0.91](https://github.com/pkcprotocol/pkc-js/compare/v0.0.90...v0.0.91) (2026-08-31)

### Bug Fixes

* **community:** rm purged post's postUpdates MFS entry when the purge lands mid-sync ([#304](https://github.com/pkcprotocol/pkc-js/issues/304)) ([#303](https://github.com/pkcprotocol/pkc-js/issues/303)) ([5f06b97](https://github.com/pkcprotocol/pkc-js/commit/5f06b971aa3e5f248a42eec5013c16864fb2374a)), closes [#253](https://github.com/pkcprotocol/pkc-js/issues/253) [#142](https://github.com/pkcprotocol/pkc-js/issues/142)

## [0.0.90](https://github.com/pkcprotocol/pkc-js/compare/v0.0.89...v0.0.90) (2026-08-31)

### Performance

* **helia:** serve repeat IPNS resolves from the gossip-fed record cache, not a refetch ([#301](https://github.com/pkcprotocol/pkc-js/issues/301)) ([#302](https://github.com/pkcprotocol/pkc-js/issues/302)) ([18432cd](https://github.com/pkcprotocol/pkc-js/commit/18432cd5c5fe13ae7982a8ad31d7ed08ae06ebfe))

## [0.0.89](https://github.com/pkcprotocol/pkc-js/compare/v0.0.88...v0.0.89) (2026-08-30)

### Bug Fixes

* **deps:** upgrade helia to v7 and bump libp2p/ipfs ecosystem deps ([#293](https://github.com/pkcprotocol/pkc-js/issues/293)) ([e533cf9](https://github.com/pkcprotocol/pkc-js/commit/e533cf9ebd662340e8cd2b882f1b69217168dd42)), closes [#292](https://github.com/pkcprotocol/pkc-js/issues/292)

## [0.0.88](https://github.com/pkcprotocol/pkc-js/compare/v0.0.87...v0.0.88) (2026-08-26)

### Bug Fixes

* **community:** make statsCid optional on CommunityIpfsSchema ([#298](https://github.com/pkcprotocol/pkc-js/issues/298)) ([2aa45bf](https://github.com/pkcprotocol/pkc-js/commit/2aa45bf17d2e10c68ce6d021cd86aed5e10ffe2d)), closes [#297](https://github.com/pkcprotocol/pkc-js/issues/297)

### Build

* **ci:** make the PR title releasable-commit check runnable locally ([#296](https://github.com/pkcprotocol/pkc-js/issues/296)) ([e5c3cef](https://github.com/pkcprotocol/pkc-js/commit/e5c3cef06b27b15568c55d8a45c8e6a06b057191))

## [0.0.87](https://github.com/pkcprotocol/pkc-js/compare/v0.0.86...v0.0.87) (2026-08-26)

### ⚠ BREAKING CHANGES

* **deps:** in gossipsub 17.0.0: maxTopicBytesPerPeer bounds the
memory a single remote peer may occupy in the topics map (default 1 MiB,
roughly 1000 topics per peer); subscriptions past a peer's budget are
ignored. A pkc node subscribes to one IPNS-over-pubsub topic per
community it follows plus its challenge topics, so the default is well
clear of the topologies we run. Tuning the constructor options is
tracked separately.

### chore

* **deps:** upgrade @libp2p/gossipsub to 17.0.0 and dedupe the libp2p tree ([#279](https://github.com/pkcprotocol/pkc-js/issues/279)) ([38d3a1f](https://github.com/pkcprotocol/pkc-js/commit/38d3a1f394cbdcbb009908860f3705cc9750154e))

### Bug Fixes

* **community:** await the source db removal in delete() instead of a fire-and-forget rm ([#291](https://github.com/pkcprotocol/pkc-js/issues/291)) ([812a5fa](https://github.com/pkcprotocol/pkc-js/commit/812a5fa93c53ff78d67ff4eee393598041a0f060))
* **community:** scope the process-wide started-community registry by dataPath ([#280](https://github.com/pkcprotocol/pkc-js/issues/280)) ([43f9b92](https://github.com/pkcprotocol/pkc-js/commit/43f9b9257d8fcc43aa6cbd204048af66e18a4bc7)), closes [#238](https://github.com/pkcprotocol/pkc-js/issues/238)
* **release:** force patch version bumps and ignore the conventional recommended bump ([990a2a0](https://github.com/pkcprotocol/pkc-js/commit/990a2a0ad3359aab6fc0c1b499da65a2bca75058)), closes [#279](https://github.com/pkcprotocol/pkc-js/issues/279)

### Reverts

* Revert "chore(release): 0.1.0 [skip ci]" ([6a8b23b](https://github.com/pkcprotocol/pkc-js/commit/6a8b23b96390ff6239741216911c219fdcc9f6e6))
* Revert "chore(release): 0.2.0 [skip ci]" ([7ab90bc](https://github.com/pkcprotocol/pkc-js/commit/7ab90bcd411c477e9b56c6d77506bce9ef1be729))

## [0.0.86](https://github.com/pkcprotocol/pkc-js/compare/v0.0.85...v0.0.86) (2026-08-22)

### Bug Fixes

* **community:** announce key migration to late joiners and survive update() after a migration ([#289](https://github.com/pkcprotocol/pkc-js/issues/289)) ([af8a7b7](https://github.com/pkcprotocol/pkc-js/commit/af8a7b71ec53e380e18e7da259cf052e03304ee9)), closes [#129](https://github.com/pkcprotocol/pkc-js/issues/129) [#119](https://github.com/pkcprotocol/pkc-js/issues/119) [#197](https://github.com/pkcprotocol/pkc-js/issues/197)

## [0.0.85](https://github.com/pkcprotocol/pkc-js/compare/v0.0.84...v0.0.85) (2026-08-21)

### Features

* **challenges:** add validateChallengeSettings and core optionInputs validation ([#283](https://github.com/pkcprotocol/pkc-js/issues/283)) ([#288](https://github.com/pkcprotocol/pkc-js/issues/288)) ([d902872](https://github.com/pkcprotocol/pkc-js/commit/d9028724e21cc29c98bb4c360ccbd894f3422476))
* **challenges:** publish opt-in public challenge options in the community record ([#282](https://github.com/pkcprotocol/pkc-js/issues/282)) ([#287](https://github.com/pkcprotocol/pkc-js/issues/287)) ([01e1b2f](https://github.com/pkcprotocol/pkc-js/commit/01e1b2fcfae128efa62438e5d3a5370f13d2f6fd))

### Upgrade note

`settings.challenges[]` is now validated against each challenge file's `optionInputs`, on the edit, community-creation and start paths.

**If you own a community whose challenge config was already broken, this release is when you find out.** Two things change:

* An `edit()` carrying an undeclared option key, a missing `required` option, or an undeclared `publicOptions` entry now **throws** instead of saving. Failures are aggregated across every challenge into one `PKCError` with code `ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED_FOR_CHALLENGES`, whose `details.failures` is `{challengeIndex, challengeName, error}[]`.
* A community that already has such config persisted emits one `error` event per invalid challenge **on every start**, carrying `{challengeIndex, challengeName, communityAddress}`. The community still starts: a persisted bad config never takes startup down.

This is intended, but it will look like a new bug to whoever sees it first. Config such as `anwser` instead of `answer` was silently ignored before, which meant every author was rejected with no signal to the owner. Now it is reported.

Challenge package authors: the new optional `validateChallengeSettings` hook is documented in [`docs/protocol/challenge-authoring.md`](protocol/challenge-authoring.md). It is sync and must not make network calls, since it runs on every community start.

## [0.0.84](https://github.com/pkcprotocol/pkc-js/compare/v0.0.83...v0.0.84) (2026-08-20)

### Features

* **pkc:** cancel in-flight community fetches via abortSignal, publication.stop() and destroy() ([#276](https://github.com/pkcprotocol/pkc-js/issues/276)) ([6aa14f3](https://github.com/pkcprotocol/pkc-js/commit/6aa14f31d52ddb89e1b007d2415ed9d5497d409c)), closes [#275](https://github.com/pkcprotocol/pkc-js/issues/275) [#196](https://github.com/pkcprotocol/pkc-js/issues/196) [#277](https://github.com/pkcprotocol/pkc-js/issues/277) [#145](https://github.com/pkcprotocol/pkc-js/issues/145) [#146](https://github.com/pkcprotocol/pkc-js/issues/146) [#278](https://github.com/pkcprotocol/pkc-js/issues/278)

## [0.0.83](https://github.com/pkcprotocol/pkc-js/compare/v0.0.82...v0.0.83) (2026-08-17)

### Bug Fixes

* **community:** load communities whose DB predates the latest schema ([#273](https://github.com/pkcprotocol/pkc-js/issues/273)) ([#274](https://github.com/pkcprotocol/pkc-js/issues/274)) ([7c03d75](https://github.com/pkcprotocol/pkc-js/commit/7c03d7583dc9d3225127cc18d41971088d108c0f))

## [0.0.82](https://github.com/pkcprotocol/pkc-js/compare/v0.0.81...v0.0.82) (2026-08-17)

### Features

* **crosspost:** embed the reposted comment in comment.crosspost ([#32](https://github.com/pkcprotocol/pkc-js/issues/32)) ([#248](https://github.com/pkcprotocol/pkc-js/issues/248)) ([8d7cd4c](https://github.com/pkcprotocol/pkc-js/commit/8d7cd4c9a1fc3fbc29bc374d09113e4631e7580f)), closes [#249](https://github.com/pkcprotocol/pkc-js/issues/249) [#249](https://github.com/pkcprotocol/pkc-js/issues/249) [#251](https://github.com/pkcprotocol/pkc-js/issues/251) [#254](https://github.com/pkcprotocol/pkc-js/issues/254) [#249](https://github.com/pkcprotocol/pkc-js/issues/249) [#249](https://github.com/pkcprotocol/pkc-js/issues/249) [#250](https://github.com/pkcprotocol/pkc-js/issues/250) [#255](https://github.com/pkcprotocol/pkc-js/issues/255) [#249](https://github.com/pkcprotocol/pkc-js/issues/249) [#250](https://github.com/pkcprotocol/pkc-js/issues/250) [#249](https://github.com/pkcprotocol/pkc-js/issues/249) [#251](https://github.com/pkcprotocol/pkc-js/issues/251) [#250](https://github.com/pkcprotocol/pkc-js/issues/250) [#251](https://github.com/pkcprotocol/pkc-js/issues/251) [#251](https://github.com/pkcprotocol/pkc-js/issues/251) [#250](https://github.com/pkcprotocol/pkc-js/issues/250)

### Bug Fixes

* **pkc:** stop in-flight publications in destroy() and drain their background community refresh ([#271](https://github.com/pkcprotocol/pkc-js/issues/271)) ([ddd8bfe](https://github.com/pkcprotocol/pkc-js/commit/ddd8bfedc93d67446b67f665b06dfc9a991861af)), closes [#270](https://github.com/pkcprotocol/pkc-js/issues/270)

## [0.0.81](https://github.com/pkcprotocol/pkc-js/compare/v0.0.80...v0.0.81) (2026-08-13)

### Bug Fixes

* **kubo:** pin the pubsub topic block in the block.put call so a repo gc cannot delete it ([888da96](https://github.com/pkcprotocol/pkc-js/commit/888da9648304ab1f46008dd976a9beac628f4c0a))
* **kubo:** remove the address rewriter proxy that now degrades provider records ([#263](https://github.com/pkcprotocol/pkc-js/issues/263)) ([08ca094](https://github.com/pkcprotocol/pkc-js/commit/08ca094dd7537039c0ac9b043c0539bda27dc7ee)), closes [#262](https://github.com/pkcprotocol/pkc-js/issues/262) [ipfs/kubo#11394](https://github.com/ipfs/kubo/issues/11394) [ipfs/kubo#11369](https://github.com/ipfs/kubo/issues/11369) [kubo#11369](https://github.com/pkcprotocol/kubo/issues/11369)

## [0.0.80](https://github.com/pkcprotocol/pkc-js/compare/v0.0.79...v0.0.80) (2026-08-12)

### Features

* **community:** delegated records advertise their anchor; claim-first nameResolved ([#260](https://github.com/pkcprotocol/pkc-js/issues/260)) ([8ba6cb5](https://github.com/pkcprotocol/pkc-js/commit/8ba6cb5e0e117108884c694c4ff31febad5b9d37)), closes [#257](https://github.com/pkcprotocol/pkc-js/issues/257) [#257](https://github.com/pkcprotocol/pkc-js/issues/257) [#257](https://github.com/pkcprotocol/pkc-js/issues/257) [#257](https://github.com/pkcprotocol/pkc-js/issues/257) [#257](https://github.com/pkcprotocol/pkc-js/issues/257) [#261](https://github.com/pkcprotocol/pkc-js/issues/261) [#261](https://github.com/pkcprotocol/pkc-js/issues/261)

## [0.0.79](https://github.com/pkcprotocol/pkc-js/compare/v0.0.78...v0.0.79) (2026-08-12)

### Bug Fixes

* **helia:** detach peer:update listener when the provider stream throws ([#256](https://github.com/pkcprotocol/pkc-js/issues/256)) ([488c1cb](https://github.com/pkcprotocol/pkc-js/commit/488c1cbad6afb55dfe5bd29addf1e08c06f552c2))
* **kubo:** run repo GC hourly per daemon instead of on a StorageMax watermark ([#259](https://github.com/pkcprotocol/pkc-js/issues/259)) ([7a0c849](https://github.com/pkcprotocol/pkc-js/commit/7a0c849dd2ccf7e980bdd0af22c552a769c70770)), closes [#225](https://github.com/pkcprotocol/pkc-js/issues/225) [#225](https://github.com/pkcprotocol/pkc-js/issues/225) [pkcprotocol/pkc-js#225](https://github.com/pkcprotocol/pkc-js/issues/225) [pkcprotocol/pkc-js#258](https://github.com/pkcprotocol/pkc-js/issues/258) [#225](https://github.com/pkcprotocol/pkc-js/issues/225) [pkcprotocol/pkc-js#258](https://github.com/pkcprotocol/pkc-js/issues/258)

## [0.0.78](https://github.com/pkcprotocol/pkc-js/compare/v0.0.77...v0.0.78) (2026-08-07)

## [0.0.77](https://github.com/pkcprotocol/pkc-js/compare/v0.0.76...v0.0.77) (2026-08-07)

## [0.0.76](https://github.com/pkcprotocol/pkc-js/compare/v0.0.75...v0.0.76) (2026-08-01)

### Features

* **community:** delegated community identity and delegation setup ([#237](https://github.com/pkcprotocol/pkc-js/issues/237)) ([d2fe541](https://github.com/pkcprotocol/pkc-js/commit/d2fe541538afb8ef63c178a37249de6a9fe27ddf)), closes [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#234](https://github.com/pkcprotocol/pkc-js/issues/234) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#234](https://github.com/pkcprotocol/pkc-js/issues/234) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#234](https://github.com/pkcprotocol/pkc-js/issues/234) [#234](https://github.com/pkcprotocol/pkc-js/issues/234) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#234](https://github.com/pkcprotocol/pkc-js/issues/234) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#233](https://github.com/pkcprotocol/pkc-js/issues/233)

## [0.0.75](https://github.com/pkcprotocol/pkc-js/compare/v0.0.74...v0.0.75) (2026-08-01)

### Performance

* **helia:** persist blocks per runtime behind a size-capped LRU blockstore ([#241](https://github.com/pkcprotocol/pkc-js/issues/241)) ([5c12ac8](https://github.com/pkcprotocol/pkc-js/commit/5c12ac80645e6117695a28075b6918ea74cf4fde)), closes [#240](https://github.com/pkcprotocol/pkc-js/issues/240) [#240](https://github.com/pkcprotocol/pkc-js/issues/240)

## [0.0.74](https://github.com/pkcprotocol/pkc-js/compare/v0.0.73...v0.0.74) (2026-07-30)

### Features

* **community:** settings.disablePubsubChallengeExchange, no pubsubTopic fallback ([#236](https://github.com/pkcprotocol/pkc-js/issues/236)) ([ce8dc11](https://github.com/pkcprotocol/pkc-js/commit/ce8dc11f1f1103d54f1a9920bf966f39bf9edf3e)), closes [#229](https://github.com/pkcprotocol/pkc-js/issues/229) [#229](https://github.com/pkcprotocol/pkc-js/issues/229) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#233](https://github.com/pkcprotocol/pkc-js/issues/233) [#229](https://github.com/pkcprotocol/pkc-js/issues/229) [#129](https://github.com/pkcprotocol/pkc-js/issues/129)

## [0.0.73](https://github.com/pkcprotocol/pkc-js/compare/v0.0.72...v0.0.73) (2026-07-27)

### Bug Fixes

* **community:** stop stale_replies from re-flagging parents of its own batch ([#230](https://github.com/pkcprotocol/pkc-js/issues/230)) ([#231](https://github.com/pkcprotocol/pkc-js/issues/231)) ([75417f9](https://github.com/pkcprotocol/pkc-js/commit/75417f9f900a8491ebe2b5d0ef64ec2ca841224e)), closes [209/#211](https://github.com/209/pkc-js/issues/211) [#211](https://github.com/pkcprotocol/pkc-js/issues/211)

## [0.0.72](https://github.com/pkcprotocol/pkc-js/compare/v0.0.71...v0.0.72) (2026-07-19)

### Features

* **helia:** expose a public, semver-covered accessor for the shared Helia node ([#223](https://github.com/pkcprotocol/pkc-js/issues/223)) ([2d56020](https://github.com/pkcprotocol/pkc-js/commit/2d56020f87d48677d2426d258e51ff3fdaabc301)), closes [#221](https://github.com/pkcprotocol/pkc-js/issues/221)

## [0.0.71](https://github.com/pkcprotocol/pkc-js/compare/v0.0.70...v0.0.71) (2026-07-14)

### Performance

* **helia:** parallelize delegated-routing lookups and fail over stalled bitswap session blocks ([#220](https://github.com/pkcprotocol/pkc-js/issues/220)) ([603fe4d](https://github.com/pkcprotocol/pkc-js/commit/603fe4d91ac514286ad348c6db9218fd4d05eccb)), closes [#218](https://github.com/pkcprotocol/pkc-js/issues/218) [#189](https://github.com/pkcprotocol/pkc-js/issues/189) [#218](https://github.com/pkcprotocol/pkc-js/issues/218) [#189](https://github.com/pkcprotocol/pkc-js/issues/189) [#218](https://github.com/pkcprotocol/pkc-js/issues/218)

## [0.0.70](https://github.com/pkcprotocol/pkc-js/compare/v0.0.69...v0.0.70) (2026-07-13)

### Bug Fixes

* **helia:** retry addr-limited provider dials once the provider stream completes ([#214](https://github.com/pkcprotocol/pkc-js/issues/214)) ([68e3e5f](https://github.com/pkcprotocol/pkc-js/commit/68e3e5fcdfd0a720c0a24f743bcf218738847614)), closes [#213](https://github.com/pkcprotocol/pkc-js/issues/213) [#216](https://github.com/pkcprotocol/pkc-js/issues/216) [#215](https://github.com/pkcprotocol/pkc-js/issues/215) [#213](https://github.com/pkcprotocol/pkc-js/issues/213) [#215](https://github.com/pkcprotocol/pkc-js/issues/215)

## [0.0.69](https://github.com/pkcprotocol/pkc-js/compare/v0.0.68...v0.0.69) (2026-07-11)

### Bug Fixes

* **community:** stamp CommentUpdate insertedAt before the batch reads the DB ([#211](https://github.com/pkcprotocol/pkc-js/issues/211)) ([49ddc90](https://github.com/pkcprotocol/pkc-js/commit/49ddc9015cfd0adc7be4649ba343f073118f730d)), closes [#209](https://github.com/pkcprotocol/pkc-js/issues/209) [#209](https://github.com/pkcprotocol/pkc-js/issues/209)
* **helia:** cache direct-fetched IPNS records at the pubsub routing layer ([#212](https://github.com/pkcprotocol/pkc-js/issues/212)) ([4986f35](https://github.com/pkcprotocol/pkc-js/commit/4986f35b8f0db4aa802d59c966cf0518c173cfd0)), closes [#210](https://github.com/pkcprotocol/pkc-js/issues/210) [#210](https://github.com/pkcprotocol/pkc-js/issues/210) [#202](https://github.com/pkcprotocol/pkc-js/issues/202)

## [0.0.68](https://github.com/pkcprotocol/pkc-js/compare/v0.0.67...v0.0.68) (2026-07-10)

### Performance

* **helia:** scope bitswap session seed peers to the community being fetched ([#203](https://github.com/pkcprotocol/pkc-js/issues/203)) ([02e7a25](https://github.com/pkcprotocol/pkc-js/commit/02e7a25782f95bc0b1059ab1e799bd1116f74cf1)), closes [#202](https://github.com/pkcprotocol/pkc-js/issues/202)

## [0.0.67](https://github.com/pkcprotocol/pkc-js/compare/v0.0.66...v0.0.67) (2026-07-10)

### Bug Fixes

* **community:** discard fetch results that land after a key migration ([#206](https://github.com/pkcprotocol/pkc-js/issues/206)) ([892aa55](https://github.com/pkcprotocol/pkc-js/commit/892aa559c64ab09e475737b9bc2f221bac0c6e16)), closes [#205](https://github.com/pkcprotocol/pkc-js/issues/205)

## [0.0.66](https://github.com/pkcprotocol/pkc-js/compare/v0.0.65...v0.0.66) (2026-07-10)

### Bug Fixes

* **helia:** don't count undialable providers toward maxPeers in direct IPNS fetch ([#192](https://github.com/pkcprotocol/pkc-js/issues/192)) ([5cebc93](https://github.com/pkcprotocol/pkc-js/commit/5cebc9388e53adc842d442a192c316cfa4530d75)), closes [#186](https://github.com/pkcprotocol/pkc-js/issues/186) [#188](https://github.com/pkcprotocol/pkc-js/issues/188)
* remove accidentally committed node_modules self-symlink ([9c647d5](https://github.com/pkcprotocol/pkc-js/commit/9c647d59be5f1100dae35d7ad0d2023ed7ebc868)), closes [#177](https://github.com/pkcprotocol/pkc-js/issues/177)
* **rpc:** add per-call timeout to PKCRpcClient so a lost response can't hang callers forever ([#196](https://github.com/pkcprotocol/pkc-js/issues/196)) ([7cdc6a1](https://github.com/pkcprotocol/pkc-js/commit/7cdc6a14ead60465ad5986a8cd33e179d896cac4)), closes [#195](https://github.com/pkcprotocol/pkc-js/issues/195) [method#N](https://github.com/pkcprotocol/method/issues/N)

### Performance

* **helia:** fetch DAGs through bitswap sessions seeded with connected peers ([#191](https://github.com/pkcprotocol/pkc-js/issues/191)) ([209b846](https://github.com/pkcprotocol/pkc-js/commit/209b84691abee6c66928833b3a693c33e7352ddf)), closes [#189](https://github.com/pkcprotocol/pkc-js/issues/189)
* **signatures:** use WebCrypto Ed25519 verify when available ([#190](https://github.com/pkcprotocol/pkc-js/issues/190)) ([ddc8a4a](https://github.com/pkcprotocol/pkc-js/commit/ddc8a4a8b6018f5ef164a65ff741ff8f454b1128)), closes [#187](https://github.com/pkcprotocol/pkc-js/issues/187) [#138](https://github.com/pkcprotocol/pkc-js/issues/138)

## [0.0.65](https://github.com/pkcprotocol/pkc-js/compare/v0.0.64...v0.0.65) (2026-07-08)

### Features

* **helia:** fetch IPNS records directly from providers/subscribers ([#185](https://github.com/pkcprotocol/pkc-js/issues/185)) ([#186](https://github.com/pkcprotocol/pkc-js/issues/186)) ([75f03f9](https://github.com/pkcprotocol/pkc-js/commit/75f03f915a455599359165eb9a184a8f5b68a188))

## [0.0.64](https://github.com/pkcprotocol/pkc-js/compare/v0.0.63...v0.0.64) (2026-07-07)

### Performance

* **import:** tree-shake remeda (v2 + named imports) ([#180](https://github.com/pkcprotocol/pkc-js/issues/180)) ([0707680](https://github.com/pkcprotocol/pkc-js/commit/07076800cdfd7048fb79870e3914f34058cae1ba)), closes [#178](https://github.com/pkcprotocol/pkc-js/issues/178)

## [0.0.63](https://github.com/pkcprotocol/pkc-js/compare/v0.0.62...v0.0.63) (2026-07-06)

### Bug Fixes

* **rpc:** recover community subscription stranded when its shared updating entry stops ([#129](https://github.com/pkcprotocol/pkc-js/issues/129)) ([#182](https://github.com/pkcprotocol/pkc-js/issues/182)) ([b7f22f8](https://github.com/pkcprotocol/pkc-js/commit/b7f22f8ad6b230fa2e9450932b5dcf67d3db2dad)), closes [#181](https://github.com/pkcprotocol/pkc-js/issues/181)

### Performance

* **import:** defer kubo + ipns/blockstore off the eager import path ([#177](https://github.com/pkcprotocol/pkc-js/issues/177)) ([b8bff07](https://github.com/pkcprotocol/pkc-js/commit/b8bff077b918654db23453468e414bb317d4534a)), closes [#120](https://github.com/pkcprotocol/pkc-js/issues/120)

## [0.0.62](https://github.com/pkcprotocol/pkc-js/compare/v0.0.61...v0.0.62) (2026-06-29)

### Bug Fixes

* **helia:** tolerate per-router errors in content-routing findProviders ([#171](https://github.com/pkcprotocol/pkc-js/issues/171)) ([#172](https://github.com/pkcprotocol/pkc-js/issues/172)) ([a1d77c7](https://github.com/pkcprotocol/pkc-js/commit/a1d77c7dc89aabc0b37fbb20c9ed2aa3af30a0b1))

## [0.0.61](https://github.com/pkcprotocol/pkc-js/compare/v0.0.60...v0.0.61) (2026-06-29)

## [0.0.60](https://github.com/pkcprotocol/pkc-js/compare/v0.0.59...v0.0.60) (2026-06-29)

### Bug Fixes

* **destroy:** force-reset libp2p sockets and abort pending re-publish on destroy ([#168](https://github.com/pkcprotocol/pkc-js/issues/168)) ([2aa1d2a](https://github.com/pkcprotocol/pkc-js/commit/2aa1d2a382c2914c5f27dce863bfbecde1ad9257))

## [0.0.59](https://github.com/pkcprotocol/pkc-js/compare/v0.0.58...v0.0.59) (2026-06-28)

### Features

* **helia:** reject WebRTC + WebTransport dials by default ([#167](https://github.com/pkcprotocol/pkc-js/issues/167)) ([8f9f8db](https://github.com/pkcprotocol/pkc-js/commit/8f9f8db866ecf531314682999a760c9788ccc29d)), closes [#166](https://github.com/pkcprotocol/pkc-js/issues/166)

## [0.0.58](https://github.com/pkcprotocol/pkc-js/compare/v0.0.57...v0.0.58) (2026-06-28)

### Features

* **local-community:** allow mods to reply to locked posts ([#165](https://github.com/pkcprotocol/pkc-js/issues/165)) ([b32830e](https://github.com/pkcprotocol/pkc-js/commit/b32830e8adf7e049decbafffe2c86b11ddbde9d3)), closes [#164](https://github.com/pkcprotocol/pkc-js/issues/164)

### Bug Fixes

* **local-community:** clearer error when post is missing required link ([d8dcd57](https://github.com/pkcprotocol/pkc-js/commit/d8dcd57e9e6ca1b61466cb326dfeea5f932e1c18))

## [0.0.57](https://github.com/pkcprotocol/pkc-js/compare/v0.0.56...v0.0.57) (2026-06-26)

### Features

* **local-community:** re-provide connection CIDs when browser-dialable addresses rotate ([#162](https://github.com/pkcprotocol/pkc-js/issues/162)) ([7143ee3](https://github.com/pkcprotocol/pkc-js/commit/7143ee32bcf9156220fb5e80eced4c474299568c)), closes [#161](https://github.com/pkcprotocol/pkc-js/issues/161)

## [0.0.56](https://github.com/pkcprotocol/pkc-js/compare/v0.0.55...v0.0.56) (2026-06-26)

### Bug Fixes

* **rewriter:** only persist request logs once their outcome is known ([#157](https://github.com/pkcprotocol/pkc-js/issues/157)) ([#159](https://github.com/pkcprotocol/pkc-js/issues/159)) ([3330f7f](https://github.com/pkcprotocol/pkc-js/commit/3330f7f5b78fb1fe3026e4fe172fe83669fa003b))
* **rpc:** survive boot-time Kubo restart during auto-start ([#158](https://github.com/pkcprotocol/pkc-js/issues/158)) ([#160](https://github.com/pkcprotocol/pkc-js/issues/160)) ([1113736](https://github.com/pkcprotocol/pkc-js/commit/111373692ce08def45915ead1f1e71dfb950f344)), closes [#157](https://github.com/pkcprotocol/pkc-js/issues/157)

## [0.0.55](https://github.com/pkcprotocol/pkc-js/compare/v0.0.54...v0.0.55) (2026-06-26)

### Bug Fixes

* **kubo:** strip /p2p suffix and dedupe addrs in rewriter proxy ([#156](https://github.com/pkcprotocol/pkc-js/issues/156)) ([0ad83da](https://github.com/pkcprotocol/pkc-js/commit/0ad83dae0dde1017577eeb3f6adb87f8720d7f76))

## [0.0.54](https://github.com/pkcprotocol/pkc-js/compare/v0.0.53...v0.0.54) (2026-06-25)

### Features

* **kubo:** restore address rewriter proxy for provider records ([#155](https://github.com/pkcprotocol/pkc-js/issues/155)) ([5409134](https://github.com/pkcprotocol/pkc-js/commit/5409134b04284ac37580360765a763ff928889d8)), closes [#154](https://github.com/pkcprotocol/pkc-js/issues/154) [ipfs/kubo#11369](https://github.com/ipfs/kubo/issues/11369)

## [0.0.53](https://github.com/pkcprotocol/pkc-js/compare/v0.0.52...v0.0.53) (2026-06-25)

## [0.0.52](https://github.com/pkcprotocol/pkc-js/compare/v0.0.51...v0.0.52) (2026-06-25)

### Features

* **routers:** add routerofbitsocial.xyz and bsotracker.online to default HTTP routers ([f81506d](https://github.com/pkcprotocol/pkc-js/commit/f81506d2104e00945573193861a49247b7635ea4))

## [0.0.51](https://github.com/pkcprotocol/pkc-js/compare/v0.0.50...v0.0.51) (2026-06-25)

### Features

* **kubo:** restore address rewriter proxy for HTTP-router provider records ([#152](https://github.com/pkcprotocol/pkc-js/issues/152)) ([d3a0fa7](https://github.com/pkcprotocol/pkc-js/commit/d3a0fa7f34426ec7edd64825f25d133062a3e5b1)), closes [#128](https://github.com/pkcprotocol/pkc-js/issues/128) [kubo#11369](https://github.com/pkcprotocol/kubo/issues/11369) [#151](https://github.com/pkcprotocol/pkc-js/issues/151)

### Bug Fixes

* **kubo:** flush MFS root before repo.gc (ipfs/kubo[#10842](https://github.com/pkcprotocol/pkc-js/issues/10842) wedge) ([#153](https://github.com/pkcprotocol/pkc-js/issues/153)) ([889532b](https://github.com/pkcprotocol/pkc-js/commit/889532b60dfb14126d4f8397f032329f2b723e4e)), closes [#128](https://github.com/pkcprotocol/pkc-js/issues/128) [kubo#11369](https://github.com/pkcprotocol/kubo/issues/11369) [#151](https://github.com/pkcprotocol/pkc-js/issues/151)

## [0.0.50](https://github.com/pkcprotocol/pkc-js/compare/v0.0.49...v0.0.50) (2026-06-24)

### Features

* **kubo:** force-announce browser-dialable addrs via AppendAnnounce (workaround kubo[#11369](https://github.com/pkcprotocol/pkc-js/issues/11369)) ([#151](https://github.com/pkcprotocol/pkc-js/issues/151)) ([3a5fbfe](https://github.com/pkcprotocol/pkc-js/commit/3a5fbfe9c57780f944204013996d13ac44c8a151)), closes [#150](https://github.com/pkcprotocol/pkc-js/issues/150)

## [0.0.49](https://github.com/pkcprotocol/pkc-js/compare/v0.0.48...v0.0.49) (2026-06-24)

### Bug Fixes

* eliminate abort-listener and pending-map memory leaks ([#144](https://github.com/pkcprotocol/pkc-js/issues/144)–[#148](https://github.com/pkcprotocol/pkc-js/issues/148)) ([#149](https://github.com/pkcprotocol/pkc-js/issues/149)) ([e7b0697](https://github.com/pkcprotocol/pkc-js/commit/e7b0697c663dd595d9e97329dd67fba2cc57e6e9)), closes [#145](https://github.com/pkcprotocol/pkc-js/issues/145) [#145](https://github.com/pkcprotocol/pkc-js/issues/145) [#146](https://github.com/pkcprotocol/pkc-js/issues/146) [#146](https://github.com/pkcprotocol/pkc-js/issues/146) [#147](https://github.com/pkcprotocol/pkc-js/issues/147) [#147](https://github.com/pkcprotocol/pkc-js/issues/147) [#145](https://github.com/pkcprotocol/pkc-js/issues/145) [#146](https://github.com/pkcprotocol/pkc-js/issues/146) [#147](https://github.com/pkcprotocol/pkc-js/issues/147)
* **test:** make rpc comment-update state assertion robust to cache skips ([789b427](https://github.com/pkcprotocol/pkc-js/commit/789b427fbd0ffb436d686ccd41a526cc030e7fe2))

## [0.0.48](https://github.com/pkcprotocol/pkc-js/compare/v0.0.47...v0.0.48) (2026-06-13)

### Bug Fixes

* **community:** skip purged comments in postUpdates MFS sync ([#143](https://github.com/pkcprotocol/pkc-js/issues/143)) ([8b68b7f](https://github.com/pkcprotocol/pkc-js/commit/8b68b7ff4825178c42a47f66a50df9b0842f4a2d)), closes [#142](https://github.com/pkcprotocol/pkc-js/issues/142)

### Build

* **deps:** upgrade helia and libp2p dependencies ([#140](https://github.com/pkcprotocol/pkc-js/issues/140)) ([7f4304e](https://github.com/pkcprotocol/pkc-js/commit/7f4304ece6d25cbb31e50e5d47609a1d60f81bb3)), closes [#139](https://github.com/pkcprotocol/pkc-js/issues/139) [#139](https://github.com/pkcprotocol/pkc-js/issues/139)

## [0.0.47](https://github.com/pkcprotocol/pkc-js/compare/v0.0.46...v0.0.47) (2026-06-12)

## [0.0.46](https://github.com/pkcprotocol/pkc-js/compare/v0.0.45...v0.0.46) (2026-06-11)

### Bug Fixes

* **rpc:** don't let one failing settings-change handler strand other subscriptions ([#129](https://github.com/pkcprotocol/pkc-js/issues/129)) ([#130](https://github.com/pkcprotocol/pkc-js/issues/130)) ([13ca91d](https://github.com/pkcprotocol/pkc-js/commit/13ca91d320f06353ee1b090f3e76ee3135e08e46))

### Performance

* optimize package import/startup time - lazy-load, compile cache, bundled dist ([#120](https://github.com/pkcprotocol/pkc-js/issues/120)) ([#126](https://github.com/pkcprotocol/pkc-js/issues/126)) ([51e3a87](https://github.com/pkcprotocol/pkc-js/commit/51e3a8714617d9ddc9ec8a6ca1c0f2ce35cb8770)), closes [#124](https://github.com/pkcprotocol/pkc-js/issues/124) [#125](https://github.com/pkcprotocol/pkc-js/issues/125) [ipfs/kubo#10842](https://github.com/ipfs/kubo/issues/10842)

## [0.0.45](https://github.com/pkcprotocol/pkc-js/compare/v0.0.44...v0.0.45) (2026-06-09)

### Features

* **community:** add exportCommunityModLogs to expose CommentModerations ([#89](https://github.com/pkcprotocol/pkc-js/issues/89)) ([#123](https://github.com/pkcprotocol/pkc-js/issues/123)) ([7cd8c1f](https://github.com/pkcprotocol/pkc-js/commit/7cd8c1f821d3e57207f97d8fc2747adc5d44466d))

## [0.0.44](https://github.com/pkcprotocol/pkc-js/compare/v0.0.43...v0.0.44) (2026-06-09)

### Bug Fixes

* **community:** retry MFS files.stat on transient Kubo connection errors ([#122](https://github.com/pkcprotocol/pkc-js/issues/122)) ([d909552](https://github.com/pkcprotocol/pkc-js/commit/d90955222ef724ab4511cfb1530b744f2a06b7ea))

## [0.0.43](https://github.com/pkcprotocol/pkc-js/compare/v0.0.42...v0.0.43) (2026-06-09)

## [0.0.42](https://github.com/pkcprotocol/pkc-js/compare/v0.0.41...v0.0.42) (2026-06-09)

### Features

* **community:** load delegated IPNS communities (anchor → minter) ([#117](https://github.com/pkcprotocol/pkc-js/issues/117)) ([c8ef36d](https://github.com/pkcprotocol/pkc-js/commit/c8ef36d6e53cf3672721e8c13141e4cdd2a9b7cf)), closes [#93](https://github.com/pkcprotocol/pkc-js/issues/93) [ipfs/kubo#11351](https://github.com/ipfs/kubo/issues/11351) [#findIpnsRecord](https://github.com/pkcprotocol/pkc-js/issues/findIpnsRecord) [ipfs/helia#1041](https://github.com/ipfs/helia/issues/1041) [#118](https://github.com/pkcprotocol/pkc-js/issues/118) [#119](https://github.com/pkcprotocol/pkc-js/issues/119) [#119](https://github.com/pkcprotocol/pkc-js/issues/119) [#119](https://github.com/pkcprotocol/pkc-js/issues/119) [#119](https://github.com/pkcprotocol/pkc-js/issues/119)

## [0.0.41](https://github.com/pkcprotocol/pkc-js/compare/v0.0.40...v0.0.41) (2026-06-06)

### Features

* **community:** community.export() — embedded ([#79](https://github.com/pkcprotocol/pkc-js/issues/79)) ([#100](https://github.com/pkcprotocol/pkc-js/issues/100)) ([3a3eef1](https://github.com/pkcprotocol/pkc-js/commit/3a3eef1e2d17a8ccca5258048b76160f9c2249c6)), closes [#1](https://github.com/pkcprotocol/pkc-js/issues/1) [#2](https://github.com/pkcprotocol/pkc-js/issues/2) [#2](https://github.com/pkcprotocol/pkc-js/issues/2) [#3](https://github.com/pkcprotocol/pkc-js/issues/3) [#3](https://github.com/pkcprotocol/pkc-js/issues/3) [#3](https://github.com/pkcprotocol/pkc-js/issues/3) [#3](https://github.com/pkcprotocol/pkc-js/issues/3) [#2](https://github.com/pkcprotocol/pkc-js/issues/2)

## [0.0.40](https://github.com/pkcprotocol/pkc-js/compare/v0.0.39...v0.0.40) (2026-06-03)

### Bug Fixes

* **modqueue:** include challenge-supplied commentUpdate.reason in pending-approval page ([#111](https://github.com/pkcprotocol/pkc-js/issues/111)) ([62d4a9a](https://github.com/pkcprotocol/pkc-js/commit/62d4a9aed0e6be057345bd058a6b6a547a830f7c)), closes [#110](https://github.com/pkcprotocol/pkc-js/issues/110) [#110](https://github.com/pkcprotocol/pkc-js/issues/110)

## [0.0.39](https://github.com/pkcprotocol/pkc-js/compare/v0.0.38...v0.0.39) (2026-05-31)

### Features

* **community:** add features.noReplyLinks to block replies with links ([#105](https://github.com/pkcprotocol/pkc-js/issues/105)) ([3cea716](https://github.com/pkcprotocol/pkc-js/commit/3cea71643df479f26a095335641227283ecbc7db))

## [0.0.38](https://github.com/pkcprotocol/pkc-js/compare/v0.0.37...v0.0.38) (2026-05-25)

### Bug Fixes

* **challenges:** persist aggregatedComment extras through DB roundtrip ([#104](https://github.com/pkcprotocol/pkc-js/issues/104)) ([a30a5c3](https://github.com/pkcprotocol/pkc-js/commit/a30a5c39f66179f7fc2df7d0d5461ef3510d3987)), closes [#103](https://github.com/pkcprotocol/pkc-js/issues/103) [#103](https://github.com/pkcprotocol/pkc-js/issues/103)

## [0.0.37](https://github.com/pkcprotocol/pkc-js/compare/v0.0.36...v0.0.37) (2026-05-23)

### Features

* **challenges:** {success, error, reason, comment?, commentUpdate?} result shape ([#88](https://github.com/pkcprotocol/pkc-js/issues/88)) ([#99](https://github.com/pkcprotocol/pkc-js/issues/99)) ([d1032be](https://github.com/pkcprotocol/pkc-js/commit/d1032befdceec8485837560177fc947369a6ad79))

## [0.0.36](https://github.com/pkcprotocol/pkc-js/compare/v0.0.35...v0.0.36) (2026-05-22)

### Features

* **test-runner:** auto-log stdout/stderr/per-test to .tmp/ and print paths on exit ([#98](https://github.com/pkcprotocol/pkc-js/issues/98)) ([2d69125](https://github.com/pkcprotocol/pkc-js/commit/2d6912563e3d14bf483092a1a95c5f412348220d))

## [0.0.35](https://github.com/pkcprotocol/pkc-js/compare/v0.0.34...v0.0.35) (2026-05-20)

### Bug Fixes

* **libp2p:** gate pubsub warmup on local-mesh GRAFT ([#92](https://github.com/pkcprotocol/pkc-js/issues/92)) ([713e657](https://github.com/pkcprotocol/pkc-js/commit/713e6575bf8097880af908f1b93b371c3914e3b5))
* **libp2p:** parallelize warmup dials and run them past subscription-change ([306c87b](https://github.com/pkcprotocol/pkc-js/commit/306c87bdc8c6f09712f929a3c6545ef07f15cb2e))

## [0.0.34](https://github.com/pkcprotocol/pkc-js/compare/v0.0.33...v0.0.34) (2026-05-17)

### Bug Fixes

* **local-community:** auto-nuke MFS subtree when sync hits kubo MFS hang ([8f80c25](https://github.com/pkcprotocol/pkc-js/commit/8f80c25e17bdb443c24da6da2b20c4f5a28eb8bf)), closes [ipfs/kubo#10842](https://github.com/ipfs/kubo/issues/10842)

## [0.0.33](https://github.com/pkcprotocol/pkc-js/compare/v0.0.32...v0.0.33) (2026-05-15)

### Bug Fixes

* **challenges:** skip downstream getChallenge() when prereqs have final-failed ([a50f33c](https://github.com/pkcprotocol/pkc-js/commit/a50f33c8d9d862238c2ec259c09e5d5605bd747d)), closes [#81](https://github.com/pkcprotocol/pkc-js/issues/81)
* **libp2p:** disable connectionMonitor abort-on-ping-failure ([b29532b](https://github.com/pkcprotocol/pkc-js/commit/b29532b9df5f364839b696d8ea21c2f3076db120))

## [0.0.32](https://github.com/pkcprotocol/pkc-js/compare/v0.0.31...v0.0.32) (2026-05-12)

### Bug Fixes

* **libp2p:** drop webTransport from browser transports ([210f4bd](https://github.com/pkcprotocol/pkc-js/commit/210f4bdd367aa02d03fcb617e03919a1a01cd01d))

## [0.0.31](https://github.com/pkcprotocol/pkc-js/compare/v0.0.30...v0.0.31) (2026-05-11)

### Bug Fixes

* **helia:** hardening pass from setup review ([960573f](https://github.com/pkcprotocol/pkc-js/commit/960573ff110a4ba386bade0b09fda20dd8d7a912))
* **test:** deflake key-migration cleared-state assertion under RPC ([d487a54](https://github.com/pkcprotocol/pkc-js/commit/d487a54e94d40ea4441709015048acdbdceeffa7))

## [0.0.30](https://github.com/pkcprotocol/pkc-js/compare/v0.0.29...v0.0.30) (2026-05-07)

### Bug Fixes

* **helia:** wait for gossipsub graft before returning from IPNS warmup ([44a932c](https://github.com/pkcprotocol/pkc-js/commit/44a932cabf89a63c339cfc4a0c0302061a15e4a6))
* **test:** re-dedup adjacent states after stripping fetching-community-ipns ([92620b4](https://github.com/pkcprotocol/pkc-js/commit/92620b4874289824f1b57e3ff1775af627389dd1))
* **test:** tolerate parallel community connect race in reply.updatingstate ([4202ee0](https://github.com/pkcprotocol/pkc-js/commit/4202ee09e277c67bca20e8151ceffc9ba9fc765c))

## [0.0.29](https://github.com/pkcprotocol/pkc-js/compare/v0.0.28...v0.0.29) (2026-05-07)

### Features

* **helia:** add @libp2p/webtransport browser transport ([fa74478](https://github.com/pkcprotocol/pkc-js/commit/fa74478a532ba2204e288a1451c75ca166354326)), closes [#85](https://github.com/pkcprotocol/pkc-js/issues/85)

### Bug Fixes

* **community:** flush each MFS write to avoid Kubo's global noFlushLimit ([fe5dbe2](https://github.com/pkcprotocol/pkc-js/commit/fe5dbe22b1786cc82b140599b90896d9099bc063)), closes [#86](https://github.com/pkcprotocol/pkc-js/issues/86)
* **test:** retry name.publish in publishToIpns to tolerate Kubo ETIMEDOUT ([3ad7bdc](https://github.com/pkcprotocol/pkc-js/commit/3ad7bdc387b45ed8169fc33e4126b219cb3093f0))
* **test:** use execFileSync for Kubo config to fix Windows CI ([62aea9b](https://github.com/pkcprotocol/pkc-js/commit/62aea9bec1c1c3dec494c3a0ebe46f3f4dfb56d5))

## [0.0.28](https://github.com/pkcprotocol/pkc-js/compare/v0.0.27...v0.0.28) (2026-05-07)

### Features

* **challenges:** dependency-ordered lazy getChallenge() evaluation ([6ea5d4f](https://github.com/pkcprotocol/pkc-js/commit/6ea5d4f44c86c419f2244214e37a6ad99bcb008c))

### Bug Fixes

* **community:** use 'name' key for ERR_DOMAIN_TXT_RECORD_NOT_FOUND details ([d1f8e36](https://github.com/pkcprotocol/pkc-js/commit/d1f8e36edab395eb543d5801dd90510a3b30c4af))
* **test:** avoid race in rpc comment update test by waiting on raw fields ([8157294](https://github.com/pkcprotocol/pkc-js/commit/815729436565a15c8d89048a8b4e326b7ecbe587))
* **test:** use fileURLToPath for tracking-challenge path on Windows ([781ca38](https://github.com/pkcprotocol/pkc-js/commit/781ca38beb9c6cdae52c5dc1e292e34f8a82083c))

## [0.0.27](https://github.com/pkcprotocol/pkc-js/compare/v0.0.26...v0.0.27) (2026-05-06)

### Features

* **comment:** connect to community in parallel when loading by CID ([3298f1a](https://github.com/pkcprotocol/pkc-js/commit/3298f1aed2e0e92a150dcd39b2145045b496039a))
* **errors:** enrich libp2p error details with peer dial and connection context ([072fc5c](https://github.com/pkcprotocol/pkc-js/commit/072fc5ca1b5e63afa27237e6ef6b33acae1726f0))

## [0.0.26](https://github.com/pkcprotocol/pkc-js/compare/v0.0.25...v0.0.26) (2026-05-05)

### Features

* **helia.ipns:** enrich ERR_RESOLVED_IPNS_P2P_TO_UNDEFINED details ([6f591d8](https://github.com/pkcprotocol/pkc-js/commit/6f591d8c24729bd6280fdb68fe1b67ee1318e59d))
* **name-resolution:** expose cache.maxAge on pkc.resolveAuthorName ([646e191](https://github.com/pkcprotocol/pkc-js/commit/646e19173543964439346385a7dad0df6b880ac3))

## [0.0.25](https://github.com/pkcprotocol/pkc-js/compare/v0.0.24...v0.0.25) (2026-05-05)

### Features

* **name-resolution:** own caching in pkc-js with per-call freshness control ([8bcec14](https://github.com/pkcprotocol/pkc-js/commit/8bcec140aca6afdd00ab207c1a450d2ff903e57a)), closes [#83](https://github.com/pkcprotocol/pkc-js/issues/83)

### Reverts

* Revert "test(name-resolution): stub LRU storage when stubStorage is set" ([d874123](https://github.com/pkcprotocol/pkc-js/commit/d874123db8fa369c8e65faaea593d2a93e08c0ec))

## [0.0.24](https://github.com/pkcprotocol/pkc-js/compare/v0.0.23...v0.0.24) (2026-05-05)

### Build

* bump @libp2p/gossipsub to 15.0.21 ([3e8e679](https://github.com/pkcprotocol/pkc-js/commit/3e8e679344f872a8e2ccd753cc1a814353687ae6))

## [0.0.23](https://github.com/pkcprotocol/pkc-js/compare/v0.0.22...v0.0.23) (2026-04-29)

### Bug Fixes

* **helia:** await pubsub peer warmup before IPNS resolve ([0f9cc1c](https://github.com/pkcprotocol/pkc-js/commit/0f9cc1ce597f34ddee20b6ad80ad58c0889e6109))

### Build

* bump Node engines to >=22 and upgrade p-retry to 8 ([abe639a](https://github.com/pkcprotocol/pkc-js/commit/abe639a61349fc398b50716909a30db51e8c0b12))
* upgrade helia/libp2p packages and drop custom IPNS fetch router ([a14fd22](https://github.com/pkcprotocol/pkc-js/commit/a14fd225de20176bb080acd9000a315114068d9a))

## [0.0.22](https://github.com/pkcprotocol/pkc-js/compare/v0.0.21...v0.0.22) (2026-04-28)

### Features

* re-export NameResolverInterface and NameResolver from root entry ([a756a47](https://github.com/pkcprotocol/pkc-js/commit/a756a47f0aeaa6e030a0c4bbbffb3e59138faa88))

## [0.0.21](https://github.com/pkcprotocol/pkc-js/compare/v0.0.20...v0.0.21) (2026-04-28)

### Bug Fixes

* retry transient ETIMEDOUT in importSignerIntoKuboNode ([d50132d](https://github.com/pkcprotocol/pkc-js/commit/d50132d0e9c925352bb232b7c00347f06b4f63d2))

## [0.0.20](https://github.com/pkcprotocol/pkc-js/compare/v0.0.19...v0.0.20) (2026-04-24)

### Features

* add CID-ref posts storage format and DB query support ([6f5bc75](https://github.com/pkcprotocol/pkc-js/commit/6f5bc755daa021701c95df1392771aaaff951464))
* reduce commentUpdate DB storage by 100-500x with CID references ([#80](https://github.com/pkcprotocol/pkc-js/issues/80)) ([c1b2280](https://github.com/pkcprotocol/pkc-js/commit/c1b2280a6ffc5d050873a7beb7831af118e3e945))
* support abortSignal in getPage and cancel in-flight fetches on pkc.destroy() ([d341d41](https://github.com/pkcprotocol/pkc-js/commit/d341d417228c84303eb07c9bf1f84550acdf23af))

### Bug Fixes

* handle disablePreload replies in resolveRepliesCidRefsForEntries ([3a1b1b5](https://github.com/pkcprotocol/pkc-js/commit/3a1b1b5fa835fa4c04862bc16af1c58965b7610d))
* include package-lock.json in release-it commit hook ([e6d6b15](https://github.com/pkcprotocol/pkc-js/commit/e6d6b15d5d41e40be497305d128aa843e2ee3f7c))
* preserve commentCids order in attachReplies to fix page signature verification ([9896368](https://github.com/pkcprotocol/pkc-js/commit/9896368080f5a37bc9cf462b113f1c621e1b4e6d))
* preserve preloaded posts pages when sharing community state between instances ([ac99d98](https://github.com/pkcprotocol/pkc-js/commit/ac99d980edae54fd93b465d35fcef45689aa4164))
* properly serialize per-provider errors and strip ciphertext from pubsub error details ([b144bf0](https://github.com/pkcprotocol/pkc-js/commit/b144bf03422ef1b6022c9c6be45b0510f0ccbcb0))
* reconstruct pageCids from allPageCids in queryPageCommentsWithResolvedReplies ([132a29a](https://github.com/pkcprotocol/pkc-js/commit/132a29aa4be54fa8da271c8721c94d47f448331e))
* retry transient P2P fetches to recover from undici socket hiccups ([cdfc9f3](https://github.com/pkcprotocol/pkc-js/commit/cdfc9f3ebadfe1ab3ceb876d71188e2d764b7650)), closes [BaseClientsManager#_retryTransientP2PFetch](https://github.com/pkcprotocol/BaseClientsManager/issues/_retryTransientP2PFetch)
* update tests and add recursive CTE filters after CID-references refactor ([5a5cad0](https://github.com/pkcprotocol/pkc-js/commit/5a5cad08093e8e587f4bf9427916bec28025b837))

### Build

* upgrade kubo from 0.40.1 to 0.41.0 ([7479625](https://github.com/pkcprotocol/pkc-js/commit/74796252641dbeeb9598303e541e9a840d514468))
* upgrade package-lock.json ([b162706](https://github.com/pkcprotocol/pkc-js/commit/b162706a7e97f0c5c3f9cfcbbc40699f24f12d9e))

## [0.0.19](https://github.com/pkcprotocol/pkc-js/compare/v0.0.18...v0.0.19) (2026-04-20)

### Features

* **rpc:** start communities in parallel during auto-start ([8a2812f](https://github.com/pkcprotocol/pkc-js/commit/8a2812f71486651684dad19bc870d704185f5021))

### Bug Fixes

* derive communityPublicKey/communityName in page parser for old-format wire records ([99fbb11](https://github.com/pkcprotocol/pkc-js/commit/99fbb11e35f561d2a5a0a754c34e9319d142949e))

## [0.0.18](https://github.com/pkcprotocol/pkc-js/compare/v0.0.17...v0.0.18) (2026-04-19)

### Bug Fixes

* **test:** use direct vitest imports instead of unreliable globals ([fd82e48](https://github.com/pkcprotocol/pkc-js/commit/fd82e4830e690a02d700605f2fa5e833894f1d3b))

## [0.0.17](https://github.com/pkcprotocol/pkc-js/compare/v0.0.16...v0.0.17) (2026-04-18)

### Bug Fixes

* add timeout to resolveAuthorNameIfNeeded to prevent hanging on unresolvable domains ([15adb88](https://github.com/pkcprotocol/pkc-js/commit/15adb8813b05b03feec93ef5f0def474c37bee7f))
* break circular dependency in schema imports ([717fe1a](https://github.com/pkcprotocol/pkc-js/commit/717fe1a91e3d2ef665dafe4234fa7ff8462f4e80))
* bypass Vite 8 JSON recursion limit on large test fixtures ([fef14c0](https://github.com/pkcprotocol/pkc-js/commit/fef14c0473e429d8b9e0a54de81559464bea1c52))
* don't throw retriable errors immediately in getCommunity ([944b7ad](https://github.com/pkcprotocol/pkc-js/commit/944b7adb8a142ab015d0e536f9f66652f0568d72))
* downgrade release-it to 19.2.4 to resolve peer dependency conflict ([f5f6a73](https://github.com/pkcprotocol/pkc-js/commit/f5f6a73f98129588ebe14d4837f1eedfa5362bf7))
* downgrade Vite 8 to 7.3.2 to fix JSON recursion limit on test fixtures ([f80d04b](https://github.com/pkcprotocol/pkc-js/commit/f80d04b312a234e87eff3571e11fc062a2b163ef))
* reduce npm audit vulnerabilities from 16 to 11 ([de9fdfd](https://github.com/pkcprotocol/pkc-js/commit/de9fdfd60d97e6df7d00aa09a6fc1095f24f0ac3)), closes [cz-cli#1011](https://github.com/pkcprotocol/cz-cli/issues/1011) [#1007](https://github.com/pkcprotocol/pkc-js/issues/1007) [#963](https://github.com/pkcprotocol/pkc-js/issues/963)
* resolve author names through community's client manager and update RPC test params ([aca0e21](https://github.com/pkcprotocol/pkc-js/commit/aca0e217b17669a1efcf69b973fc364e10c263c5))
* resolve RPC test failures from shared RPC types refactoring ([f1241eb](https://github.com/pkcprotocol/pkc-js/commit/f1241eb2988563f41b668dfa8033acb888524b34))
* resolve TypeScript errors in test files for tempy imports and NetworkError type ([3752139](https://github.com/pkcprotocol/pkc-js/commit/3752139813305f9f89391c88cee9ebe67c6b7eb9))
* route browser debug output through per-test stderr logs ([f5783fd](https://github.com/pkcprotocol/pkc-js/commit/f5783fd09a8cd8fbdb7ae390a7abdd70e8d7d085))
* skip ignoreChallenge tests until feature is implemented ([ac0a1c0](https://github.com/pkcprotocol/pkc-js/commit/ac0a1c07065e9c80d8a396afdb7217ab9a79eefe))
* **test:** stabilize flaky browser gateway tests ([bc317a3](https://github.com/pkcprotocol/pkc-js/commit/bc317a303990329098acc2080ccc9916ad934139))
* untrack updating community before async stop to prevent race condition ([5699f5c](https://github.com/pkcprotocol/pkc-js/commit/5699f5cfb68074fe95e64e95e449367cdea77d22))

## [0.0.16](https://github.com/pkcprotocol/pkc-js/compare/v0.0.15...v0.0.16) (2026-04-16)

### Features

* **ci:** enable per-test logs and upload all logs as artifacts on failure ([c7a23a1](https://github.com/pkcprotocol/pkc-js/commit/c7a23a1354f170d0199dfdcdb199ca2f05109891))
* **test:** add --per-test-logs flag for per-file stdout/stderr capture ([47a65d5](https://github.com/pkcprotocol/pkc-js/commit/47a65d596b7dd07204af628179f93e79b6cd5ae8))

### Bug Fixes

* add missing ERR_ROLE_ADDRESS_NAME_COULD_NOT_BE_RESOLVED error code to fix build ([9ce78eb](https://github.com/pkcprotocol/pkc-js/commit/9ce78ebafa58f43195d084d3cb2132a593045983))
* **ci:** cap vitest forks to 3 on Windows to prevent Kubo overload ([b581c2f](https://github.com/pkcprotocol/pkc-js/commit/b581c2f53e7089db6463c5f1791b7f86f592ed64))
* **ci:** use GitHub App token for release push to bypass branch protection ([3c8e068](https://github.com/pkcprotocol/pkc-js/commit/3c8e068c1c95712ffe933afb43f738091089beb3))
* **ci:** use os.tmpdir() for test server log path to fix Windows CI ([142e26f](https://github.com/pkcprotocol/pkc-js/commit/142e26f5f1a66cbad9b0038f2db29224744a55f2))
* **ci:** use runner.temp for per-test-logs path to fix Windows artifact upload ([3f53a58](https://github.com/pkcprotocol/pkc-js/commit/3f53a58f26b6152cbd2d545aea43df160b03166f))
* **comment:** search all tracked communities when comment identity is unknown ([477e9c2](https://github.com/pkcprotocol/pkc-js/commit/477e9c2d284dfe18d817bb4675c991e7b492959a))
* **community:** handle error fired synchronously during community.update() ([9777abf](https://github.com/pkcprotocol/pkc-js/commit/9777abf22bc8b899ec41311514f93f3af1eafd6d))
* **community:** make ERR_COMMUNITY_SIGNATURE_IS_INVALID retriable for gateways ([d33f112](https://github.com/pkcprotocol/pkc-js/commit/d33f112cc58cb4efb5711d01bbfa59c46a7e7e88))
* **community:** prevent author name resolution from setting updatingState to resolving-name ([6e804b8](https://github.com/pkcprotocol/pkc-js/commit/6e804b88d6433a395256a2fbb953a01a89f7a2ed))
* **community:** set publicKey in setAddress() for non-domain addresses ([8b38f8c](https://github.com/pkcprotocol/pkc-js/commit/8b38f8c1c41145900e8889ee6beacf7fa95dc461))
* pass resolved community signature to usePageCidsOfParentToFetchCommentUpdateForReply ([b311da1](https://github.com/pkcprotocol/pkc-js/commit/b311da172e85307d50f04911726d269c17ad93f7))
* **pkc:** be stricter about no public key or name ([dd1805e](https://github.com/pkcprotocol/pkc-js/commit/dd1805e2b882c507f6f4b82ad4f28485e6e081a9))
* **rpc:** preserve plain Error messages in RPC server→client serialization ([8120f57](https://github.com/pkcprotocol/pkc-js/commit/8120f579567bb21c57a511ff1fedf2f41b628109))
* **rpc:** prevent circular error reference from crashing RPC server ([f4d880b](https://github.com/pkcprotocol/pkc-js/commit/f4d880b916dd112efa425a8910b21a8aa7b330ab))
* **rpc:** send communityPublicKey/communityName instead of communityAddress in page RPC params ([780214f](https://github.com/pkcprotocol/pkc-js/commit/780214f6eb2ff939ef3f88b2f858f45f809f3801))
* **schema:** preserve class-based name resolver instances through Zod parsing ([63ebcc0](https://github.com/pkcprotocol/pkc-js/commit/63ebcc08fece9d0bf448b97a74a348cab75986bc))
* **test:** add missing publicKey to delete() mock in garbage collection test ([2d037d3](https://github.com/pkcprotocol/pkc-js/commit/2d037d31d0bca25f03b3bb19406c6ec728e6635a))
* **test:** attach event listeners before update() to prevent RPC race condition ([7a25545](https://github.com/pkcprotocol/pkc-js/commit/7a25545bf58b3a5f2f345fbca4c3b67e1d37a77f))
* **test:** avoid concurrent test contention in updatingstate regression test ([337bc68](https://github.com/pkcprotocol/pkc-js/commit/337bc6806ea122e08d840fe05635798a313e2090))
* **test:** check RPC server is running before executing RPC tests ([6bff826](https://github.com/pkcprotocol/pkc-js/commit/6bff82666aac9b96affc203880855caf69f4e59b))
* **test:** log test server output to /tmp/test-server-{config}-{date}.log ([5c94dc2](https://github.com/pkcprotocol/pkc-js/commit/5c94dc2764cd912f0a04732ebc16d2f31ceade07))
* **test:** make tests using real Kubo port 15005 sequential ([7da2636](https://github.com/pkcprotocol/pkc-js/commit/7da26366161c229fd042b1febb9c2463cb284908))
* **test:** make vitest JSON report path unique per config and environment ([c0df47d](https://github.com/pkcprotocol/pkc-js/commit/c0df47d40fa2f437b85b47205d1c9e0e0549d2c2))
* **test:** retry IPNS name.resolve in publishToIpns to avoid transient CI failures ([2b95fa7](https://github.com/pkcprotocol/pkc-js/commit/2b95fa7d70ab8e9ef3197d2f515d5e5436adeb07))
* **test:** update tests for silent gateway signature error retry ([a02db14](https://github.com/pkcprotocol/pkc-js/commit/a02db14c793c60c50517256bcf1889787bce1e20))
* **verify:** restore community-belongs-to check and fix replies._community timing ([ac3fb67](https://github.com/pkcprotocol/pkc-js/commit/ac3fb677ea2185f3a6d19fa9c49dac5ff88dc617))

## [0.0.15](https://github.com/pkcprotocol/pkc-js/compare/v0.0.14...v0.0.15) (2026-04-12)

### Features

* **schema:** make communityAddress optional in publication creation ([2ad308c](https://github.com/pkcprotocol/pkc-js/commit/2ad308c1ecd843dd05c4b0fb75b83147f745b111))

### Bug Fixes

* **purge:** prevent comment edits from being purged during pre-rebranding DB migration ([f339690](https://github.com/pkcprotocol/pkc-js/commit/f339690e6cdf367f1c1ed635e80711f934f67e1b))
* **rpc:** send communityName/communityPublicKey instead of communityAddress ([8d03773](https://github.com/pkcprotocol/pkc-js/commit/8d03773fd6e7916b03c638c043f3173335698e34))

## [0.0.14](https://github.com/pkcprotocol/pkc-js/compare/v0.0.13...v0.0.14) (2026-04-11)

### Features

* **challenges:** generate unique random default challenge answer per community ([f352de3](https://github.com/pkcprotocol/pkc-js/commit/f352de329643b699cc8b84baa2e99bc1adb4b842))

### Bug Fixes

* **challenges:** preserve default challenge upgrade path when default structure changes ([e0b4f42](https://github.com/pkcprotocol/pkc-js/commit/e0b4f423ab6a2ac656dffe70c1e87f1d8226411d))
* prevent _purgeCommentsWithInvalidSchemaOrSignature from purging all comments ([3984f9f](https://github.com/pkcprotocol/pkc-js/commit/3984f9f2bec365df3e8d168db1837346a299682c))

## [0.0.13](https://github.com/pkcprotocol/pkc-js/compare/v0.0.12...v0.0.13) (2026-04-10)

### Bug Fixes

* rename INTERNAL_SUBPLEBBIT keyv key for pre-rebranding community DBs ([5ee9d35](https://github.com/pkcprotocol/pkc-js/commit/5ee9d35553e974c0070e0eb8d0445c28d61c2ab0))
* skip write operations when opening db in readonly mode ([62b403f](https://github.com/pkcprotocol/pkc-js/commit/62b403f88c00df5b311342303bd6a7b2b8021488))

## [0.0.12](https://github.com/pkcprotocol/pkc-js/compare/v0.0.11...v0.0.12) (2026-04-10)

### Features

* add challenges export subpath ([923171b](https://github.com/pkcprotocol/pkc-js/commit/923171b374ab541bbfe116a3a186c0d9c48564ac))
* add nameResolved to AuthorReservedFields and test subplebbit nameResolved rejection ([f331d33](https://github.com/pkcprotocol/pkc-js/commit/f331d330ded72fa511bfbb5f8464d3736bfe05cd))
* db migration v36→v37 + fix test typing for Phase 1B Step 2 (Phase 1B Step 3) ([4d01aec](https://github.com/pkcprotocol/pkc-js/commit/4d01aecd4ad97974c965666a36ac6f17ce074b79))
* make duplicate publication handling idempotent (up to 3 retries) ([8b5dd67](https://github.com/pkcprotocol/pkc-js/commit/8b5dd6790ee061f78321b5b47bd6a5428a2fa1de))
* make nameResolved a reserved field across all publication types and IPFS records ([1fdbe67](https://github.com/pkcprotocol/pkc-js/commit/1fdbe67eab6edde618ad39d96508b0d864c230a8))
* publication wire format — communityPublicKey/communityName, defer signing (Phase 1B Step 2) ([779b4da](https://github.com/pkcprotocol/pkc-js/commit/779b4da6e7d4854865fa85b82283d606f350e7a8))
* publicKey fallback when community name resolution fails ([e304285](https://github.com/pkcprotocol/pkc-js/commit/e304285d7f41c32139b056b6b7159e007f25350b))
* replace chainProviders-based name resolution with nameResolvers plugin system ([2385cd5](https://github.com/pkcprotocol/pkc-js/commit/2385cd56082dba1e2ac59c347bbfa68b8a601634))
* restructure RPC wire format for local subs and expose raw.localSubplebbit ([086678b](https://github.com/pkcprotocol/pkc-js/commit/086678bd3d66628aa3668fae695f8d940fb219b5))
* **stats:** canonicalize active-user counts across pseudonymity aliases ([e07ee58](https://github.com/pkcprotocol/pkc-js/commit/e07ee58eda262fbae1c1625848ea46ac5ed7f405))
* subplebbit wire format — add `name`, make `address` instance-only (Phase 1B Step 1) ([3c3fac7](https://github.com/pkcprotocol/pkc-js/commit/3c3fac733414d28d1ea94d3ed7bc2bbbb8dae867))
* support key migration over RPC and remove unnecessary itSkipIfRpc ([234c9be](https://github.com/pkcprotocol/pkc-js/commit/234c9beb87a28c945e3e445932e122e512e15703))
* thread stop abort signals into fetch/load operations ([727744b](https://github.com/pkcprotocol/pkc-js/commit/727744b48a55e941233c6e60f04d16b36cda7637))
* update nameResolver resolve to return { publicKey } object and accept abortSignal ([366f5de](https://github.com/pkcprotocol/pkc-js/commit/366f5dedd5136468aa67bb3e6329c3e3ede53701))
* validate subplebbit loading with address/name/publicKey combinations ([4c31894](https://github.com/pkcprotocol/pkc-js/commit/4c3189460da4e65d6a5daf9208a8f3c1adc2124a))

### Bug Fixes

* abort comment and sub verification on stop ([437913e](https://github.com/pkcprotocol/pkc-js/commit/437913e056941188a377b7749bf6142c68a4e46b))
* add "runtimeupdate" RPC event for nameResolved changes without commentUpdate ([02f8a98](https://github.com/pkcprotocol/pkc-js/commit/02f8a98bd3bdcff26462c83fe883e09d485659d5))
* add null guard for raw.subplebbitIpfs in toJSONRpcRemote ([5ea6908](https://github.com/pkcprotocol/pkc-js/commit/5ea69089cce76a1b97aea2af3dd39712d63cdb13))
* align nameResolvers clients test with new nameResolvers system ([2d96ec3](https://github.com/pkcprotocol/pkc-js/commit/2d96ec3af24f407b74c209986d6e6c9b45de5ee4))
* align page signature test with runtime-only author.address ([02ef281](https://github.com/pkcprotocol/pkc-js/commit/02ef2813c785e62ac6df3041067aaec3323bf402))
* align resolver tests with server-side author domain validation ([4e2f635](https://github.com/pkcprotocol/pkc-js/commit/4e2f6359d72e86a2176202cecfec74db3ac10ba8))
* align subplebbit signature test with immutable author.address ([757e750](https://github.com/pkcprotocol/pkc-js/commit/757e750f97ac45a9b9c1e76d9f5ae714e317b5a4))
* align tests and migration with author.address wire format refactor ([d8ec089](https://github.com/pkcprotocol/pkc-js/commit/d8ec0892ccfea57f317e3536ae7a7ffaf5c14889))
* allow author.address in old CommentIpfs records during verification ([55c1363](https://github.com/pkcprotocol/pkc-js/commit/55c13634570a85ee1f5a72f7dda09fe549d24c8a))
* allow authors to delete their own pending/disapproved comments ([45c59cc](https://github.com/pkcprotocol/pkc-js/commit/45c59cc633445eb423f478aea2fec89c87db43b0))
* allow nullable author column in DB tables for empty wire authors ([96172a0](https://github.com/pkcprotocol/pkc-js/commit/96172a0f38e6132fbf95645a8008dab7a7cf3b9e))
* **ci:** allow release-it to run with dirty working dir from build output ([676822a](https://github.com/pkcprotocol/pkc-js/commit/676822a0b9a8245aae65c0f131c9deb9ac6fc40c))
* **ci:** include dist in release-it commit to fix empty changelogs ([8f4ecaa](https://github.com/pkcprotocol/pkc-js/commit/8f4ecaaed4d7d92d1fdf9a25494238f25d565368))
* **ci:** move key-migration test to node-only directory ([7932a96](https://github.com/pkcprotocol/pkc-js/commit/7932a96bf392cbb36ec2031e5f243d02632ad37f))
* **ci:** update benchmarks deploy key secret name to PKC_JS_BENCHMARKS_DEPLOY_KEY ([9c58340](https://github.com/pkcprotocol/pkc-js/commit/9c58340015f1b8b3dd9005f436e1e634de537574))
* correct v36 test schemas to use subplebbitAddress and update stale mock name ([21fc2c2](https://github.com/pkcprotocol/pkc-js/commit/21fc2c26327b5e9255de6c821a9bc7233f431af2))
* deferred signing in test utils + _spreadExtraProps CID mismatch for migrated rows ([21d9b4d](https://github.com/pkcprotocol/pkc-js/commit/21d9b4d2eb04c85fef1d939b4359f365a31adb65))
* deferred signing sets subtype props + robust community address DB queries ([ee716e5](https://github.com/pkcprotocol/pkc-js/commit/ee716e51d60f3d7933e775e52e90a95491cb9c86))
* derive communityName/communityPublicKey from communityAddress ([05b2434](https://github.com/pkcprotocol/pkc-js/commit/05b24342795b25d3902f187d5c52a11296dbcb9d))
* destroy name resolvers when pkc.destroy() is called ([10eca9a](https://github.com/pkcprotocol/pkc-js/commit/10eca9a92f8a44859f9b5f4c459440cb9dfaf087))
* edit({ address: domain }) now sets name for correct address derivation ([d33f4ed](https://github.com/pkcprotocol/pkc-js/commit/d33f4ed004c8417a6759783c8137a13015c00d98))
* fail fast in run-test-config if test server is offline ([6de9c58](https://github.com/pkcprotocol/pkc-js/commit/6de9c58734ba50a942ee534815b05b4c1e3fab86))
* fix multiple RPC test failures ([ad05010](https://github.com/pkcprotocol/pkc-js/commit/ad05010a438f4d86e726622d58cceff4aca5cf43))
* fix RPC test failures for address edit, nameResolved propagation, and spurious updates ([d60e253](https://github.com/pkcprotocol/pkc-js/commit/d60e2532caea63ed15e40692293aa40566a1cc0a))
* fix RPC test failures for nameResolved propagation, internal format key, and test utility ([bb5afca](https://github.com/pkcprotocol/pkc-js/commit/bb5afca307744da1678f34fecebee5c222df5b44))
* fix RPC test failures for subplebbitIpfs, author resolution, nameResolvers ([7f5ae07](https://github.com/pkcprotocol/pkc-js/commit/7f5ae0776e8eff4a1110e589b2f0e9cd8aa41634))
* fix RPC test failures in ownKeys, createSubplebbit, and clone rehydration ([6cf013a](https://github.com/pkcprotocol/pkc-js/commit/6cf013a92cd89893380752194e0d9e8d6b569049))
* gracefully handle invalid subplebbitIpfs schema from old DBs before migration ([f6b0327](https://github.com/pkcprotocol/pkc-js/commit/f6b032700c24eb4275dbec2e7759c989cfe5dbce))
* handle community key migration in comment update handler ([e7b900b](https://github.com/pkcprotocol/pkc-js/commit/e7b900ba012a6641d6200a4098aad79d9c33fe1c))
* handle communityAddress in getCommunityAddressFromRecord and raw.subplebbitIpfs compat ([d6abb44](https://github.com/pkcprotocol/pkc-js/commit/d6abb4417aa62666aa9109a1bde4e0d81ce1c6d4))
* handle getter-only properties in deepMergeRuntimeFields ([c836d8c](https://github.com/pkcprotocol/pkc-js/commit/c836d8c75bf7fbf8334af639ee52b5fa6dbed8b2))
* handle subplebbit name resolution migration ([66c4e79](https://github.com/pkcprotocol/pkc-js/commit/66c4e795bf927d05c27675f9fe9b2714f55d8b07))
* include signature in verifyCommentIpfs cache key to detect tampered signatures ([65eec27](https://github.com/pkcprotocol/pkc-js/commit/65eec27a31dfd9cf1c170f1e6ff89f2a138a2a86))
* insert comment moderation into DB before setting publish trigger ([57be7f6](https://github.com/pkcprotocol/pkc-js/commit/57be7f6d46e018988eb2a316b8c214f5f9853ea1))
* log signatureValidity.reason in community gateway error for better diagnostics ([32fff36](https://github.com/pkcprotocol/pkc-js/commit/32fff36c1b9c6c0b775b5e7a193c528e51ef9c7b))
* **logging:** add error logging before throwing P2P fetch/resolve errors ([76afbdc](https://github.com/pkcprotocol/pkc-js/commit/76afbdc50334aa93459e1f8aaf319cab1293e673))
* make author-name-resolved page tests robust and deterministic ([1415558](https://github.com/pkcprotocol/pkc-js/commit/14155585fc8f00b80cd826a0479e03395083530a))
* make comment author.nameResolved strictly runtime — never copied via spread/stringify ([6914814](https://github.com/pkcprotocol/pkc-js/commit/691481466f53c3fa332f8ccc0373f5bf658b8ca5))
* make modQueue.pages default to {} like posts.pages ([1837289](https://github.com/pkcprotocol/pkc-js/commit/1837289a15c9aa62b3e97e5d616e98c7404b9b58))
* **merge:** fix merge algo and add a regression for it ([c46c35c](https://github.com/pkcprotocol/pkc-js/commit/c46c35cea047431c1f3104954a9481174ef8750f))
* normalize domain author input ([98e1879](https://github.com/pkcprotocol/pkc-js/commit/98e1879185866c207520b42bab644fe4b6e01367))
* pass object param to unsubscribe in PlebbitWsServer.destroy() ([77d15d8](https://github.com/pkcprotocol/pkc-js/commit/77d15d87d9e5d8775483cc02126c2240fc52d08d))
* preserve author.nameResolved through createComment ([468da8b](https://github.com/pkcprotocol/pkc-js/commit/468da8b855f756bc29211deadeeee758c034d3a3))
* preserve commentUpdate.author fields (subplebbit, etc.) in page mapping ([ab1c4fb](https://github.com/pkcprotocol/pkc-js/commit/ab1c4fb12868e9e08816d4e56c68f4b499754130))
* preserve original key order in RPC comment parsers to fix CID mismatch ([9e3c0d9](https://github.com/pkcprotocol/pkc-js/commit/9e3c0d9310feb3ffbf0897a0d57c451bca607a50))
* preserve subplebbit page runtime fields on rehydrate ([c6687a3](https://github.com/pkcprotocol/pkc-js/commit/c6687a320891dc1809e28989cac36b10df05e121))
* prevent 60s hang in LocalSubplebbit.stop() when stopping update loop ([e23e9d0](https://github.com/pkcprotocol/pkc-js/commit/e23e9d06fa1aee4a35950f837251ec187fd44395))
* prevent nameResolver state pollution from reply/page author resolution ([2e73564](https://github.com/pkcprotocol/pkc-js/commit/2e735641534604a2b254956009455bd901e15472))
* prevent redundant IPNS resolution in subplebbit update loop ([3974e4b](https://github.com/pkcprotocol/pkc-js/commit/3974e4be2ff68331bab7a3f071d032d8b2c209f5))
* prevent subplebbit state changes from polluting comment updatingState during update fetch ([6ae996e](https://github.com/pkcprotocol/pkc-js/commit/6ae996ef4952669f122d6ca2bbf00ee13e4dd9f6))
* propagate nameResolved from updating instance to mirroring comment ([4600552](https://github.com/pkcprotocol/pkc-js/commit/4600552a93389160d56a62b00a453384ea49effd))
* propagate RPC runtimeFields through mirroring for page-level nameResolved ([d2a8853](https://github.com/pkcprotocol/pkc-js/commit/d2a885319c9ef48c629c722cdc1c61f7abd03d7e))
* rebuild runtime author in setExtraPropOnCommentModerationAndSign ([3bf00d5](https://github.com/pkcprotocol/pkc-js/commit/3bf00d522aaf7f1efa41f43166d0ede138944530))
* rebuild runtime author in setExtraPropOnVoteAndSign and setExtraPropOnCommentEditAndSign ([0def082](https://github.com/pkcprotocol/pkc-js/commit/0def0828fca150fe759f77bb396c350f2f106afb))
* reduce idempotent duplicate publishing from 3 retries to 1 ([daf3367](https://github.com/pkcprotocol/pkc-js/commit/daf3367028020fb3159148359d2491c7c66e4b4f))
* reject deprecated subplebbitAddress and communityAddress with distinct errors ([421efd7](https://github.com/pkcprotocol/pkc-js/commit/421efd7969ca26f751583d825b036accd644c527))
* remove author.address from pre-signed comment test to match wire format refactor ([614a70e](https://github.com/pkcprotocol/pkc-js/commit/614a70e29599021d8c6da852317f685992658fc6))
* remove duplicate error emission in postResolveNameResolverSuccess to fix test timeout ([4373cd4](https://github.com/pkcprotocol/pkc-js/commit/4373cd48cf84f81b2836208d0e9aaa8dfef02905))
* repair 8 test regressions from wire format rename and duplicate retry reduction ([ed73574](https://github.com/pkcprotocol/pkc-js/commit/ed7357446ccace55ce73d64eeca4a33bae2d5982))
* repair test regressions from wire format rename and deferred signing ([5dc9f70](https://github.com/pkcprotocol/pkc-js/commit/5dc9f70756239d91d435075ef0ca41d47929140a))
* resolve 12 test regressions from registry refactor and deferred signing ([391d151](https://github.com/pkcprotocol/pkc-js/commit/391d15123a4ef1df7520f5e336f9f326d58cfe65))
* resolve npm audit vulnerabilities (28 → 5) ([2babb6d](https://github.com/pkcprotocol/pkc-js/commit/2babb6dd844b02cb1c8a7ddfb806d35d9f97c2c8))
* resolve remaining test regressions from wire format rename and deferred signing ([491c9f2](https://github.com/pkcprotocol/pkc-js/commit/491c9f2c2552667630e734081577cb2673353d5b))
* resolve tsc errors after package upgrades ([9fc053c](https://github.com/pkcprotocol/pkc-js/commit/9fc053ccfa8ed6a7f640024a6af058def3e6be74))
* run _validateSignature after deferred signing in publish() ([ed29425](https://github.com/pkcprotocol/pkc-js/commit/ed2942517e15c17b41c25e058f4e518fb96ee97b))
* set nameResolved to false when no resolver exists for the author's TLD ([cd41cda](https://github.com/pkcprotocol/pkc-js/commit/cd41cdab3c0f2de33ac9248cf4165ab4501503f6))
* skip already-purged CIDs during migration, fix invalid ENS author test ([b364004](https://github.com/pkcprotocol/pkc-js/commit/b364004759045b3add941510ba83b34b80a53be9))
* strip runtime author fields from CommentIpfs before IPFS storage ([d1baa0a](https://github.com/pkcprotocol/pkc-js/commit/d1baa0a9a769e901edc673e387f1fca9ba9dc165))
* strip runtime-only author fields before DB insertion ([a2914a8](https://github.com/pkcprotocol/pkc-js/commit/a2914a8f1fb4b126d7dec31eb3b6b15b42d4a88b))
* strip runtimeFieldsFromRpc in test util to fix RPC subplebbit comparison ([cda1bb2](https://github.com/pkcprotocol/pkc-js/commit/cda1bb20617b0924346b86bba84dc6e3a22888c2))
* subplebbit rejects publications with unsupported author TLDs ([7515a7f](https://github.com/pkcprotocol/pkc-js/commit/7515a7f2d39919a815f0cc70191fd5ee9453b9fa))
* **subplebbit:** dedupe anonymized comments by original signature ([5826bf9](https://github.com/pkcprotocol/pkc-js/commit/5826bf938ab2302e289cd2ff6644cdf6a71e711b))
* **subplebbit:** guard against undefined settings in _purgeDisapprovedCommentsOlderThan ([3a2a1f0](https://github.com/pkcprotocol/pkc-js/commit/3a2a1f09775c68d7de3fa7472fb47f2589353314))
* support getSubplebbit public key fallback ([c0610f1](https://github.com/pkcprotocol/pkc-js/commit/c0610f15fda06fc67dac934e23280cddc7846ef7))
* sync background subplebbit name resolver state ([99b2f07](https://github.com/pkcprotocol/pkc-js/commit/99b2f07c8758b31d7348930768e87f841cd4254d))
* sync name in setAddress, revert field stripping in createComment, fix test fallback ([67ee099](https://github.com/pkcprotocol/pkc-js/commit/67ee09941a905912ec4662ed3c66224cf6eefc21))
* **test:** poll for MFS cleanup in purged postUpdates test to avoid race condition ([fd79e79](https://github.com/pkcprotocol/pkc-js/commit/fd79e7976b5a9ad729a928586809b1d4211ca87d))
* **test:** reduce parallel publish stress count for browser to prevent Firefox CI timeout ([7f109ca](https://github.com/pkcprotocol/pkc-js/commit/7f109cafe0bd200acd2c46b8a025bf527f528424))
* **test:** replace exec with spawn for Kubo processes to prevent maxBuffer crashes ([e89f470](https://github.com/pkcprotocol/pkc-js/commit/e89f47051a73391c4c6812a8a5afb1c4aa39d0db))
* **test:** replace getSubplebbit with createSubplebbit+update in createsubplebbit tests ([329043b](https://github.com/pkcprotocol/pkc-js/commit/329043b8bc05f5b413e88ef6894c8354bbda80a5))
* **test:** replace getSubplebbit() with createSubplebbit() + update() for CI resilience ([cfa7917](https://github.com/pkcprotocol/pkc-js/commit/cfa79179ae99fe5ec583fdd050ce309199406d94))
* **test:** update CommentModeration unsupported TLD test to match edit-time validation ([be662e1](https://github.com/pkcprotocol/pkc-js/commit/be662e12a74964afd650bc5c012590ec550062df))
* update stale method names in test server and lockfile import ([2576b7d](https://github.com/pkcprotocol/pkc-js/commit/2576b7d098c1cfe1162bbeaf6d15395ac68c7299))
* update subplebbit fixture to include runtime author fields (publicKey, name) ([cbcd72b](https://github.com/pkcprotocol/pkc-js/commit/cbcd72b8f34d9456ee4b1ecc0b303d56dbd02962))
* use @plebbit/proper-lockfile fork in update subplebbit test ([11e664e](https://github.com/pkcprotocol/pkc-js/commit/11e664ed60c43e489224837c9c53a871a50d1acf))
* use delete instead of undefined assignment for author in anonymization ([30502f7](https://github.com/pkcprotocol/pkc-js/commit/30502f7b02c89845bdc33f123d54de0cdb079c31))
* use derived peer ID for _community.publicKey in createStaticSubplebbitRecordForComment ([0d4b1ea](https://github.com/pkcprotocol/pkc-js/commit/0d4b1ea8cf1cbe67cd10def6b590524b8a4a162a))
* use setTimeout for inflight fetch cleanup and set USE_RPC in test runner ([95cf74a](https://github.com/pkcprotocol/pkc-js/commit/95cf74a1978e0a9b8276fef03b7e8b88905b7668))
* use signers[3] in nameResolvers test to match mock resolver for plebbit.bso ([d6cfde1](https://github.com/pkcprotocol/pkc-js/commit/d6cfde135685ae98225c1511cb23caf7c5b2b412))
* use static SubplebbitSignedPropertyNames for subplebbitIpfs field picking ([ba6b251](https://github.com/pkcprotocol/pkc-js/commit/ba6b251c2f2a1730eb0a5c0a87ae5a656919b4f0))
* validate role address domains can be resolved during subplebbit.edit() ([ec0d62d](https://github.com/pkcprotocol/pkc-js/commit/ec0d62d62de331b9f4e535ed877c0fb1b4e230d6))

### Build

* **deps:** upgrade deps ([1163aa6](https://github.com/pkcprotocol/pkc-js/commit/1163aa6cabfe501a2fec25f859ffc56b97ff44f8))
* **deps:** upgrade kubo ([a8b3a6f](https://github.com/pkcprotocol/pkc-js/commit/a8b3a6faa974aa5df0faeacf1532ca9c371eb9ef))
* **deps:** upgrade packages ([6bb863d](https://github.com/pkcprotocol/pkc-js/commit/6bb863d220611292b45295bc88932876389f2b1c))

## 0.0.11 (2026-02-25)

## 0.0.10 (2026-02-25)

### Build

* update dist ([6eaf4b5](https://github.com/plebbit/plebbit-js/commit/6eaf4b52e1f0ce5d0de4fc11032b66d7165f04f2))

## 0.0.9 (2026-02-23)

### Build

* update dist ([ad2e863](https://github.com/plebbit/plebbit-js/commit/ad2e86394240fd673aba3144aae10126e8e10043))
