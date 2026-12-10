# Road-condition engine and recovery verification

The fixture is synthetic authored test data, not an upstream road dataset. It has a direct eastbound road, a detour, an approach and an exit. Never point the fault injector at a deployed graph. The probe refuses non-loopback URLs and graphs with different way IDs.

Run from the OpenMapX repository root (Docker and the installed workspace are required). The PBF is checked in alongside its readable OSM source; no additional Python dependency is needed.

```sh
probe_dir=$(mktemp -d /tmp/openmapx-traffic-probe.XXXXXX)
probe_image=ghcr.io/valhalla/valhalla-scripted@sha256:6238809f9dc3057743d70a20efd3911ec38e458bfa13a0601909b58f68dfd956
cp services/data-manager/src/__tests__/fixtures/traffic-engine/roads.osm.pbf "$probe_dir/roads.osm.pbf"
docker run --rm --entrypoint valhalla_build_config "$probe_image" --mjolnir-tile-dir /probe/tiles --mjolnir-tile-extract /probe/tiles.tar --mjolnir-traffic-extract /probe/traffic.tar > "$probe_dir/valhalla.json"
docker run --rm -v "$probe_dir:/probe" --entrypoint valhalla_build_tiles "$probe_image" -c /probe/valhalla.json -j 2 /probe/roads.osm.pbf
docker run --rm -v "$probe_dir:/probe" --entrypoint valhalla_build_extract "$probe_image" -c /probe/valhalla.json -t -O
docker run --rm -v "$probe_dir:/probe" --entrypoint valhalla_ways_to_edges "$probe_image" -c /probe/valhalla.json
docker run -d --name openmapx-traffic-probe -p 127.0.0.1:51868:8002 -v "$probe_dir:/probe" --entrypoint valhalla_service "$probe_image" /probe/valhalla.json 2
pnpm --filter @openmapx/data-manager exec tsx scripts/verify-road-condition-engine.ts http://127.0.0.1:51868 "$probe_dir"
docker rm -f openmapx-traffic-probe
```

Wait for the disposable service's `/status` response before running the probe. It mutates `traffic.tar` in place, never replaces the file, and leaves it cleared. The parent kills only its own disposable fault worker. A crash occurs after a real binary write but before journal commit; a hung writer blocks its process after the write. Recovery waits for that worker's actual exit, takes the abandoned lock and reconciles the pending journal. The probe also verifies a real two-second lease and corrupt-journal full clear. The lock age is advanced in the fault cases so these checks do not spend twenty seconds waiting; they validate recovery, not production wall-clock scheduling.

## Verified locally on 2026-09-11

Image binary: `valhalla 3.8.3-49cd28bc5`, exact digest above. Baseline 1.919 km / 230.388 seconds; forward closure caused a 3.162 km detour for depart-now auto and motorcycle. Pedestrian and bicycle, requests without a routing time, and requests without `current` did not consume the closure. Reverse travel remained unaffected. Expiry restored the baseline through the same running engine mmap. A standalone cap with no measured/base reference was unapplied and did not increase speed.

Future departure **and arrival** requests that include `current` consumed today's closure. OpenMapX therefore removes that source for these temporal modes. An actuation receipt is not proof that a specific route request consumed that graph.

Fault recovery measured 888 ms (killed writer), 490 ms (hung writer after forced stale-lock age), and 2167 ms for the two-second lease. Corrupt-journal recovery passed. These are fixture results, not a production SLO measurement. The supervising process checks every five seconds, fences its own writer after twenty seconds of lock ownership, and requests a verified stop of the fixed Valhalla service if clear/recovery fails. Deployment acceptance must separately measure the full 120-second lease plus cleanup bound under its filesystem, graph size and ops-agent permissions. Docker Desktop mmap propagation required bounded polling (maximum five seconds) rather than assuming an immediate read after a host write.

## Closures for a planned trip

