---
"@openmapx/extension-cli": patch
---

Bundle the core contracts, integration framework and extension contracts that
let the API serve an installed integration's browser files: the integration
metadata gains `files` (a content digest, the web entry and the message
locales), the integrations response gains `safeMode`, and the contracts gain
`checkIntegrationMessages`. Packaging and validation of extension artifacts are
unchanged; artifacts with frontend code or frontend declarations are still
refused.
