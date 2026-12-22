---
impacts: [breaking, migration, operator-action]
---

## What changes

Provider selection now requires explicit choices. Public demonstration engines, automatic MapTiler proxying and unapproved external basemaps stop. New installations exclude non-commercial and unclear sources by default. The unreleased database baseline has changed. It records restrictive defaults and extends the settings constraint. Local files can supply satellite imagery. Automatic notable places downloads now require an explicit schedule.

## Who is affected

All operators, especially those relying on public search, routing, transit, map tiles, enrichment or the Transitous timetable mirror. A previously working map or search may become unavailable until configured.

## Required action

Use an empty database and fresh storage. There is no in-place upgrade from an earlier development baseline. Back up configuration, protected keys and data before replacing an installation. Inventory active hosts, cached content and workers. Stop old workers and drain API replicas together. Choose local engines or review hosted agreements, contacts and privacy requirements. Review Data use and Map settings before admitting traffic. Save provider settings first and approve the current account under Approved source IDs. Environment overrides require the review codes from this screen. Plain IDs and imported approvals do not grant access. Check the Photos and Reviews orders. An empty order disables lookup. Google Photos previews, Trip.com typeahead and unverified photo redirects are unavailable. For hosted vectors approve OpenFreeMap explicitly. The old Transitous fallback flag grants no access. Choose hostedPrimary only if Transitous should replace local MOTIS. Review cloud search and weather approvals. MET Norway and free Open-Meteo operations are suspended. Verify each integration and the independent acquisition permission for the timetable mirror. Refresh clients and remove outdated shared caches. Offline copies cannot be recalled.

Use a compatible build or fix forward after migration. Older binaries ignore these restrictions. Do not restore an earlier baseline into this installation.