A trip with a departure or arrival time gets no live-traffic closures. Instead,
`GET /traffic/conditions/closures?west=&south=&east=&north=&at=` lists the bound
closures in force at that instant, from the last good conditions set under the
last policy lease. Each closure comes as directed samples along its spans: at
most 100 m apart, at least 15 m from either end of a span, each with the heading
of the span's travel direction. The endpoint answers 503 while the conditions
set or the policy lease is stale. Its `mode` is the live-traffic cycle's: in
`shadow`, the routing integration evaluates the closures without excluding them.

The routing integration plans the trip, finds the closures a returned route
travels (a route vertex within 12 m of a sample and heading within 45° of it),
and plans again with those samples as `exclude_locations` carrying `heading` and
`heading_tolerance: 45`. It repeats up to three times and stays within 40
directed points, so the engine's limit of 50 keeps room for undirected
points. A route still on a closure afterwards is reported as
`planned_closure_on_route`, with `limited` availability.

Verified against the production engine (`valhalla-scripted:3.9.1`) on
2026-10-29, on a two-way section of the B19 near 49.216 N, 9.677 E. The baseline
was 3.14 km northbound and 3.09 km southbound. A heading-0 exclusion lengthened
only the northbound route, to 5.44 km. A heading-180 exclusion lengthened only
the southbound route, to 5.37 km. Without a heading, both directions detoured.

## Shortcut edges

Valhalla's bidirectional search and cost matrix travel shortcut edges and read a shortcut's own `traffic.tar` record (`GraphTile::GetSpeed`, `GraphTile::IsClosed`); the time-dependent search skips shortcuts. `valhalla_ways_to_edges` lists no shortcuts, so the live writer derives each shortcut's record from the regular edges beneath it (`shortcut-edges.ts`, following `shortcut_recovery_t::recover_shortcut` of the pinned release). The synthetic fixture above is too small to contain a travelled shortcut.

Verified locally on 2026-12-10 with the pinned image (`valhalla 3.9.1`, digest above), default hierarchy limits and the Geofabrik Brandenburg extract, on a 264 km depart-now car route from 51.499 N, 13.530 E to 53.316 N, 13.863 E. The marked edge lies on a secondary road 22 km into the route, under a shortcut the search expanded. Each row is the bidirectional route (`prioritize_bidirectional`, as OpenMapX requests it). The time-dependent search chose another road for this trip even without traffic, so it offers no comparison here.

| Written to `traffic.tar` | Regular edges only               | Regular edges and their shortcut |
| ------------------------ | -------------------------------- | -------------------------------- |
| 6 km/h on the stretch    | 263.6 km, drives the stretch     | 281.6 km, avoids it              |
| One edge closed          | 263.6 km, drives the closed edge | 281.6 km, avoids it              |

On the opposite direction of the same trip, a closed edge 39 km before the destination was driven with regular records only (271.9 km) and avoided with the shortcut record (262.4 km). Recovery found all 25,866 shortcuts of that graph and all 9,764 of a Mecklenburg-Vorpommern graph, the counts `valhalla_build_tiles` logged.

Limits of this evidence: an edge 12 km from the origin was avoided even without a shortcut record, because the search still expanded the regular edges there. With default limits neither graph had a highway-level (motorway, trunk, primary) shortcut travelled, even on a 323 km route; those came into use only after lowering `thor.bidirectional_astar.hierarchy_limits.max_up_transitions` for level 1 below its default of 400. Whether a denser or national graph reaches that default was not measured.

## Engine-owned watchdog and container loss

The pinned image already contains Python 3; `services/valhalla/scripts/traffic-watchdog.py` uses only its standard library. It is the engine container's PID 1 and owns the original image entrypoint process group. It takes the shared writer lock, validates every index/tile bound and clears retained records **before** starting Valhalla, preserving the tar inode. During serving it checks the journal every two seconds. A lapsed lease (expired nonempty effects, an abandoned pending write, an uncertain journal) is cleared in place under the writer lock while the engine keeps serving: every record is bounds-checked and cleared, and the state and journal say nothing is written, so the next data-manager write starts from a known empty extract. A lease renewed while the lock was awaited is left alone. Only a missing, corrupt or impossible journal, or a clear that fails, stops the engine group; container restart clears offline before serving again. This protects against losing the entire data-manager container, in addition to DM's independent worker supervisor, without taking routing down while data-manager restarts.

