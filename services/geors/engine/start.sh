#!/bin/bash
set -euo pipefail

if [[ ${1:-} == health ]]; then
  exec 3<>/dev/tcp/127.0.0.1/2322
  printf 'GET /status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' >&3
  read -r protocol status _ <&3
  [[ $protocol == HTTP/* && $status == 200 ]]
  exit
fi

umask 077
if [[ -x /usr/local/bin/openmapx-geors ]]; then
  exec /usr/local/bin/openmapx-geors
fi

cd /engine
export CARGO_HOME=/data/cargo CARGO_TARGET_DIR=/data/target
# Source files restored from a release can have older mtimes than a cached binary.
# Rebuild the application whenever its contents or the toolchain change.
key=$({ rustc -vV; find src -type f -name '*.rs' -print0 | sort -z | xargs -0 sha256sum; sha256sum Cargo.toml Cargo.lock; } | sha256sum | cut -d' ' -f1)
export GEORS_ENGINE_ID=$key
if [[ ! -x /data/server || ! -f /data/build-id || $(cat /data/build-id) != "$key" ]]; then
  rm -f /data/build-id /data/target/release/openmapx-geors
  cargo build --locked --release -j 2
  cp /data/target/release/openmapx-geors /data/server.new
  mv /data/server.new /data/server
  echo "$key" > /data/build-id
fi
if [[ ${1:-} == build-only ]]; then
  exit 0
fi
exec /data/server
