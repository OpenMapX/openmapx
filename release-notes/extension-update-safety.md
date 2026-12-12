---
impacts: [breaking, security, operator-action]
---

## What changes

Extension updates must keep every installed service and integration and come from the original publisher. Inline community entries are bound to their catalog URL.
Stored advisories are applied every five minutes even when scheduled downloads are off.

## Who is affected

Administrators and clients installing community extensions.

## Required action

If a version removes a component, uninstall the extension first, then install the new version. If the publisher changes, restore the original source before updating.
