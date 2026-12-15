#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Backing up to a friend through real svrngs: three isolated svrngs nodes on one Linux machine, each with its own
# HOME and data folder, in a throwaway group. B (Bea) lends a Shoebox space; A (Ann) backs up to it; C (Cy)
# restores Ann's backup with only the code; then Bea's svrngs goes off in the middle of a backup.
#
# Needs: node 24, restic, sha256sum, and svrngs on PATH (or SVRNGS_BIN=/path/to/svrngs). Run from the repo:
#   test/svrngs-run.sh all        # setup, space, backup, restore, away, then cleanup
# or one step at a time: setup | space | backup | restore | away | full | cleanup
# Everything lives under $W (default ~/scratch/shoebox-run). cleanup stops only the processes this started.
set -u
REPO=$(cd "$(dirname "$0")/.." && pwd)
W=${W:-$HOME/scratch/shoebox-run}
ORIGIN=${ORIGIN:-https://group.svrnme.sh/}
SVRNGS_BIN=${SVRNGS_BIN:-$(command -v svrngs)}
export PATH=$(dirname "$SVRNGS_BIN"):$PATH
export RUST_LOG=${RUST_LOG:-info,play=debug,origin=debug,door=debug}
mkdir -p "$W/run" "$W/data" "$W/pids" "$W/out"
# Shoebox backs up real paths, so restored files sit under the real path of $W.
W=$(cd "$W" && pwd -P)

node_env() {
  local h=$W/run/$1
  echo "HOME=$h SVRNGS_DIR=$h/.svrngs XDG_CONFIG_HOME=$h/.config XDG_DATA_HOME=$h/.local/share XDG_CACHE_HOME=$h/.cache XDG_STATE_HOME=$h/.local/state BROWSER=true"
}
sv() { local n=$1; shift; env $(node_env "$n") "$SVRNGS_BIN" "$@" </dev/null; }
shoebox() { local n=$1; shift; env $(node_env "$n") node "$REPO/shoebox.mjs" "$@" </dev/null; }
freeport() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
keep_pid() { echo "$2" > "$W/pids/$1"; }
stop_pid() { [ -f "$W/pids/$1" ] && kill "$(cat "$W/pids/$1")" 2>/dev/null; rm -f "$W/pids/$1"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(($1)(j))})"; }
say() { echo "== $(date +%T) $*"; }
start_node() { env $(node_env "$1") "$SVRNGS_BIN" </dev/null >>"$W/out/node-$1.log" 2>&1 & keep_pid "node$1" $!; }
files_in_space() { find "$W/data/space" -path '*/data/*' -type f 2>/dev/null | wc -l; }

