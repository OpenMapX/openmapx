#!/usr/bin/env bash
# Run from the checkout with Docker, osmium and the pinned image already present.
# Disposable synthetic map. No registry access, network or installation volumes.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(mktemp -d /tmp/openmapx-valhalla.XXXXXXXX)
name=${root##*/}
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$root"' EXIT
mkdir "$root/graph" "$root/state"
cp config/valhalla.json "$root/graph/"
image=$(python3 -c 'import json;c=json.load(open("service.json"))["container"];print(c["image"]+"@"+c["digest"])')
args=(--rm --name "$name" --pull=never --network=none --cpus=2
      -v "$root/graph:/custom_files" -v "$root/state:/traffic-state"
      -v "$PWD/scripts/traffic-watchdog.py:/guard.py:ro"
      -e USE_TILES_IGNORE_PBF=False -e use_default_speeds_config=False
      -e BUILD_ADMINS=False -e BUILD_TIME_ZONES=False -e BUILD_ELEVATION=False
      --entrypoint python3)
helper() { docker run "${args[@]}" "$image" /guard.py "$@"; }
offer() {
  cat > "$root/road.osm" <<OSM
<osm version="0.6">
<node id="1" lat="52.510" lon="13.41" version="1"/>
<node id="2" lat="52.520" lon="13.41" version="1"/>
<node id="3" lat="52.530" lon="13.41" version="1"/>
<way id="4" version="1"><nd ref="1"/><nd ref="2"/><nd ref="3"/><tag k="highway" v="residential"/><tag k="name" v="$1 Avenue"/></way></osm>
OSM
  osmium cat "$root/road.osm" -o "$root/new.osm.pbf"
  mv "$root/new.osm.pbf" "$root/graph/data.osm.pbf"
}
revision="cfg1_$(printf 'a%.0s' {1..43})"
deadline=$(( ($(date +%s) + 600) * 1000 ))
preview() {
  helper preview-streets "$revision" "$deadline" | python3 -c 'import json,sys; print(json.load(sys.stdin)["approval"])'
}
activate() { helper activate-streets "$revision" "$1" "$deadline"; }
probe() {
  # These settings and missing databases would force the scripted image to build.
  docker run -d "${args[@]}" -e force_rebuild=True -e BUILD_ADMINS=True -e BUILD_TIME_ZONES=True \
    -e BUILD_ELEVATION=True "$image" /guard.py serve >/dev/null
  docker exec -i "$name" python3 - "$@" <<'PY'
import json, sys, time, urllib.request
from pathlib import Path
base = "http://127.0.0.1:8002/"
for _ in range(100):
    try:
        status = json.load(urllib.request.urlopen(base+"status",timeout=1))
        break
    except OSError:
        time.sleep(0.1)
else:
    raise RuntimeError("Engine did not start")
commands = [p.read_bytes().split(b"\0")[0] for p in Path("/proc").glob("[0-9]*/cmdline")]
assert b"valhalla_service" in commands, commands
assert status["openmapx_osm"]["state"] == sys.argv[2], status
data = b'{"locations":[{"lat":52.511,"lon":13.41},{"lat":52.529,"lon":13.41}],"costing":"auto"}'
route = json.load(urllib.request.urlopen(base+"route", data, timeout=5))
names = route["trip"]["legs"][0]["maneuvers"][0]["street_names"]
print(status["openmapx_osm"], names, commands)
assert names == [sys.argv[1]+" Avenue"]
PY
  docker stop "$name" >/dev/null
}
offer Alpha
if helper serve; then exit 1; fi
approval=$(preview)
activate "$approval"
if activate "$approval"; then exit 1; fi
probe Alpha current
offer Beta
probe Alpha changed
probe Alpha changed
approval=$(preview)
offer Gamma
if activate "$approval"; then exit 1; fi
probe Alpha changed
offer Beta
# Kill the one-off builder after consumption and before publication. A normal
# start must still be able to use A and no restart can resume this attempt.
approval=$(preview)
activate "$approval" >"$root/build.log" 2>&1 &
builder=$!
for _ in {1..100}; do
  if grep -Fq "$approval" "$root/graph/.openmapx-pbf-attempt.json"; then break; fi
  sleep 0.05
done
grep -Fq "$approval" "$root/graph/.openmapx-pbf-attempt.json"
docker kill "$name" >/dev/null
if wait "$builder"; then exit 1; fi
if activate "$approval"; then exit 1; fi
probe Alpha changed
printf 'stale traffic' > "$root/graph/traffic.tar"
printf '{}' > "$root/graph/traffic-generations.json"
activate "$(preview)"
test ! -e "$root/graph/traffic.tar"
test ! -e "$root/graph/traffic-generations.json"
probe Beta current
# A release that changes the configuration must not need a new graph.
cp config/valhalla.json "$root/graph/"
probe Beta current
