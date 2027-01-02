---
impacts: [breaking, migration, operator-action]
---

## What changes

Hosted providers now require explicit choices. Public demonstration engines and MapTiler are no longer used on their own. The unreleased database baseline has changed. It extends the settings constraint. Local files can supply satellite imagery. Automatic notable places downloads now require an explicit schedule.

## Who is affected

All operators, especially those relying on public search, routing, transit, map tiles, enrichment or the Transitous timetable mirror. A previously working map or search may become unavailable until configured.

## Required action

Use an empty database and fresh storage. There is no in-place upgrade from an earlier development baseline. Back up configuration, protected keys and data before replacing an installation. Inventory active hosts, cached content and workers. Stop old workers and drain API replicas together. Choose local engines or review hosted agreements, contacts and privacy requirements. Review the integrations and the Map settings before admitting traffic. Google Photos previews and Trip.com typeahead are unavailable. For hosted vectors choose OpenFreeMap explicitly. The old Transitous fallback flag has no effect. Choose hostedPrimary only if Transitous should replace local MOTIS. Verify each integration and the independent acquisition permission for the timetable mirror. Refresh clients and remove outdated shared caches. Offline copies cannot be recalled.

Use a compatible build or fix forward after migration. Do not restore an earlier baseline into this installation.
