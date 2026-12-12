---
title: Requirements
description: Host tools, deployment boundaries, and capacity planning for OpenMapX.
sidebar_position: 1
---

# Requirements

OpenMapX runs a generated Docker Compose stack from release images. The host
needs Docker and the `openmapx` launcher, which runs the CLI of the release in a
container; it needs no source checkout, Node.js or pnpm. Start with the default
application services and add routing, geocoding, transit, and tile services as
needed. Each engine adds its own data preparation and storage requirements.

Each OpenMapX instance runs exactly one API process against its database; the
generated stack gives every service a fixed container name, so the API cannot be
scaled to several replicas. Parts of the API rely on this. The administrative
job runner and the scheduled tasks of integrations each start a task at most
once at a time, and at start-up they mark the runs the previous process left
unfinished as failed. A second API process on the same database would break
both. A CDN in front of the API can serve cacheable responses such as tiles.

## Software prerequisites

| Software       | Requirement                                                        |
| -------------- | ------------------------------------------------------------------ |
| Docker Engine  | A current supported release with access to the local Docker socket |
| Docker Compose | Compose v2 (`docker compose`)                                      |
| POSIX shell    | `/bin/sh`, which runs the `openmapx` launcher                      |
| `sha256sum`    | Checks the downloaded launcher against the release's `SHA256SUMS`  |
| OpenSSL        | Used in the setup examples to generate random secrets              |

[Getting started](./getting-started.md) installs the launcher and creates the
instance directory with `openmapx init`. The CLI loads `infra/docker/.env`;
Compose reads stack settings only from that file, and the launcher passes none of
your shell's variables into the CLI (see the
[CLI reference](../developer/cli-reference.md)).

Docker helper images provide the OSM conversion and engine build tools. You do
not need to install `osmium` on the host. Streaming artifacts to another host
needs SSH. Diagnostic examples use `curl` and, where shown, `jq`.

### Development checkout

Developing OpenMapX, building its images or writing first-party integrations
needs a source checkout instead of the launcher, with:

| Software | Requirement                                                         |
| -------- | ------------------------------------------------------------------- |
| Node.js  | `>=24.22.2`, as declared in the root `package.json`                 |
| pnpm     | The version in the root `packageManager` field, currently `12.16.1` |
| Git      | Clones the repository                                               |

There the CLI runs as `pnpm openmapx <command>` from the repository root after
`pnpm install --frozen-lockfile`; see
[Development setup](../developer/development-setup.md). A production instance
does not use these.

### Operating system

Use a 64-bit Linux host for the managed deployment. The ops-agent needs a local
Docker socket, the instance's `infra/docker` directory mounted at the same
absolute host path (read-only, with its `state`, `data`, `secrets`, `backups`
and `catalog-pins` directories writable), and Unix file ownership and
permissions. A remote Docker context, Kubernetes, or a split-host deployment is
not the managed Compose workflow described here; the launcher refuses a
`DOCKER_HOST` or `DOCKER_CONTEXT` that names another daemon.

Docker Desktop can be useful for exploration, but check image support for the
host architecture and allocate memory and disk to its Linux VM. Do not assume
that successful local startup establishes production readiness on Linux.

The stack's own containers run as the instance directory's owner: `openmapx
init` writes that account's IDs into `infra/docker/.env` as `UID` and `GID`, and
the launcher runs the CLI as it. Any uid other than root works; `openmapx init`
refuses a directory root owns. The account needs access to the Docker socket,
for example through the `docker` group, and to the registry credentials
directory (`OPENMAPX_DOCKER_CONFIG_DIR`) if private built-in images are used.
Community extensions' images never receive those credentials and must be
publicly pullable.

Only that account may write the instance directory: services mount
configuration files and overrides from it, and `infra/docker/.env` lives in it.
A private group per user, the Debian and Ubuntu default, meets this even with
their umask of `002`. Where the account's group has other members, work with
umask `022`.

The durable host-control keys require non-group-writable authority ancestors,
even when the account has a private group: the instance directory, `infra`,
`infra/docker` and `infra/docker/secrets`. `openmapx init` creates them that
way; if you created or changed them by hand, run
`chmod go-w . infra infra/docker infra/docker/secrets` in the instance directory
before the first render. Existing unsafe control directories are refused rather
than silently repaired.

## Hardware

Size for the services that run together, including temporary build containers.
Container memory limits are ceilings, not measured usage, minimum RAM, or a
promise that an import will fit. A regional extract can still need substantial
memory, depending on its density and the enabled features.

### Baseline: the core app

The default roots are `traefik`, `well-known`, `api`, `web`, `postgis`,
`redis`, and `data-manager`. Their dependencies also select `ops-agent` and
`transitous-runner`. The current memory limits add up to about 18 GiB, principally
because data-manager has an 8 GiB limit and transitous-runner has a 4 GiB limit.
Idle use can be lower. These limits do not establish a tested 4 GiB deployment.

Hosted backends can reduce local engine costs. They still need appropriate
credentials, permitted usage, connectivity, and a review of which requests leave
your infrastructure. See [Cost optimization](../guides/cost-optimization.md).

