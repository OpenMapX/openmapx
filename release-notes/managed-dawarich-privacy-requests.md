---
impacts: [breaking, migration, operator-action]
---

## What changes

The OpenMapX privacy archive includes the timeline connection record but leaves managed location history to a separate operator review. The operations agent no longer runs a Ruby collector inside Dawarich. A download leaves the case open for the operator to check the source. Migration `0020` removes the unused pending capture status.

## Who is affected

People downloading their data and operators handling access and portability requests.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

In **Admin → Privacy → Privacy requests**, review the `managed-dawarich` task. Record when no managed account matches. Otherwise verify the account, use Dawarich’s own export and [check the files before secure delivery](https://docs.openmapx.org/administration/data-subject-requests/#operator-held-sources). For an external timeline, contact its operator.
