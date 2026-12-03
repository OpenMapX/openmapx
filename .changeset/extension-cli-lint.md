---
"@openmapx/extension-cli": minor
---

Add `openmapx-ext lint` to check extension backend source graphs for provider HTTP policy and direct cache-write violations (with optional `openmapx-lint.json` exceptions), and to warn about deprecated `@openmapx/integration-sdk` and `@openmapx/web-sdk` exports and members from installed SDK API reports (`--strict` turns deprecation warnings into errors). Also print export-level deprecation warnings after a successful `openmapx-ext build`.
