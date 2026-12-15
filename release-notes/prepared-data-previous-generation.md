---
impacts: [operator-action]
---

## What changes

`openmapx data export` now accepts a build that `openmapx services build` has linked into its consumers. Before, it refused such output because its files are hardlinked, and it refused every OSRM build because of the linked source extract it leaves out of the bundle. Export still refuses a file that is also linked anywhere other than the consumer targets of the current configuration.

`openmapx data import` keeps the data it replaces as the service's previous generation in `infra/docker/data/.openmapx-previous/<service>/`, instead of deleting it. One generation is kept per service; the next import removes the older one once its own data is in place. The new `openmapx data rollback <service>` checks the kept files against their recorded checksums and runtime images and publishes them again, keeping the replaced data as the previous generation.

Import now refuses a bundle before unpacking it when the data filesystem has less free space than the unpacked bundle plus 64 MiB.

## Who is affected

Operators who move prepared data between instances with `openmapx data export` and `openmapx data import`. MOTIS keeps its previous dataset in its own slots and has no `data rollback`.

## Required action

Plan space on the data filesystem for the kept previous generation, the served data and the unpacked bundle during an import. To reclaim the space of the kept generation, delete `infra/docker/data/.openmapx-previous/<service>/` while no import or rollback runs; this removes the rollback for that service. See [Keep and restore the previous data](https://docs.openmapx.org/install/preparing-data/#keep-and-restore-the-previous-data).
