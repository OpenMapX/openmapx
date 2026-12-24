---
title: Check regional coverage
description: Find out why a place, departure or live reading is missing and how recent the available data is.
---

# Check regional coverage

Open **Admin → Data → Coverage & freshness** (`/admin/data/coverage`) and select the affected region. Choose a cell for addresses, places, transit, charging, parking, fuel, cameras or traffic. Open the source and check the reason beside the capability. The report reads existing observations without running a provider test.

| State       | What to check                                                                                                              |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| Operational | Try the exact place, route or service date. A regional result cannot guarantee coverage at every point.                    |
| Limited     | Look for partial geographic overlap, stale data or degraded service.                                                       |
| Unavailable | Check whether the provider is enabled, in scope, allowed by policy and within its validity period.                         |
| Unknown     | Look for missing observations, inaccessible services or an unverified relationship between the source and the active data. |

On a phone, choose **Only gaps and unknowns** to hide operational domains. The fraction beside each domain shows how many operations have usable evidence. A complete collection can still include gaps.

Use **Needs attention** to narrow the source list. Review capability blockers separately. A successful response with no matching records is a valid result.

## Check the time and place

**Last attempt** can describe a failed refresh. **Last published** identifies the active version. **Last successful check** shows when that version was verified. **Upstream data as of** can be much older than any of these. Collection time is when OpenMapX assembled the report. Times use the browser's time zone.

Compare the region with the source's extract or published bounds. A provider's declared worldwide coverage or an overlapping bounding box cannot confirm local availability. If the report refreshes while you inspect it, check the selected version again. Reports expire after about 30 seconds.

## Investigate a gap

- **Search**. Check [the published index](../install/preparing-data.md#search-index-and-overture-places) and its active region. An Overture import and the matching of places to OpenStreetMap have separate timestamps.
- **Transit**. Check the [active MOTIS dataset](./motis-operations-profiles.md), timetable validity on the date of travel and live updates separately.
- **Charging, parking, fuel and cameras**. Check that the supplying extension or provider is installed, enabled and publishing in your region. A station listing can remain available while occupancy or prices are stale.
- **Traffic**. Flow, road conditions and [application to the routing graph](./monitoring.md#the-applied-set) have separate checks. A stored record of an earlier graph update cannot establish which closures a running router uses.

Follow the source link to [Integrations](./integrations-administration.md) or the relevant data job, then check a new report after the change.

## Usage rights and provenance

The usage selector lets you inspect commercial use, source redistribution and derived-data redistribution. It leaves the running policy unchanged. Open the source for terms, attribution and restrictions. For **Review required** or **Conditions apply**, check the provider's actual terms before using or redistributing the data.