The real pinned-container test applies an eight-second closure lease and performs no DM cleanup. On 2026-10-29 the closure reached the running engine, then the watchdog cleared it in place: the route was back to the 1.919 km baseline 532 ms after the deadline, every request was answered throughout, and the container kept running (exit code 0). Before 2026-10-29 the watchdog stopped the engine here instead (lease + 3261 ms, exit code 78), which took routing down for minutes whenever data-manager was restarted for longer than its lease. This test uses the same `supervise` function, with a direct `valhalla_service` command so it can reuse the tiny synthetic graph rather than run the image's OSM bootstrap.

After the earlier engine probe has generated `probe-overrides.json` and its container has been removed:

```sh
docker run -d --name openmapx-watchdog-probe -p 127.0.0.1:51869:8002 -v "$probe_dir:/probe" -v "$PWD/services/valhalla/scripts/traffic-watchdog.py:/guard.py:ro" --entrypoint python3 "$probe_image" -c 'import runpy,sys; from pathlib import Path; guard=runpy.run_path("/guard.py"); sys.exit(guard["supervise"](["valhalla_service","/probe/valhalla.json","2"],Path("/probe"),Path("/probe/watchdog-state")))'
pnpm --filter @openmapx/data-manager exec tsx scripts/verify-engine-watchdog.ts http://127.0.0.1:51869 "$probe_dir"
docker inspect openmapx-watchdog-probe --format '{{.State.Status}} {{.State.ExitCode}}'
# Expect "running 0", then clean up the disposable container.
docker rm -f openmapx-watchdog-probe
python3 -B -m unittest discover -s services/valhalla/tests
```

Graph activation is separate from event freshness. `traffic-generations.json` must identify the same graph, extract and raw way-map generation; `traffic-engine.json` supplies the actual serving boot epoch. `.traffic-maintenance.json` quiesces the DM worker. A maintenance job the agent itself was stopped in (the journal fails it as `recovery_required`) has its fence released at the agent's next start, once the named maintenance container is gone and Valhalla is confirmed stopped; the manifests are withdrawn with it, so the worker requests a fresh coordinated maintenance. A job that failed on its own keeps its fence for an operator. A traced plan is rejected if its epoch changed before the locked write. An uncoordinated scripted-image restart (a recreate, crash or host reboot) withdraws the graph manifest as `traffic-generations.unverified.json` before announcing the new boot, since the image may rebuild base tiles; once the engine serves, the watchdog hashes the tile directory exactly as maintenance does and restores the manifest only if it still names that generation. Otherwise the manifest is dropped and the extract guard re-attests the graph through coordinated maintenance; while a withdrawn manifest awaits its check, `valhalla.traffic.inspect` reports `unknown` so no rebuild is requested. Coordinated startup prevents the image from rebuilding base tiles after the authority's hash. Missing/mismatched generations withhold live effects and remain actionable operator evidence.

## Coordinated maintenance probe

The ops-agent probe calls the real maintenance operation against a fixed disposable
container. Its preflight rejects another container name, graph mount or published
port. Starting from the synthetic graph built above, use a fresh
`/tmp/om043-maintenance` directory (do not reuse it for other data):

