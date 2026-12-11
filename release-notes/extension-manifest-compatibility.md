---
impacts: [breaking, security, operator-action]
---

## What changes

Community services cannot declare `buildCommand` or `buildImages`. Extensions and their components cannot use built-in ids, fixed extension admin route names, `core`, `openmapx` or the `openmapx-` prefix.

Configuration applies ignore undeclared stored keys and unowned service rows with a warning. Stored values remain available after rollback. An incomplete revocation feed leaves the last readable denials in force.

## Who is affected

Extension authors, operators upgrading or rolling back an installation, and publishers of custom revocation feeds are affected.

## Required action

Before publishing, remove built-in build fields and run `openmapx-ext validate` for the extension and its components. Rename reserved ids and update their references. Feed publishers must include both `removed` and `critical` arrays, using `[]` when empty. Operators can review configuration warnings without deleting retained values.
