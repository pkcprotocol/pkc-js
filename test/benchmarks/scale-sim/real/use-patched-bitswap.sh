#!/bin/bash
# The Helia readers of this folder run on @helia/bitswap with ipfs/helia#1199 (one outbound stream kept per peer),
# until a release carries it (issue #763). This puts the build of that branch into this checkout's node_modules:
#   use-patched-bitswap.sh <tarball made by `npm pack` in packages/bitswap of that branch>     install it
#   use-patched-bitswap.sh --restore                                                           back to the release
# pkc-js itself is not changed: package.json still names the released version.
set -e
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)
TARGET=$REPO/node_modules/@helia/bitswap
if [ "$1" = --restore ]; then
    [ -d "$TARGET.released" ] && rm -rf "$TARGET/dist" && mv "$TARGET.released" "$TARGET/dist"
    echo "released build in place"
    exit 0
fi
TMP=$(mktemp -d)
tar -xzf "$1" -C "$TMP"
[ -d "$TARGET.released" ] || mv "$TARGET/dist" "$TARGET.released"
rm -rf "$TARGET/dist"
cp -r "$TMP/package/dist" "$TARGET/dist"
rm -rf "$TMP"
grep -q outboundStreamIdleTimeout "$TARGET/dist/src/network.js" && echo "patched build in place"
