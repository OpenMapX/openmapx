---
impacts: [breaking, security, operator-action]
---

## What changes

Extension updates must keep every installed service and integration and come from the original publisher. A trust level change counts as a publisher change. Inline community entries are bound to their catalog URL. The default catalog keeps one publisher across latest, pinned and fallback reads.
Adding a recipient for an existing secret requires fresh confirmation. The refusal names the affected setting keys.
Updating a disabled extension loads its compatible integrations unless safe mode is active.
Purge and rollback can remove extension volumes whose names end in a built-in volume name.
Catalog search ignores malformed optional search fields.
Stored advisories are applied every five minutes even when scheduled downloads are off.

## Who is affected

Administrators and clients installing community extensions.

## Required action

Check the destination fields and capabilities of existing secrets before confirming an update. If a version removes a component, uninstall the extension first, then install the new version. If the publisher changes, restore the original source before updating.
