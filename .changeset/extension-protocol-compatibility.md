---
"@openmapx/extension-contracts": minor
---

`/platform` and the main entry point export `incompatibleRequirements`, which
compares components' declared `platform` and `webPlatform` with both protocol
versions of a host and names each requirement the host does not meet, and
`HOST_PLATFORM_VERSIONS`, this package's two versions. A requirement that is not
`major.minor`, including an empty one, is never met; `webPlatform` is compared
only for a component that ships web code.
