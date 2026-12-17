---
impacts: [security]
---

## What changes

The `api`, `web`, `ops-agent` and `docs` images carry Alpine's BusyBox `1.37.0-r33` or later, which fixes the denial-of-service advisory CVE-2026-38754.

## Who is affected

Installations using any of these four images built with an earlier BusyBox.

## Required action

Deploy the updated images, or rebuild them from the updated Dockerfiles. Restarting containers with an older image retains the older BusyBox. No configuration or data migration is required.
