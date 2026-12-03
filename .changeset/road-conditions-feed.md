---
"@openmapx/extension-contracts": minor
---

`road-conditions-feed` is a well-known capability. A service that provides it
offers live speeds and closures, which OpenMapX's data-manager reads from it.

Nothing needs updating: a service manifest may now list the capability in
`provides` without a vendor prefix, and an extension's `config[]` entry may
target it to hand data-manager the feed's token.
