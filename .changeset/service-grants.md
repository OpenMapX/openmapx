---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": minor
---

A community service manifest may now ask for host networking, privileged mode,
devices, any added capability and a logging driver, as well as everything in
`requests`; each becomes a grant an administrator approves when installing the
extension, instead of a validation error. `describeGrants`, `deriveGrants`,
`missingGrants` and `hostPathProblems` in `@openmapx/extension-contracts/service`
name these grants with ids such as `privileged`, `capability:NET_ADMIN` or
`host-path:/srv/media:ro`. Still refused whatever is approved: `bindMounts`
(request host directories with `requests.hostPaths`), a host path that is, lies
inside or contains the Docker socket, `/run`, `/var/run`, `/var/lib/docker`,
`/var/lib/containerd`, `/root/.docker`, `/etc/docker`, `/proc`, `/sys` or `/dev`
or a `.docker` directory (`host_authority_path`), a device path that is not
normalized, and host networking together with `requests.platformServices`,
`requests.reachableByPlatform` or `requests.peerServices`.

To update: validation alone no longer refuses host privileges. A host that runs
community services must compare `missingGrants(manifest, approved)` with the
grants its administrator approved, and run a service only when that list is
empty.

`openmapx-ext validate <file> --kind service` prints
`Grants an admin must approve: <ids>` (or `none`) for a valid manifest.
