---
impacts: [breaking, security]
---

## What changes

Extension lint now reports indexed access to global fetch and direct imports of HTTP clients in backend code. Web-only JSX and TSX projects receive SDK deprecation checks and a notice about the limited scope.

## Who is affected

Extension authors who run `openmapx-ext lint` may see new failures, including deprecated JSX usage under `--strict`.

## Required action

Use the host HTTP client for affected requests and replace deprecated SDK calls before running strict lint. Installed extensions require no operator action.
