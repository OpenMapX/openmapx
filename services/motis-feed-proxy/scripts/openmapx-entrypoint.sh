#!/bin/sh
# Starts nginx and reloads it when data-manager asks.
#
# Data-manager replaces the proxy configuration and then writes one line to
# reload.request in the shared control directory:
#
#   <id> <sha256 of the configuration it wrote>
#
# Both are values, checked against a fixed pattern and never run or used as a
# path. For each new id this script compares the digest with the
# configuration nginx would load, validates that configuration with
# `nginx -t`, reloads only when it is valid, and writes the outcome to
# reload.result.
set -eu

control=${OPENMAPX_FEED_PROXY_CONTROL:-/control}
config=${OPENMAPX_FEED_PROXY_CONFIG:-/etc/nginx/conf.d/default.conf}
pid_file=${OPENMAPX_FEED_PROXY_PID_FILE:-/run/nginx.pid}
stock=${OPENMAPX_FEED_PROXY_STOCK_ENTRYPOINT:-/docker-entrypoint.sh}
poll=${OPENMAPX_FEED_PROXY_POLL_SECONDS:-1}

result() {
  printf '{"version":1,"id":"%s","digest":"%s","outcome":"%s","validationExitCode":%s}\n' \
    "$1" "$2" "$3" "$4" >"$control/reload.result.tmp"
  mv -f "$control/reload.result.tmp" "$control/reload.result"
  echo "feed-proxy: request $1 $3"
}

handle() {
  id=$1
  requested=$2
  actual=
  if [ -f "$config" ]; then
    actual=$(sha256sum <"$config" | cut -c1-64)
  fi
  if [ "$actual" != "$requested" ]; then
    result "$id" "$actual" stale null
    return 0
  fi
  code=0
  nginx -t || code=$?
  if [ "$code" -ne 0 ]; then
    result "$id" "$actual" invalid "$code"
  elif nginx -s reload; then
    result "$id" "$actual" reloaded 0
  else
    result "$id" "$actual" reload_failed 0
  fi
}

serve_requests() {
  handled=
  while :; do
    sleep "$poll"
    # A request is answered only by a running nginx.
    [ -s "$pid_file" ] && [ -f "$control/reload.request" ] || continue
    id=
    requested=
    extra=
    read -r id requested extra <"$control/reload.request" || [ -n "$id" ] || continue
    case $id in
      "" | *[!A-Za-z0-9_-]*) continue ;;
    esac
    case $requested in
      *[!a-f0-9]*) continue ;;
    esac
    [ "${#id}" -le 64 ] && [ "${#requested}" -eq 64 ] && [ -z "$extra" ] || continue
    [ "$id" != "$handled" ] || continue
    handle "$id" "$requested"
    handled=$id
  done
}

serve_requests &
exec "$stock" "$@"
