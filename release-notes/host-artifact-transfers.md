---
impacts: [breaking, migration, operator-action]
---

## What changes

Only the host moves prepared data between instances. Admin no longer has **Data → Prepared transfers**, and the Admin API has no `/api/admin/artifact-transfers` routes. The operations agent no longer stages, validates, imports or exports bundles and ignores `infra/docker/artifact-transfer-policy.json`.

The database no longer accepts the job types `artifact.validate`, `artifact.import` and `artifact.export`.

## Who is affected

Operators who uploaded, validated, imported or exported prepared data in Admin, and anyone calling the removed Admin API routes.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Export and import prepared data with the [host commands](https://docs.openmapx.org/install/preparing-data/#building-on-another-host) from the instance directory as its owner: `openmapx data export <service> <bundle>` and `openmapx data import <bundle>`.
