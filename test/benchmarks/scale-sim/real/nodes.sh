#!/bin/bash
# Two isolated Kubo nodes (a host and a remote reader) joined only through the latency proxy (issue #763).
#   source nodes.sh; start_nodes <work dir> <one-way delay ms> [fanout] [shard threshold]   sets HOST_API READER_API NODE_PIDS
#   stop_nodes
# The reader listens on no address and the host announces only the proxy's, so no connection can bypass the delay.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
KUBO=${KUBO:-$HERE/../../../../node_modules/@pkcprotocol/kubo/kubo/ipfs} # the Kubo this checkout of pkc-js runs on
start_nodes() {
    local work=$1 delay=$2 fanout=${3:-256} threshold=${4:-256KiB} base=${PORT_BASE:-18800}
    HOST_API=$base; READER_API=$((base + 1)); local host_swarm=$((base + 2)) proxy=$((base + 3)); NODE_PIDS=()
    init() { # name api swarm-json announce-json
        export IPFS_PATH=$work/$1
        # DATASTORE_PROFILE: where blocks are kept, fixed at init (flatfs by default; pebbleds puts them in pebble)
        if [ ! -f "$IPFS_PATH/config" ]; then mkdir -p "$IPFS_PATH"; $KUBO init ${DATASTORE_PROFILE:+--profile $DATASTORE_PROFILE} >/dev/null 2>&1; fi
        $KUBO bootstrap rm --all >/dev/null
        $KUBO config Addresses.API /ip4/127.0.0.1/tcp/$2
        $KUBO config Addresses.Gateway /ip4/127.0.0.1/tcp/$(($2 + 100))
        $KUBO config --json Addresses.Swarm "$3"
        $KUBO config --json Addresses.Announce "$4"
        $KUBO config --json Discovery.MDNS.Enabled false
        $KUBO config Routing.Type none # no DHT: content is found through the one connected peer, and provides return at once
        $KUBO config --json Swarm.RelayClient.Enabled false
        $KUBO config --json Swarm.EnableHolePunching false
        $KUBO config --json AutoNAT.ServiceMode '"disabled"'
        $KUBO config --json Import.UnixFSHAMTDirectoryMaxFanout $fanout
        $KUBO config --json Import.UnixFSHAMTDirectorySizeThreshold "\"$threshold\""
        # WANT_HAVE_REPLACE_SIZE: the host answers a want-have for a block up to this many bytes with the block itself
        if [ "$1" = host ] && [ -n "$WANT_HAVE_REPLACE_SIZE" ]; then $KUBO config --json Internal.Bitswap.WantHaveReplaceSize "$WANT_HAVE_REPLACE_SIZE"; fi
        $KUBO daemon --enable-pubsub-experiment --enable-namesys-pubsub >"$work/$1.log" 2>&1 &
        NODE_PIDS+=($!)
        for _ in $(seq 80); do curl -s -XPOST http://127.0.0.1:$2/api/v0/id >/dev/null && break; sleep 0.25; done
    }
    # HOST_WS=1: the host also listens on WebSockets, behind a second proxy (HOST_WS_PROXY), for a browser reader
    local host_ws=$((base + 4)); HOST_WS_PROXY=$((base + 5))
    if [ -n "$HOST_WS" ]; then
        init host $HOST_API "[\"/ip4/127.0.0.1/tcp/$host_swarm\",\"/ip4/127.0.0.1/tcp/$host_ws/ws\"]" "[\"/ip4/127.0.0.1/tcp/$proxy\"]"
        node "$HERE/latency-proxy.mjs" $HOST_WS_PROXY $host_ws "$delay" >"$work/proxy-ws.log" 2>&1 &
        NODE_PIDS+=($!)
    else
        init host $HOST_API "[\"/ip4/127.0.0.1/tcp/$host_swarm\"]" "[\"/ip4/127.0.0.1/tcp/$proxy\"]"
    fi
    init reader $READER_API "[]" "[]"
    node "$HERE/latency-proxy.mjs" $proxy $host_swarm "$delay" >"$work/proxy.log" 2>&1 &
    NODE_PIDS+=($!)
    sleep 0.5
    local id
    id=$(curl -s -XPOST http://127.0.0.1:$HOST_API/api/v0/id | python3 -c 'import json,sys;print(json.load(sys.stdin)["ID"])')
    curl -s -XPOST "http://127.0.0.1:$READER_API/api/v0/swarm/connect?arg=/ip4/127.0.0.1/tcp/$proxy/p2p/$id" >/dev/null
    HOST_PEER=$id
}
stop_nodes() { kill "${NODE_PIDS[@]}" 2>/dev/null; wait "${NODE_PIDS[@]}" 2>/dev/null; }
