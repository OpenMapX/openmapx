---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": patch
---

Reserve `redis-control` for the built-in Valkey coordination service. Extension authors should use a publisher-prefixed ID for their own components. The CLI reports collisions during validation.
