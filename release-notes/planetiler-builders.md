---
impacts: [operator-action]
---

## What changes

Regional street-detail-only builds now use Planetiler Rust by default. Local basemap builds and planet extracts use Java Planetiler 0.11.2. The CLI selects one image for the whole build.

## Who is affected

Operators who build local vector tiles or street detail with TileServer GL.

## Required action

Allow the build host to pull the selected image from GHCR. To choose a specific builder, set `PLANETILER_ENGINE=java` or `PLANETILER_ENGINE=rust` in `infra/docker/.env` before building. Java heap settings apply only to Java. Allow extra space for Rust’s full supporting datasets when building a basemap.
