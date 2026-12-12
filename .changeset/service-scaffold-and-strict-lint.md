---
"@openmapx/extension-cli": patch
---

Leave database schema ownership out of generated services so valid service IDs cannot produce reserved schema names. Add `ownsSchema` explicitly when your service manages a schema.

Fail `openmapx-ext lint --strict` if an installed SDK lacks its API report. Ordinary lint and build still warn, and uninstalled SDKs remain optional.