setup() {
  local group=shoebox-run-$(date +%H%M%S)
  echo "$group" > "$W/run/group"
  for n in B A C; do
    mkdir -p "$W/run/$n/.svrngs" && chmod 700 "$W/run/$n/.svrngs"
    echo "http://127.0.0.1:$(freeport)" > "$W/run/$n/.svrngs/port"
  done
  say "B (Bea) makes $group"
  env $(node_env B) "$SVRNGS_BIN" new "$group" --as Bea --origin "$ORIGIN" </dev/null >"$W/out/node-B.log" 2>&1 &
  keep_pid nodeB $!
  local link=""
  for _ in $(seq 60); do link=$(grep -o "${ORIGIN}#[^ ]*" "$W/out/node-B.log" | head -1); [ -n "$link" ] && break; sleep 1; done
  [ -n "$link" ] || { echo "no invite link in $W/out/node-B.log"; return 1; }
  for p in A:Ann C:Cy; do
    local n=${p%%:*} who=${p#*:}
    say "$n ($who) joins"
    env $(node_env "$n") "$SVRNGS_BIN" join "$link" --as "$who" </dev/null >"$W/out/node-$n.log" 2>&1 &
    keep_pid "node$n" $!
  done
  for n in A C; do
    for _ in $(seq 90); do sv "$n" ask /v1/groups 2>/dev/null | grep -q "$group" && break; sleep 1; done
    sv "$n" ask /v1/groups | json 'j=>j.groups.map(g=>g.name).join(",")' | sed "s/^/$n is in: /"
  done
  sv A ask /v1/groups | json "j=>j.groups.find(g=>g.name==='$group').id" > "$W/run/gid"
}

space() {
  local port=$(freeport); echo "$port" > "$W/run/space.port"
  say "B runs a Shoebox space on $port and lends it"
  # Started directly, not through the shoebox() function, so $! is the node process itself and cleanup stops it.
  env $(node_env B) NODE_DEBUG=shoebox node "$REPO/shoebox.mjs" space --space "$W/data/space" --port "$port" </dev/null >"$W/out/space.log" 2>&1 &
  keep_pid space $!
  sleep 1
  sv B share "$port" --program shoebox-space --group "$(cat "$W/run/group")" 2>&1 | tail -3
  say "B sees, as the host: $(curl -s "http://127.0.0.1:$port/" | sed -n 3p)"
}

# A 300 MB corpus: many small files, a few large ones, and clutter Shoebox leaves out.
corpus() {
  local c=$W/data/corpus
  [ -f "$W/data/corpus.sha256" ] && return
  mkdir -p "$c/small" "$c/large"
  for i in $(seq 2000); do head -c $((RANDOM * 3)) /dev/urandom > "$c/small/f$i.bin"; done
  for i in $(seq 12); do head -c $((20 * 1024 * 1024)) /dev/urandom > "$c/large/l$i.bin"; done
  echo clutter > "$c/.DS_Store"
  (cd "$c" && find . -type f ! -name .DS_Store -print0 | sort -z | xargs -0 sha256sum) > "$W/data/corpus.sha256"
}

# A's backup, once, tried until the lend is listed on A (right after a start, Connect says it isn't lent yet).
backup_once() {
  for i in $(seq 30); do
    shoebox A backup "$W/data/corpus" --to Bea --once >"$W/out/backup-A.txt" 2>&1 && break
    echo "  try $i: $(tail -1 "$W/out/backup-A.txt")"; sleep 4
  done
  cat "$W/out/backup-A.txt"
}

backup() {
  corpus
  say "A backs up the corpus to Bea"
  local t0=$(date +%s); backup_once; say "took $(( $(date +%s) - t0 )) s"
  local code=$W/run/A/.shoebox/backup-to-Bea/code
  [ -f "$code" ] || { echo "FAIL: no code in $code"; return 1; }
  say "code file mode: $(stat -c %a "$code") (want 600)"
  say "A again, nothing changed:"; shoebox A backup "$W/data/corpus" --to Bea --once
  # Through A's Connect: the space lists nothing, a wrong name is a 404, and nothing kept can be deleted.
  local gid=$(cat "$W/run/gid")
  local kb=$(sv A ask "/v1/lends?namespace=$gid" | json "j=>j.lent.find(l=>l.name==='shoebox-space').key")
  local at=$(sv A ask /v1/play "{\"on\":{\"key\":\"$kb\",\"name\":\"shoebox-space\"}}" | json "j=>j.find(p=>p.name==='shoebox-space').at")
  local id=$(cut -d- -f2 "$code")
  local snap=$(find "$W/data/space/$id/snapshots" -type f | head -1 | xargs basename)
  curl -s -o /dev/null -w "  GET / through the lend: %{http_code} (want 404)\n" "$at"
  curl -s -o /dev/null -w "  GET a wrong name's config: %{http_code} (want 404)\n" "${at}$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')/config"
  curl -s -o /dev/null -w "  DELETE a snapshot: %{http_code} (want 403)\n" -X DELETE "${at}$id/snapshots/$snap"
  [ -f "$W/data/space/$id/snapshots/$snap" ] && echo "  the snapshot is still on B's disk" || echo "  FAIL: the snapshot is gone"
}

restore() {
  local code=$(cat "$W/run/A/.shoebox/backup-to-Bea/code")
  rm -rf "$W/data/restore-C"
  # Ann's laptop is gone. On one machine her svrngs must stop anyway: two accounts there get the same Connect port.
  say "A's computer is gone: stop A's svrngs"; stop_pid nodeA; sleep 2
  say "C restores A's backup with only the code"
  shoebox C restore --code "$code" --from Bea --to "$W/data/restore-C" || return 1
  (cd "$W/data/restore-C$W/data/corpus" && sha256sum --quiet -c "$W/data/corpus.sha256") \
    && say "restored: all $(wc -l < "$W/data/corpus.sha256") files byte-exact" || say "FAIL: restored bytes differ"
  [ -e "$W/data/restore-C$W/data/corpus/.DS_Store" ] && say "FAIL: clutter was backed up" || say "clutter left out"
  say "C again into the same folder (want a refusal):"
  shoebox C restore --code "$code" --from Bea --to "$W/data/restore-C" && say "FAIL: it restored over a folder"
  return 0
}

away() {
  say "more data, then B's svrngs is stopped partway through A's backup and started 20 s later"
  for i in $(seq 13 24); do head -c $((20 * 1024 * 1024)) /dev/urandom > "$W/data/corpus/large/l$i.bin"; done
  (cd "$W/data/corpus" && find . -type f ! -name .DS_Store -print0 | sort -z | xargs -0 sha256sum) > "$W/data/corpus.sha256"
  # One machine again: C's Connect holds the port A needs, so C steps away and A comes back.
  say "stop C's svrngs; start A's again"; stop_pid nodeC; start_node A; sleep 8
  local before=$(files_in_space)
  shoebox A backup "$W/data/corpus" --to Bea --once >"$W/out/away-cut.txt" 2>&1 & local run=$!
  until [ "$(files_in_space)" -ge $((before + 4)) ]; do sleep 0.2; done
  say "stop B's svrngs at $(files_in_space) files"; stop_pid nodeB
  sleep 20; say "start B's svrngs again"; start_node B
  wait $run; say "the cut run exited $?: $(cat "$W/out/away-cut.txt")"
  say "B's svrngs off for good: A's next run should say Bea is away within seconds"
  stop_pid nodeB; sleep 2
  local t0=$(date +%s)
  shoebox A backup "$W/data/corpus" --to Bea --once; say "exit $? after $(( $(date +%s) - t0 )) s (want 1, under a minute)"
  say "start B's svrngs again; A's next run goes on"
  start_node B; sleep 8; backup_once
  say "no cut upload left in the space: $(ls -A "$W/data/space/.incoming" | wc -l) (want 0)"
  start_node C; sleep 8
  restore
}

# Bea lends only a little more than A already stores: the next big backup fills it partway, then the next is refused.
full() {
  local port=$(cat "$W/run/space.port") used=$(du -sb "$W/data/space" | cut -f1)
  say "stop C's svrngs; start A's again"; stop_pid nodeC; start_node A; sleep 8
  say "B restarts the space with room for 100 MB more than the $used bytes it holds"
  stop_pid space; sleep 1
  env $(node_env B) NODE_DEBUG=shoebox node "$REPO/shoebox.mjs" space --space "$W/data/space" --port "$port" \
    --size "$(( (used + 100000000) / 1000000 ))MB" </dev/null >>"$W/out/space.log" 2>&1 &
  keep_pid space $!; sleep 1
  # A new --size is a new command, so svrngs closes the lend until Bea shares it again.
  sv B share "$port" --program shoebox-space --group "$(cat "$W/run/group")" 2>&1 | tail -2
  for i in $(seq 25 40); do head -c $((20 * 1024 * 1024)) /dev/urandom > "$W/data/corpus/large/l$i.bin"; done
  local t0=$(date +%s)
  shoebox A backup "$W/data/corpus" --to Bea --once
  say "exit $? after $(( $(date +%s) - t0 )) s (want 1, saying it filled up, well under a minute)"
  sleep 2; say "no cut upload left in the space: $(ls -A "$W/data/space/.incoming" | wc -l) (want 0)"
  say "B's page: $(curl -s "http://127.0.0.1:$port/" | head -3 | tr '\n' ' ')"
  t0=$(date +%s); shoebox A backup "$W/data/corpus" --to Bea --once
  say "exit $? after $(( $(date +%s) - t0 )) s (want 1, saying the space is full)"
  rm -f "$W"/data/corpus/large/l{25..40}.bin
}

cleanup() {
  for f in "$W"/pids/*; do [ -f "$f" ] || continue; echo "stop $(basename "$f") pid $(cat "$f")"; kill "$(cat "$f")" 2>/dev/null; done
  sleep 3
  for f in "$W"/pids/*; do [ -f "$f" ] || continue; kill -0 "$(cat "$f")" 2>/dev/null && kill -9 "$(cat "$f")"; rm -f "$f"; done
  pgrep -af "$W/" && echo "^ still running from $W" || echo "nothing runs from $W"
  rm -rf "$W/data" "$W/run" "$W/pids"
}

case "${1:-}" in
  setup | space | backup | restore | away | full | cleanup) "$1" ;;
  all) setup && space && backup && restore && away && full; cleanup ;;
  *) sed -n '3,12p' "$0"; exit 2 ;;
esac
