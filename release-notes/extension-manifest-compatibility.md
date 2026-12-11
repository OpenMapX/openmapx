---
impacts: [breaking, security, operator-action]
---

## What changes

Community services cannot declare `buildCommand` or `buildImages`. Extensions and their components cannot use built-in ids, fixed extension admin route names, `core`, `openmapx` or the `openmapx-` prefix.

On upgrade or rollback, configuration applies warn and skip undeclared service and integration settings and vault keys, plus configuration and secret rows for missing components with no extension owner. Service vault keys must still be marked as secret unless they are provisioned connection strings or platform consumers’ capability tokens. Skipped values remain stored. Duplicate or malformed rows still fail validation.

An incomplete revocation feed leaves the last readable denials in force.

## Who is affected

Extension authors, operators upgrading or rolling back an installation, and publishers of custom revocation feeds are affected.

## Required action

Before publishing, remove built-in build fields and run `openmapx-ext validate` for the extension and its components. Rename reserved ids and update their references. Feed publishers must include both `removed` and `critical` arrays, using `[]` when empty. Operators can review configuration warnings without deleting retained values.
