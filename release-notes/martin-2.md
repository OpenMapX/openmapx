---
impacts: [breaking, security, operator-action]
---

## What changes

The Martin tile server moves from 1.16 to 2.1. This fixes [GHSA-fqq6-m93g-6cm3](https://github.com/maplibre/martin/security/advisories/GHSA-fqq6-m93g-6cm3), which let requests for empty tiles grow its cache without a limit. Martin now runs as an unprivileged user and also describes its published tile sources as an OGC API under `/martin/ogc`. OpenMapX's own tile address stays the same.

## Who is affected

Installations that run Martin on an x86 processor without AVX2, or that replace its configuration with an override under `infra/docker/overrides/services/martin/config/martin.yaml`.

## Required action

- On an x86 server, check that `grep -c avx2 /proc/cpuinfo` prints a number above zero. Without AVX2, Martin cannot start. Remove `martin` from the selection before updating. Live traffic flow is then unavailable.
- Compare an override with the release's configuration and Martin's [migration guide](https://maplibre.org/martin/migration-guide/). The file must be readable by others (`chmod 644`), or Martin cannot open it. Martin ignores `DATABASE_URL`, so the connection must come from `$MARTIN_DATABASE_URL`.
