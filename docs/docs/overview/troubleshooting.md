---
title: Troubleshooting and help
sidebar_label: Troubleshooting
description: Resolve common map problems and collect useful information for a support request.
---

# Troubleshooting and help

If you use someone else's map, ask its operator about account access, regional coverage and disabled features. Include a public example that shows the problem.

## The instance is down

If Admin opens, check **System → Health**. Otherwise, run these commands as the deployment account in the instance directory.

```bash
openmapx services status
openmapx check
openmapx system diagnostics --offline
```

Check failed services and free space in the [health report](../administration/monitoring.md#health-page-and-the-report). If an update stopped, [inspect it before restarting services](../install/upgrading.md). If an extension prevents startup, use [safe mode](../administration/safe-mode.md). For a lost host, [rebuild from a backup](../administration/rebuild-instance.md).

### First installation failed

Keep the existing `.env`, secrets, state and volumes. Check `openmapx compose release --status`. On a fresh host with no pinned release, correct the reported input or registry error and repeat the [release selection](../install/getting-started.md). If a known port conflict prevented startup, resolve the conflict and retry the failed start in place.

Data Manager waits for the API to migrate the database. Check `openmapx services logs api --tail 100` and `openmapx services logs data-manager --tail 100` for missing secrets or database errors before retrying. After a timeout, run `openmapx control status` and [check any operation with an unknown outcome](../install/upgrading.md#operations-whose-outcome-is-unknown).

## Search returns no results

Try coordinates or a nearby larger place to check whether the problem is limited to one query. Name and address search needs a configured geocoder. A working map does not establish that a geocoder is available, and provider coverage varies.

See [Search](../features/search.md). Instance operators can check [integration status and configuration](../administration/integrations-administration.md) and the [geocoder guide](../guides/geocoders.md).

## No route or transit journey is available

Check the start, destination, travel mode, and departure date. Try a shorter journey inside the provider's coverage. A map can display roads or stops that the selected routing or transit provider cannot use.

Scheduled departures and live predictions are different. A missing prediction does not mean a service is cancelled. See [Directions](../features/directions.md), [Public transit](../features/public-transit.md), and the operator's [coverage and freshness guide](../administration/coverage-freshness.md).

## A layer is empty

Check its legend and coverage, then try another map position or zoom level. Some layers appear only at suitable zooms or where their provider has data. Operators can check the integration's health and credentials in the admin panel. See [Map layers](../features/map-layers.md).

## Location or voice controls do not work

Check the browser's location or microphone permission for the instance. Device settings can also block access. Browser support and a secure connection affect which controls are available. You can enter a start location and type a search without granting either permission.

Voice input may use the browser vendor's speech service. Review the [search privacy notes](../features/search.md) before enabling it.

## Downloaded maps are unavailable offline

While online, open **Offline maps** in the main menu and check each area's status. Preparation and download must finish before an area is ready. The area must cover the place and zoom levels you need.

A browser opens OpenMapX without a connection only if it has a downloaded area. If it has one and still does not open, open **Offline maps** with a connection and check that the browser could save its copy of the app. See [Browser storage](../features/offline-maps.md#browser-storage).

Downloads belong to the current browser and device. Clearing site data can remove them, along with other local data such as signed-out vehicles and reporting keys. Check [Offline maps](../features/offline-maps.md) for supported storage and route continuation before deleting or downloading an area again.

## An account connection stops working

For missing verification mail or a second-factor prompt, check [sign-in and recovery](../features/accounts-and-privacy.md#manage-sign-in-and-recovery). Ask the instance operator for [account recovery](../administration/users-and-access.md) if you cannot sign in.

For Dawarich, follow the error-specific steps in [Personal timeline](../features/personal-timeline.md#errors-and-recovery). An unavailable managed instance usually needs operator recovery; repeatedly replacing the API key will not repair it.

For reviews, keep a backup of your signing key before changing its protection or clearing browser data. Read [Reviews](../features/reviews.md) for the limits of key recovery.

## Ask for help or report a bug

Use [GitHub Discussions](https://github.com/OpenMapX/openmapx/discussions) for usage and configuration questions. Use the [issue forms](https://github.com/OpenMapX/openmapx/issues/new/choose) for a reproducible problem or feature request. Include:

- The instance URL and, if known, its version or commit.
- The browser, operating system, and device type.
- Steps to reproduce, the expected result, and the actual result.
- The affected place, region, travel mode, or layer, using public or synthetic examples where possible.
- Relevant error messages.

If a support request needs a report, use **System → Health → Create report**, then **Download**. Check the report for credentials, cookies, private links and locations before sharing it. Filters can miss sensitive log text. Report vulnerabilities through the [private disclosure process](https://github.com/OpenMapX/openmapx/security/policy).
