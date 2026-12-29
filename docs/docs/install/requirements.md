---
title: Server requirements
description: Check Docker access, DNS, storage and memory before choosing a host or adding a local engine.
---

# Server requirements

Use one 64-bit Linux x86 host with a local Docker Engine and the Compose plugin. You need a POSIX shell and standard Unix utilities. The [install guide](./getting-started.md) uses `sudo`, OpenSSL and curl, plus `sha256sum` for named releases. The launcher runs the CLI inside a container. You only need Node.js and pnpm for a [development checkout](../developer/development-setup.md).

## Host access

Run these checks as the non-root account that will own the deployment.

```bash
docker version
docker compose version
stat -c '%g' /var/run/docker.sock
```

You should see a Docker server version, a Compose version and the socket's numeric group ID. The launcher refuses remote Docker contexts. Use only a trusted account with Docker access. Anyone with control of the Docker daemon can change the host.

- Run one stack per Docker daemon because container names are fixed. Use one primary API process per database to own scheduled work, admin jobs and recovery.
- Choose a private, absolute directory with a simple path such as `/srv/openmapx`. Avoid whitespace and shell punctuation. The launcher mounts the instance at the same path inside its container, so avoid system directories, `/app` and `/home/node`.
- Only the deployment account should be able to write the directory. `openmapx init` refuses root ownership and sets `UID` and `GID` in `infra/docker/.env`. If you created the layout by hand, check ownership and run `chmod go-w . infra infra/docker infra/docker/secrets` from the instance directory before rendering. These directories protect the keys used to authorize host operations.

<details>
<summary>Additional API processes</summary>

Set `OPENMAPX_API_SERVE_ONLY=1` on each additional process. The primary runs all jobs and supplies live job progress. Send `/api/shares/` requests to the primary so [arrival links](../features/directions.md#share-your-arrival) work. Rate limits and integration reloads apply to each process separately.

</details>

## Network

Point a domain at this host. For a public installation, allow incoming TCP 80 for certificate validation and 443 for HTTPS, plus optional UDP 443 for HTTP/3. If you publish an IPv6 address, test routing, forwarding and firewall rules over IPv6 as well as IPv4. For an existing web server, [configure an external proxy](./managing-services.md#behind-an-existing-reverse-proxy).

Allow outbound access to container registries and to the [data providers you choose](../guides/integration-directory.mdx). Providers may require accounts, attribution, API keys or a paid plan. Use publicly accessible OpenMapX images for the launcher. It does not inherit your Docker login. Community images must be publicly pullable.

### Private access

For a VPN-only map, allow traffic to the map from the VPN subnet at the upstream firewall. Block other inbound traffic to TCP 80, TCP 443 **and UDP 443** on IPv4 and IPv6. Bundled Traefik publishes the UDP port for HTTP/3. Check that the host's public address cannot bypass your rules.

Blocking public access to port 80 also blocks Traefik's HTTP certificate challenge. Use [an existing proxy](./managing-services.md#behind-an-existing-reverse-proxy) with a certificate your devices trust, for example one validated through DNS. Keep the origin private and test both the map and `/api/status` from outside the VPN.

## Hardware

The default stack serves the application without a local routing engine, geocoder, tile server or transit planner. Data Manager has an 8 GiB limit. With the optional 4 GiB Transitous runner, the limits for the default services plus the runner total about 18 GiB, before counting MOTIS itself. Those limits are ceilings. Idle usage can be lower, and the repository provides no measured minimum RAM for a given workload.

Use local SSD or NVMe storage with Unix permissions. The filesystems holding instance state and backups must support hard links so that only one writer can acquire a lock. Allow space for the database, attachments, logs and backups. For local processing, budget for raw downloads, converted formats, the active index, a complete replacement, temporary build files and retained rollback copies. Keep `infra/docker/data/` on one filesystem so producers and consumers can share files through hardlinks.

### Engine sizing

Choose the smallest region covering the routes and searches you need. Start large imports one at a time. Individual build helpers can exceed the running service's limit.

| Service or bundle | Container memory ceiling | Capacity considerations                                                                      |
| ----------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| Nominatim         | 64 GiB                   | Initial OSM import, database, flat-node storage, and replication                             |
| regol-server      | 8 GiB                    | One PBF, two retained GOLs, at least 2.5 × PBF free for the next build plus spill space      |
| geors             | 6 GiB                    | [geors](../guides/geocoders.md#geors) shares the PBF and needs its own indexes               |
| Overpass          | 32 GiB                   | Converted OSM input, database, and update working space                                      |
| Valhalla          | 16 GiB                   | Routing tiles, elevation, administrative and time-zone data                                  |
| MOTIS             | 16 GiB **per slot**      | Two slots, temporary build files, catalog rollback copies and feed-proxy cache               |
| OTP               | 16 GiB runtime           | Separate build helper defaults to a 24 GiB Java heap                                         |
| Photon            | 8 GiB                    | Prebuilt index and room for both copies during parallel refresh                              |
| OSRM              | 8 GiB runtime            | Extract, graph, and preprocessing working files                                              |
| Local AI          | 8 GiB                    | Model files and model-dependent inference memory                                             |
| Elasticsearch     | 4 GiB                    | Pelias also needs its API, Placeholder, PIP, and build workspace                             |
| Tachyon           | 2 GiB runtime            | Allow 40 GB on SSD for worldwide indexes and updates. Local builds need extra space.         |
| BRouter           | 2 GiB                    | Selected `.rd5` segments plus a replacement generation                                       |
| TileServer GL     | 2 GiB runtime            | Separate Planetiler build, MBTiles (base map and street detail), glyphs, and temporary files |
| Managed Dawarich  | 8.5 GiB total            | App 4 GiB, worker 2 GiB, database 2 GiB, queue 512 MiB                                       |

Some supporting services, including Martin and parts of Pelias, have no fixed memory ceiling. Include these in your budget. For [regol](../guides/osm-data-queries.md#enabling-regol-server), reserve local space for a replacement index and spills.

OSRM and OTP refuse planet builds. [MOTIS planet mode](../administration/motis-operations-profiles.md) is experimental and needs explicit capacity approval. Both MOTIS slots can run during a refresh. Measure a representative regional import before committing to a larger one.

[Install OpenMapX](./getting-started.md) with the default services first, then [prepare local data](./preparing-data.md) if needed.