```sh
mkdir -p /tmp/om043-maintenance/valhalla/osm-pbf /tmp/om043-maintenance/traffic
cp -R "$probe_dir/tiles" /tmp/om043-maintenance/valhalla/osm-pbf/valhalla_tiles
cp "$probe_dir/traffic.tar" /tmp/om043-maintenance/valhalla/osm-pbf/traffic.tar
docker run --rm --entrypoint valhalla_build_config "$probe_image" --mjolnir-tile-dir /custom_files/valhalla_tiles --mjolnir-tile-extract /custom_files/valhalla_tiles.tar --mjolnir-traffic-extract /custom_files/traffic.tar > /tmp/om043-maintenance/valhalla/osm-pbf/valhalla.json
docker run -d --name om043-maintenance-engine -p 127.0.0.1:51870:8002 -v /tmp/om043-maintenance/valhalla/osm-pbf:/custom_files -v /tmp/om043-maintenance/traffic:/traffic-state -v "$PWD/services/valhalla/scripts/traffic-watchdog.py:/guard.py:ro" --health-cmd 'curl -fsS http://localhost:8002/status || exit 1' --health-interval 1s --health-timeout 2s --entrypoint python3 "$probe_image" -c 'import runpy,sys; from pathlib import Path; guard=runpy.run_path("/guard.py"); sys.exit(guard["supervise"](["valhalla_service","/custom_files/valhalla.json","2"],Path("/custom_files"),Path("/traffic-state")))'
pnpm --filter @openmapx/ops-agent verify:traffic-maintenance
docker rm -f om043-maintenance-engine
```

The local run verified stop, immutable-image offline rebuild, equal graph/extract/
way-map generations, healthy restart and the 1.919 km baseline. The operation also
uses a fresh bounded cancellation signal to remove its named build container and
verify the engine stopped after failure. A failed operation retains the maintenance
fence. Prepared predicted CSVs are consumed only from their unique generation path.

## Activation

`TRAFFIC_ROAD_CONDITIONS_MODE=shadow` is the deployment default. It fetches, validates and classifies candidates, reconciles away prior event effects, and leaves ordinary measured flow handling independent. Set `active` only after the deployment's graph/recovery, policy-removal and seven-day pilot gates pass. Unknown mode values remain shadow. Missing or expired policy authority and missing original-source routing evidence never authorize event writes. Truck/class-specific effects and caps below the engine's representable non-closed speed remain display-only.

Do not count local synthetic results as a seven-day feed soak or national graph coverage. Use the road-conditions provider's pilot readiness diagnostics and actual successful graph import provenance before expansion. Roll back event actuation by restoring shadow, allowing the existing short lease to expire, and verifying the cleared graph. Keep ingestion/provider evidence available for diagnosis.

## Per-request engine proof probe

The final proxy serves port 8002 and forwards to a fixed loopback engine on 8004.
To reuse the synthetic graph above, stop its prior container and change only
`httpd.service.listen` in the disposable `valhalla.json` to
`tcp://127.0.0.1:8004`. Then run:

```sh
docker run -d --name om043-route-proof -p 127.0.0.1:51871:8002 -v "$probe_dir:/probe" -v "$PWD/services/valhalla/scripts/traffic-watchdog.py:/guard.py:ro" --entrypoint python3 "$probe_image" -c 'import runpy,sys; from pathlib import Path; guard=runpy.run_path("/guard.py"); sys.exit(guard["supervise"](["valhalla_service","/probe/valhalla.json","2"],Path("/probe"),Path("/probe/watchdog-state"),proxy_address=("0.0.0.0",8002)))'
# Wait for /status before running the fixture.
pnpm --filter @openmapx/data-manager exec tsx scripts/verify-route-traffic-proof.ts http://127.0.0.1:51871 "$probe_dir"
docker rm -f om043-route-proof
```

This probe verifies the real writer → engine proxy → Valhalla provider →
authenticated DM API → route-impact consumer contract. It asserts the first
post-write route consumes the closure, matches its individual proof, and reports
current only with complete matching source and policy receipts. It also exercises
optimized routing, a representable speed cap with a measured reference, shadow,
policy/write mismatches, an unapplied cap, future routing and no-live requests.
The synthetic graph manifest is generated only after verifying the fixture's
exact four way IDs; production manifests must come from coordinated maintenance.
The probe restores the traffic extract in `finally` and never commits data.

Verified with the final proxy loaded on 2026-09-11: 1,919 m baseline, 3,162 m
attested closure detour, route and optimize current, applied speed cap current;
all negative checks passed. Proxy socket regressions separately cover a write or
metadata change during routing, restart/boot mismatch, expired/pending/corrupt
journals, maintenance fences, oversized payloads, unavailable backend and slow
clients. Deployment still needs its own graph/recovery acceptance and feed soak.
