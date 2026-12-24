---
"@openmapx/extension-cli": patch
---

Expect MapLibre GL JS 6.23.1, the version the web app now provides. When a project does not install `maplibre-gl` itself, `openmapx-ext build` warns about a dependency that brings an older or incompatible copy. It compared with 6.22.0 before.
