---
impacts: [breaking, operator-action]
---

## What changes

Each phone build writes one artifact and a receipt under its commit, platform, build counter, kind and attempt. Mobile verification now requires an explicit receipt. Upload and distribution checks require the trusted receipt hash and enrolled signing identities.

## Who is affected

Maintainers who build, verify or distribute the mobile app need to update release commands and QA reports.

## Required action

Follow the [mobile release guide](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/developer/mobile-release.md). Regenerate both native projects from a clean checkout, build a fresh candidate and retain its receipt hash separately. An old release directory cannot be verified retroactively. Check the delivered package and served association files before claiming verified links.
