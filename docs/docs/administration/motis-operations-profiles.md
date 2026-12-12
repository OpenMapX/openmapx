---
title: MOTIS operations profiles
description: Choose a transit acquisition profile, validate capacity and promote or recover a MOTIS dataset.
---

# MOTIS operations profiles

Choose a profile before acquiring transit data. The default is regional;
an empty country list never means planet. Use a full administrator account for
web operations and the host's `openmapx` CLI, in the instance directory, for
host commands. The canaries further below are development tests and run from a
source checkout.

## Profiles

| Profile              | Acquisition                                       | Hosted runtime fallback | Required scope                                     | Status                           |
| -------------------- | ------------------------------------------------- | ----------------------- | -------------------------------------------------- | -------------------------------- |
| `regional-assisted`  | Pinned Transitous artifacts or origin build       | Allowed                 | Countries or feed allow-list                       | Supported default                |
| `regional-sovereign` | Pinned catalog plus origin downloads              | Prohibited              | Countries/feed allow-list and local OSM            | Supported with network isolation |
| `planet`             | Pinned build inputs and allow-listed GBFS batches | Prohibited by default   | `MOTIS_PLANET_CONFIRM=true` plus operator capacity | Experimental                     |

Configure at minimum:

```dotenv
MOTIS_OPERATIONS_PROFILE=regional-assisted
TRANSITOUS_COUNTRIES=de,at,ch
MOTIS_OSM_REGION=europe/germany
MOTIS_SLOT_MEMORY=16g
MOTIS_SLOT_MEMORY_GB=16
MOTIS_SLOT_CPU=4
MOTIS_TWO_SLOT=true
```

MOTIS is the only runtime that compiles and serves static schedules. Postgres
holds operational source, job, validation, and promotion metadata only; no GTFS
schedule tables are populated.

For sovereign mode, set `TRANSIT_SOURCE=build` and disable the `transit-motis`
integration's `hostedRuntimeFallback` option. Acquisition profile selection alone
is not proof that all outbound access is blocked. Do not configure a Transitous
artifact URL. Preflight rejects sources without an origin URL or declared license. The build writes a redacted `sovereign-source-manifest.json` before acquisition, then records the local archive hash, size, retrieval time, and declared transformations after acquisition; it is included in the candidate integrity manifest.

Route origin downloads through the local feed proxy and enforce the deployment egress allow-list outside the application process. OpenMapX additionally rejects known Transitous/Triptix runtime URLs in generated sovereign configs, but that application check is not a substitute for a host/firewall egress policy.

## Dry-run and capacity gate

The pipeline runs `preflight` after catalog filtering and before any feed/GBFS download. It conservatively estimates compressed feeds, expanded GTFS, MOTIS indexes, OSM, proxy cache, the active dataset, a full candidate, retained rollback generations, and 20% headroom. It blocks on disk, inode, memory, CPU, file-descriptor, scope, feed-count, sovereign OSM, or sovereign-host violations.

`POST /transit/preflight` on the internal Data Manager API returns the same result without downloading. Use the configured service authentication; this is not a public web endpoint. The admin data workflow shows the last estimate and measured free disk. Size estimates remain labeled `conservative-defaults` until historical files exist.

Planet mode additionally requires operator-provided capacity at or above the experimental floor (64 GB RAM, 8 CPUs, 500 GB free disk). These are admission floors, not performance promises.

## Two-slot activation and recovery

Set `MOTIS_TWO_SLOT=true` to use `data/motis/slots/A|B`; new installations should
set it before their first transit sync. That sync creates both empty slots,
imports into the inactive one and promotes it, so after it `slot-state.json`
names that slot as active. Turning it on later moves an existing
`data/motis/live` directory into the active slot.
MOTIS data is built only by transit sync; there is no separate MOTIS build
command. The inactive slot can import for as long as needed. Promotion stops both MOTIS processes, selects the
candidate slot, force-recreates the query-facing service so Docker resolves its
bind mount, and runs the same capability probes through the stable URL. Only
then are slot state and feed-proxy state committed.

