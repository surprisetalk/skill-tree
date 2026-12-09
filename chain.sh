#!/bin/sh
# Full build: enrich through status, skipping trees (its caches do not depend
# on skills). Each stage logs to build/chain/<stage>.log; build/chain/chain.log
# has the steps. Stages enrich, onet, lightcast, certatlas, downward, and prereq call Claude and need ANTHROPIC_API_KEY.
# The last stage, status, stores its grades in build/status.json, and
# `deno task status` prints them. A failed stage runs status too, then stops. Rerun from a stage: sh chain.sh <stage>
set -u
cd "$(dirname "$0")" || exit 1
D=build/chain
mkdir -p "$D"
note() { echo "$(date '+%F %T') $*" >> "$D/chain.log"; }
# NOTE: A 16 GB heap cap: at the default cap, garbage collection makes stage
# status four times slower. Alternative: shrink the embedding reads. It costs a
# rewrite of the expert and fallback conditions.
run() {
  note "start $1 (timeout $2)"
  timeout "$2" deno run -A --v8-flags=--max-old-space-size=16384 pipeline.ts "$1" > "$D/$1.log" 2>&1
  code=$?
  note "$1 exit $code"
  if [ "$1" != status ] && [ $code -ne 0 ]; then
    note "$1 failed; read $D/$1.log, fix it, then: sh chain.sh $1"
    # Grade what the build holds: the spine evals read the tables of stage
    # dedupe, and each condition whose file is stale or missing scores 0.
    failed=$code
    run status 4h
    exit $failed
  fi
}
FROM=${1:-enrich}
go=0
# A Claude batch can take 24 h, so enrich, onet, lightcast, certatlas, downward, and prereq get 26 h.
for s in enrich:26h list:30m embed:4h tag:4h onet:26h lightcast:26h certatlas:26h dedupe:4h downward:26h seed-edges:4h \
  difficulty:2h prereq:26h snap:26h postproc:12h finalize:4h status:4h; do
  name=${s%%:*}
  [ "$name" = "$FROM" ] && go=1
  [ $go -eq 1 ] && run "$name" "${s#*:}"
done
[ $go -eq 1 ] || { note "unknown stage $FROM"; exit 2; }
note "chain done"
