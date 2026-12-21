#!/bin/sh
# Runs MOTIS on the dataset its alias names and follows the alias.
#
# The container mounts the parent directory (data/motis) at /motis-data.
# Data-manager owns everything in it: the slot directories, the `live` and
# `staging` aliases that point at them, and the request files. This script
# reads two things and treats both as untrusted values, never as commands or
# paths:
#
#   <role>                  the alias, which must resolve to a directory
#                           directly inside the mount
#   restart-<role>.request  one line, an id of [A-Za-z0-9_-]{1,64}
#
# When either changes it stops the running MOTIS process, waits for it to
# exit, and only then starts one on the directory the alias now names. It
# writes serving-<role>.json naming that directory and the request id before
# the new process starts, so a reader that sees its own request id beside the
# expected slot knows no process of an earlier dataset is left.
set -eu

role=${1:-}
case $role in
  live | staging) ;;
  health-staging)
    # Only supervisor liveness. Promotion independently probes the assigned
    # slot and its actual routing API. Never accept a broken alias as idle.
    root=${OPENMAPX_MOTIS_ROOT:-/motis-data}
    IFS= read -r status <"$root/serving-staging.json" || exit 1
    case $status in
      *'"slot":"","request":'*'"phase":"waiting"'*)
        [ ! -e "$root/staging" ] && [ ! -L "$root/staging" ] || exit 1 ;;
      *'"phase":"importing"'*) [ -f "$root/staging/config.yml" ] || exit 1 ;;
      *'"phase":"serving"'*)
        url=http://127.0.0.1:8080/api/v1/health
        curl -fsS "$url" -o /dev/null 2>/dev/null || wget -q -O /dev/null "$url" || exit 1 ;;
      *) exit 1 ;;
    esac
    exit 0
    ;;
  *)
    echo "usage: openmapx-serve.sh live|staging" >&2
    exit 64
    ;;
esac

root=${OPENMAPX_MOTIS_ROOT:-/motis-data}
motis=${OPENMAPX_MOTIS_BIN:-/motis}
poll=${OPENMAPX_MOTIS_POLL_SECONDS:-1}
stop_polls=${OPENMAPX_MOTIS_STOP_POLLS:-120}
alias_path=$root/$role
request_path=$root/restart-$role.request
state_path=$root/serving-$role.json

child=
phase=
slot=
request=

log() {
  echo "motis-$role: $*"
}

# The directory the alias names, or nothing unless it is a directory directly
# inside the mount (a slot, or the alias itself when it is a plain directory)
# that holds a MOTIS configuration.
resolve_target() {
  resolved=$(cd -P "$alias_path" 2>/dev/null && pwd -P) || return 0
  inside=$(cd -P "$root" 2>/dev/null && pwd -P) || return 0
  case $resolved in
    "$inside"/*) ;;
    *) return 0 ;;
  esac
  case ${resolved##*/} in
    *[!A-Za-z0-9._-]* | "" | . | ..) return 0 ;;
  esac
  [ -f "$resolved/config.yml" ] || return 0
  printf '%s' "$resolved"
}

# The request id, or nothing when the file is absent or is not exactly one id.
read_request() {
  [ -f "$request_path" ] || return 0
  IFS= read -r line <"$request_path" || [ -n "${line:-}" ] || return 0
  case ${line:-} in
    "" | *[!A-Za-z0-9_-]*) return 0 ;;
  esac
  [ "${#line}" -le 64 ] || return 0
  printf '%s' "$line"
}

write_state() {
  phase=$1
  temporary=$state_path.tmp
  printf '{"version":1,"role":"%s","slot":"%s","request":"%s","phase":"%s","at":"%s"}\n' \
    "$role" "$slot" "$request" "$phase" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$temporary"
  mv -f "$temporary" "$state_path"
}

start() {
  write_state "$2"
  (cd -P "$target" && exec "$motis" "$1") &
  child=$!
  log "$1 started on $slot (pid $child)"
}

# Ends the running process and returns only once it is gone.
stop_child() {
  [ -n "$child" ] || return 0
  kill -TERM "$child" 2>/dev/null || true
  waited=0
  while kill -0 "$child" 2>/dev/null; do
    if [ "$waited" -ge "$stop_polls" ]; then
      log "process $child ignored the stop request; killing it"
      kill -KILL "$child" 2>/dev/null || true
    fi
    sleep "$poll"
    waited=$((waited + 1))
  done
  wait "$child" 2>/dev/null || true
  child=
}

stopping=
trap 'stopping=1' TERM INT

target=
waiting_logged=
write_state waiting
while [ -z "$stopping" ]; do
  next_target=$(resolve_target)
  next_request=$(read_request)

  if [ "$next_target" != "$target" ] || [ "$next_request" != "$request" ]; then
    # Read again after one interval: a request and an alias change written
    # together cause one restart, not two.
    sleep "$poll"
    [ -z "$stopping" ] || break
    settled_target=$(resolve_target)
    settled_request=$(read_request)
    if [ "$settled_target" != "$next_target" ] || [ "$settled_request" != "$next_request" ]; then
      continue
    fi
    stop_child
    target=$next_target
    request=$next_request
    waiting_logged=
    if [ -n "$target" ]; then
      slot=${target##*/}
      start import importing
    else
      slot=
      write_state waiting
    fi
  elif [ -z "$target" ]; then
    if [ -z "$waiting_logged" ]; then
      log "waiting for $alias_path/config.yml"
      waiting_logged=1
    fi
  elif [ -n "$child" ] && ! kill -0 "$child" 2>/dev/null; then
    code=0
    wait "$child" || code=$?
    child=
    if [ "$phase" = importing ] && [ "$code" -eq 0 ]; then
      start server serving
    else
      log "MOTIS ended on $slot with status $code while $phase; holding until the alias or the request changes"
      write_state failed
    fi
  fi
  sleep "$poll"
done

stop_child
log "stopped"
