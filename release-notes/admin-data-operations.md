---
impacts: [breaking, operator-action]
---

## What changes

Admin sends data jobs and inventory requests directly to Data Manager. The operations agent no longer accepts data operations. **Refresh source data** downloads OSM, transit data and map glyphs and syncs hardlinks. Prepared service builds and configuration rendering run on the host. Cleanup in Admin only removes known datasets and their consumer copies.

## Who is affected

Operators who use Admin to manage local data or run custom service deployments.

## Required action

Finish active data jobs before upgrading. Update the API, Data Manager and operations agent together. Render the service configuration on the host and recreate Data Manager with the read-only applied plan mount and the configured region and country allow-lists. Use `openmapx data update` on the host for a refresh that includes prepared service builds.
