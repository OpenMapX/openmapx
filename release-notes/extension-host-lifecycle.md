---
impacts: [breaking, migration, operator-action]
---

## What changes

Extension lifecycle commands run on the host. An update cannot change whether an existing setting key is generated or who manages it. Any service or platform capability target makes a key host-managed, including mixed targets. Admin manages integration-only keys.

## Who is affected

Operators of installations with existing extension files or database rows and authors of extensions that change how a setting is managed.

## Required action

Rebuild existing instances and reinstall extensions with `openmapx ext install`. There is no migration from installations without host records. Use `openmapx ext settings` for host-managed values. Removal keeps data. Use `openmapx ext purge` separately to delete it. Recover by extension ID with `openmapx ext recover`.

Extension authors must introduce a new key to switch generation on or off or to change the owner. If you need the old value, read both keys in a transition release.