### Building the images from source

Deployments pull release images and need none of this. Building the API and web
images from a development checkout with `docker build` runs the type-check,
bundle and Next.js build inside Docker, with Node's heap capped at 5632 MiB in
those builder stages. Memory outside the heap comes on top, so give the Docker
daemon at least 8 GiB, and on Docker Desktop raise the VM's memory in its
settings first. With less, the build can run out of memory. Other builds running
at the same time count against the same budget.

### Engine sizing

Current defaults in each service's `service.json`:

| Service or bundle | Container memory ceiling | Capacity considerations                                                                      |
| ----------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| Nominatim         | 64 GiB                   | Initial OSM import, database, flat-node storage, and replication                             |
| regol-server      | 8 GiB                    | One PBF, two retained GOLs, at least 2.5 × PBF free for the next build plus spill space      |
| Overpass          | 32 GiB                   | Converted OSM input, database, and update working space                                      |
| Valhalla          | 16 GiB                   | Routing tiles, elevation, administrative and time-zone data                                  |
| MOTIS             | 16 GiB **per slot**      | Active and candidate imports, rollback generations, feed-proxy cache                         |
| OTP               | 16 GiB runtime           | Separate build helper defaults to a 24 GiB Java heap                                         |
| Photon            | 8 GiB                    | Prebuilt index; parallel refresh needs old and new indexes together                          |
| OSRM              | 8 GiB runtime            | Extract, graph, and preprocessing working files                                              |
| Local AI          | 8 GiB                    | Model files and model-dependent inference memory                                             |
| Elasticsearch     | 4 GiB                    | Pelias also needs its API, Placeholder, PIP, and build workspace                             |
| BRouter           | 2 GiB                    | Selected `.rd5` segments plus a replacement generation                                       |
| TileServer GL     | 2 GiB runtime            | Separate Planetiler build, MBTiles (base map and street detail), glyphs, and temporary files |
| Managed Dawarich  | 8.5 GiB total            | App 4 GiB, worker 2 GiB, database 2 GiB, queue 512 MiB                                       |

[regol-server](../guides/osm-data-queries.md#enabling-regol-server) requires
Linux amd64, a trusted network and local storage. OpenMapX creates its private
index directory as the deployment user. Peak memory usage can exceed the build spill threshold.

Pelias API, Placeholder, PIP, and Martin do not all have fixed manifest memory
limits. Include them in the host budget. See the individual
[guides](../guides/supporting-infrastructure.md) for preparation and diagnostics.

OSRM and OTP preparation refuse `planet` input. MOTIS planet operation is
experimental and requires an explicit profile and capacity confirmation; its
regional 16 GiB slot limit is not a worldwide sizing recommendation. See
[MOTIS operations profiles](../administration/motis-operations-profiles.md).

### Sizing by geographic scale

Choose the smallest region covering the routes and searches you need. Before
starting a large import, allow space for:

- raw downloads and secondary formats, such as Overpass's OSM XML bzip2 input;
- active indexes and complete staged replacements;
- build work directories and retained rollback generations;
- database growth, attachments, logs, and local backups;
- independent off-host backups of state you cannot regenerate.

Use SSD or NVMe storage with Unix permissions. A planet dataset can require
hundreds of gigabytes per engine and much more during preparation. Disk use
changes with upstream datasets and build settings; the repository does not
provide a measured country/continent/planet hardware guarantee.

Start heavy initial imports one at a time. MOTIS refresh is an exception to a
single-engine budget: the active engine and its staging candidate can coexist.
Build helpers can also exceed the runtime container's memory limit.

:::caution[Keep shared data on one filesystem]
Hardlinks work only within one filesystem. Keep the producer and consumer paths
under `infra/docker/data/` on the same filesystem. Hardlinks save duplicate input
bytes; they do not reduce the space required for derived indexes or replacement
builds.
:::

## What the operator must provide

`openmapx init` writes `infra/docker/.env` from the release's `.env.example`,
with `OPENMAPX_HOST_DIR`, `UID`, `GID` and `DOCKER_GID` already set. Configure:

- a public `DOMAIN` and `ACME_EMAIL`, with DNS and inbound TCP 80/443 reaching
  Traefik; publish an AAAA record only if IPv6 works end to end;
- unique `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` values (the render
  generates the API's secrets key);
- explicit `TRANSITOUS_COUNTRIES` or a MOTIS feed allow-list for the default
  regional profile, even if you do not enable a transit engine.

The renderer creates additional files in `infra/docker/secrets/`, including
the passwords of the API's and data-manager's own database roles and each
data-manager caller's token. Protect these
and the deployment configuration separately from ordinary volume backups.
Per-integration provider credentials are usually configured after startup in
the admin panel. An external endpoint being configured does not establish that
its terms permit your workload.

## Where to go next

Follow [Getting started](./getting-started.md) for the first deployment, then
[Managing services](./managing-services.md) and [Preparing data](./preparing-data.md)
for optional engines.
