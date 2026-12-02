---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": minor
---

The service manifest no longer has `communityNetworkAccess`; a manifest that
still declares it fails validation as an unknown key, whatever its provenance.
A community service reaches platform services through the grants
`platform-service:<id>`, `reachable-by-platform` and `peer-services`
instead. A `requests.hostPaths[].target` must now be a normalized absolute path
without `:`, `//` or a trailing `/`.

To update: remove `communityNetworkAccess` from every manifest, and request
`requests.platformServices`, `requests.reachableByPlatform` or
`requests.peerServices` in the community service that needs the connection.
