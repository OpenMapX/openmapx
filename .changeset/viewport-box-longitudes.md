---
"@openmapx/integration-sdk": patch
---

`clampViewportBoundingBox` returns longitudes that already lie within ±180
unchanged. They could differ in the last decimals before.
