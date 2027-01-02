#!/bin/bash
# One stress run of the record design under test (issue #763) on two real Kubo nodes: a board is built on the host
# node, a remote reader loads it through Kubo and through Helia, and a host applies publications one at a time.
# CPU seconds and RSS of the running script and of both daemons are sampled every 10 s.
#
#   WORK=<folder on a real disk> ./run.sh <tag>
# Results land in $WORK: <tag>.proto-build.json, <tag>.kubo-read.json, <tag>.helia-read.json, <tag>.host.jsonl,
# <tag>.samples (phase, seconds, then cpu seconds and RSS MB of script, host Kubo, reader Kubo, then repo MB).
#
# Env: COMMENTS, REPLIES_PER_POST, MEGA_REPLIES, GAME_REPLIES, SPAN_DAYS, SHAPES (see proto-build.mjs)
#      FIRST_START=1  the comments come from a SQLite file made beforehand (not timed) and every update is signed:
#                     what a host's first start on an existing database does
#      SAMPLES (15)   samples per reader action and per publication kind
#      DELAY_MS (50)  one-way delay between the nodes      DATASTORE_PROFILE (pebbleds)      PORT_BASE (19400)
#      HEAP_MB (12000)   KEEP=1 keeps the built repo       SHAPE (A) the shape the host writes
# Run `npm run build` first: the scripts use dist/. The Helia reader needs use-patched-bitswap.sh until
# ipfs/helia#1199 is released.

S=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); B=${WORK:?set WORK to a folder on a real disk, not a RAM-backed /tmp}; T=${1:?give the run a tag}
N="node --max-old-space-size=${HEAP_MB:-12000}"
export DATASTORE_PROFILE=${DATASTORE_PROFILE:-pebbleds} PORT_BASE=${PORT_BASE:-19400}
mkdir -p "$B"; source "$S/nodes.sh"
W=$B/$T-nodes; rm -rf "$W"; mkdir -p "$W"; start_nodes "$W" "${DELAY_MS:-50}" 256 8KiB
export HOST_KUBO_PID=${NODE_PIDS[0]} READER_KUBO_PID=${NODE_PIDS[1]}
sample() {
    local phase=$1 pid=$2 t0=$(date +%s)
    while kill -0 $pid 2>/dev/null; do
        line="$phase $(( $(date +%s) - t0 ))"
        for p in $pid $HOST_KUBO_PID $READER_KUBO_PID; do
            [ -r /proc/$p/stat ] && line="$line $(awk '{print ($14+$15)/100}' /proc/$p/stat) $(awk '/VmRSS/{print int($2/1024)}' /proc/$p/status)"
        done
        echo "$line $(du -sm "$W/host" 2>/dev/null | cut -f1)" >> "$B/$T.samples"; sleep 10
    done
}
run() { local phase=$1; shift; "$@" & local pid=$!; sample $phase $pid & wait $pid; local code=$?; sleep 11; echo "$T $phase exit $code $(date +%T)" >> "$B/progress"; }
rm -f "$B/$T.samples"
if [ -n "${FIRST_START:-}" ]; then
    SRC=$B/$T.source.sqlite; rm -f "$SRC"
    MODE=makedb SOURCE_DB=$SRC $N "$S/proto-build.mjs" 0 "$W/makedb.json" > "$B/$T.makedb.json" 2> "$B/$T.makedb.err"
    export MODE=firststart SOURCE_DB=$SRC
fi
run build bash -c "exec $N $S/proto-build.mjs $HOST_API $W/board.json > $B/$T.proto-build.json 2> $B/$T.proto-build.err"
unset MODE
run kubo-read bash -c "exec $N $S/proto-read.mjs $READER_API $W/board.json ${SAMPLES:-15} > $B/$T.kubo-read.json 2> $B/$T.kubo-read.err"
run helia-read bash -c "exec $N $S/helia-read.mjs /ip4/127.0.0.1/tcp/$((PORT_BASE + 3))/p2p/$HOST_PEER $W/board.json ${SAMPLES:-15} > $B/$T.helia-read.json 2> $B/$T.helia-read.err"
run host bash -c "SHAPE=${SHAPE:-A} exec $N $S/proto-host.mjs $HOST_API $W/board.json ${SAMPLES:-15} > $B/$T.host.jsonl 2> $B/$T.host.err"
stop_nodes; [ -n "${FIRST_START:-}" ] && rm -f "$SRC"; [ -z "${KEEP:-}" ] && rm -rf "$W"; echo "$T done $(date +%T)" >> "$B/progress"
