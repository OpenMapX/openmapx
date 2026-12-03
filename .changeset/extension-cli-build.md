---
"@openmapx/extension-cli": minor
---

Add `openmapx-ext build` to bundle an integration's backend source into
`dist/backend/index.mjs` as a single Node 24 ESM file with
`@openmapx/integration-sdk`, `@openmapx/integration-sdk/*`, `zod`, `zod/*`, and
Node built-ins left external. The command validates `manifest.json` against the
source tree before building, verifies the `setup` export, external imports,
archive size limit, native add-ons, `node --check` syntax, and runtime
dependency declarations, and adds `esbuild` as a runtime dependency of
`@openmapx/extension-cli`.