Requested source state and active source state are deliberately separate. An
add, disable, re-enable, or sync request starts an asynchronous job and changes
the requested set; the active set changes only after acquisition, validation,
candidate import, and post-activation probes succeed. Failure leaves the prior
live slot and active source set untouched. Catalog sources can be disabled and
re-enabled. Operator sources must declare region, safe name, URL, attribution,
and either an SPDX identifier or license URL.

On a failed restart, post-activation probe, or proxy commit, selection returns to
the previously recorded healthy slot without reimport. On manager restart, the
recorded post-probe state wins over an uncommitted candidate selection. A backup
before an update is optional because the previous healthy slot is retained for
rollback. When policy requires a separate backup, include `slot-state.json`,
candidate manifests, capability snapshots, configs, attribution/license files,
locks, and any approved sidecar database. Test activation and rollback before treating the copy as recoverable.

Recovery drill:

1. Restore manifests/config/data into the inactive slot.
2. Start only the staging service and run functional capability probes.
3. Record expected epoch and manifest hashes.
4. Flip in a disposable environment, probe through the stable URL, then force rollback.
5. Declare the backup usable only when both activation and rollback meet the recorded SLO.

## Pin upgrades

`openmapx transitous bump` and `POST /transit/bump` resolve immutable paired
Transitous/Atlas and GBFS proposals; they never change active pins. In
**Admin → Transit → Catalog pins**, review the paginated source, country, URL,
attribution and licensing diff. Unknown licensing is shown explicitly.

Configure credentials against the proposed pair before validation. Values remain
masked, and existing orphaned keys are preserved. Regional validation requires
credentials only for the selected countries and enabled sources. Planet validation
checks all enabled sources.

**Validate inactive slot** builds the exact proposal through the functional MOTIS
probes, restores the current proxy and stops staging. Validation is valid for at
most 24 hours and binds the source policy, overlay, countries, consumed credentials,
image, slot, epoch and candidate manifest. Changed inputs require new validation.
The previous healthy inactive generation is archived before its slot is reused;
insufficient retention capacity blocks validation. Candidate directories must be
owned by the data-manager and must not be writable by other users.

After validation, acknowledge the exact diff and confirm **Activate validated pair**.
The operation keeps its original target fence through promotion, atomic pair
publication and child settlement. CLI and scheduled bumps cannot activate proposals;
legacy raw-ref approval is closed. A disconnected observer does not cancel work.
Cancellation requests wait for actual effect containment. An unknown outcome keeps
conflicting work blocked; reconnect to the original job instead of submitting a
second attempt or manually replacing its pointers. The original commit records
support recovery after either process restarts.

The actual catalog-worker/agent canary additionally runs the pinned MOTIS image
against disposable PostgreSQL and uniquely named containers:

```bash
OPENMAPX_RUN_DATABASE_TESTS=1 OPENMAPX_CATALOG_LIVE_MOTIS=1 pnpm exec vitest run --project node services/data-manager/__tests__/transitous/catalog-workflow-postgres.test.ts
```

Pre-pull the repository-pinned MOTIS image before enabling this opt-in check. The
test removes only its own containers; Docker registry/ownership I/O is a fixture
bridge, while MOTIS import, health and functional routing use the actual image.

Mutable tags such as `latest` are prohibited. MOTIS currently uses the repository-wide pinned release.

The real-container lifecycle canary is a required MOTIS-upgrade and release
gate. With Docker running and the pinned MOTIS and nginx images available, run
it from the repository root after pulling the test images:

```bash
docker pull ghcr.io/motis-project/motis:2.11.4
docker pull nginx:1.31.8-alpine
OPENMAPX_E9_LIVE_MOTIS=true pnpm exec vitest run pipeline-live-motis
```

