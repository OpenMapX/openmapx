---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": minor
---

Each data type a service manifest names in `consumes` is now a grant,
`platform-data:<type>` (for example `platform-data:osm-pbf`), which an
administrator approves when installing the extension. `describeGrants`,
`deriveGrants` and `missingGrants` report it with the kind `platform-data` and
the risk `elevated`.

A community service manifest is now refused when it

- consumes `motis-feed-proxy-config`, which holds provider credentials
  (`platform_only_data_type`), or
- declares `produces` (`community_produces_forbidden`).

`PLATFORM_ONLY_DATA_TYPES` in `@openmapx/extension-contracts/capabilities`
lists the data types reserved for built-in services.

To update: remove `produces` from a community service, keep its data in
`volumes` and offer it to other services over a network. Name the new grants in
the extension's documentation so an administrator expects them in the review.