The workflow `.github/workflows/e9-live-motis.yml` runs weekly, on demand and
for changes to the MOTIS constants pin. It pre-pulls the images the canary
uses, MOTIS `2.11.4` and nginx `1.31.8-alpine`, which match the MOTIS source pin
in `packages/transitous-core/src/constants.ts`. Keep the pre-pull step, the
canary and the pin aligned when MOTIS moves: a successful pull of an older
image does not qualify the current pin. The canary can skip when its exact MOTIS image is missing. Confirm it actually ran with the intended images, with no prerequisite skip, and record their digests before treating the gate as passed. The canary imports deterministic GTFS fixtures,
queries stops, departures, route details, geometry, platforms, and a local
civil-day timetable, verifies epoch rollover and stale-ID rejection, and proves
a failed candidate preserves the active epoch and source manifest.

## Static-query semantics and optional shapes

Stop timetables use the stop's local civil day, not a UTC day. Route-pattern IDs
returned by the MOTIS adapter are bound to the active dataset epoch and are not
durable external identifiers; clients must reacquire them after promotion. Route
detail and pattern geometry currently use the experimental MOTIS
`/api/experimental/map/route-details` endpoint from the repository-pinned MOTIS
release. Treat a pin change as an API-contract change and run the full canary
before activation.

`MOTIS_ROUTE_SHAPES=missing` optionally asks MOTIS to compute geometry for routes
whose feeds omit shapes. It is off by default because it increases import time,
index size, and RAM use. Measure it in the inactive slot before enabling it for
a production scope; `all` costs more and should be treated as a deliberate
capacity change.

## Planet acceptance gate

Planet stays experimental until a dated benchmark records host specs, pinned inputs, download volume, import wall time, peak RSS/CPU, temporary/final disk, provider counts, first-query latency, probe time, and rollback time for small-region, large-country, and multi-continent fixtures. Production-ready status requires two consecutive full builds and one forced rollback meeting declared dataset-age, build-duration, query-p95, failure-tolerance, rollback, and disk-headroom SLOs.

### Check a local benchmark report

From the repository root, run `pnpm -C services/data-manager exec tsx scripts/qualify-planet.ts /absolute/path/report.json`. This offline command reads a single JSON document with `runs` and `slo` fields. Exit 0 means the supplied measurements meet the criteria, 1 reports blockers and 2 indicates a file or JSON error. It changes no deployment settings.

Use the strict [report schema](https://github.com/OpenMapX/openmapx/blob/main/services/data-manager/src/jobs/transitous/planet-acceptance.ts) and [fixture](https://github.com/OpenMapX/openmapx/blob/main/services/data-manager/__tests__/transitous/planet-acceptance.test.ts) as the field reference. Supply a unique ID, UTC timestamps and a lowercase SHA-256 digest of the pinned inputs for each run. Use `startedAt` and `finishedAt` for the actual build interval, with a matching `buildDurationMs` on completed attempts. Mark an early failure as `outcome: "failed"` with just the ID, input class, pins hash, host and interval. Use `outcome: "completed"` with measurements for a successful build. Record the oldest source timestamp as `datasetAt`. Dataset age is measured at build completion. Set `maximumDatasetAgeMs` alongside the duration, latency, failure and headroom thresholds before benchmarking. Record both rollback duration and the pass or fail outcome whenever a rollback was attempted.

Include every attempt, including failures, and a measured successful rollback for each of the three fixture classes. The two most recently completed planet builds must be distinct and non-overlapping on matching hardware and pins. At least one must exercise rollback. An unsuccessful rollback in either build blocks qualification. Preserve the raw benchmark logs and pin manifests for review. The checker cannot authenticate the measurements, detect omitted attempts or promote an experimental profile.

## Crowdsource decision

Crowdsource sidecars are intentionally absent. The audited Transitous deployment referenced opaque/mutable binaries without an authoritative pinned source/release chain, and the protocol/governance evidence did not establish a license, controller, authentication, abuse/moderation, retention/deletion, consent, or takedown contract. Packaging remains blocked pending a new source and governance review.

Do not accept crowdsource submissions until a new review supplies all missing evidence and security, legal/privacy, and maintainer owners approve it. A future prototype must be isolated, non-root, read-only except for its own database/outbox, egress-allow-listed, rate-limited, consented, moderated, and deletion-tested.
