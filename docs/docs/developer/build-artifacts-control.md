---
title: "Recover interrupted host operations"
description: "Understand which process owns each operation, when to release resources and how to verify portable data bundles."
---

# Recover interrupted host operations

Use this guide when changing service operations in the API, CLI or Data Manager. For an incident on an installation, start with [service management](../install/managing-services.md) or [update recovery](../install/upgrading.md#operations-whose-outcome-is-unknown).

## Who owns the work

| Owner                | Durable record                                     | Decision                                                       |
| -------------------- | -------------------------------------------------- | -------------------------------------------------------------- |
| API                  | Administrative job and `protocol`                  | Which request was accepted, who owns it and which work remains |
| Host CLI             | Execution record and target leases                 | Which typed operation may affect each service                  |
| Configuration writer | Staged generation and applied pointer              | Which configuration has committed                              |
| Data-manager         | Job records and `data_manager.configuration_fence` | Whether data preparation can proceed during maintenance        |
| Update helper        | Handoff and progress records                       | Which recreation steps completed during the update             |

Target leases are one shared record in `infra/docker/state/leases`. The host CLI and Data Manager both open it and claim their targets before changing a service or the data it serves. Data Manager mounts the lease directory for writing and the host configuration directory read-only. It takes leases for its own data jobs on the services it prepares data for, never a release or maintenance lease, and changes only leases it owns.

Keep Docker operations and registry credentials on the host. Bind each operation to its permitted resources. Derive the target set from the actual effects, including dependencies and helper processes. A child's key, deadline, body and target grant must agree with the parent's record.

Test interruption before admission, before the first effect, after commit and before the reply. The [crash tests](https://github.com/OpenMapX/openmapx/tree/main/apps/api/src/services/__tests__/crash-points) describe covered scenarios.

## Configuration changes

Serialize host writes to the same local infrastructure directory. Hold the writer across input reads, staging, activation, follow-up and cleanup. The expected current revision and candidate revision are independent. Compare the former before changes and again at activation. Bind the request payload by digest. Never rebuild a different snapshot under the same key.

The applied pointer rename is the commit point. Preserve `committed` even if `followUp` failed, cleanup failed or cancellation arrived afterward. Report a known `not_committed` reason for conflict, contention or failure. Record missing evidence as unknown.

A maintenance operation prepares its lease and data fence before changes. Commit configuration before applying hardlinks and recreating services. Drain active work before updating. Check the recorded progress before deciding whether a step completed.

## Data-manager admission

Admin submits data operations to Data Manager with the API service token. Keep the operation key, input fingerprint and deadline in the private job checkpoint before sending a request. Recover a lost response by looking up that key. Only an authenticated missing execution lets the API resubmit the same input under that key before the deadline. If another request holds the admission lock, keep the checkpoint and look up the key again. During cancellation, never resubmit. Wait for the execution to appear or for Data Manager to confirm under the admission lock that the key has expired and no execution exists. Check the identity before canceling and wait for a terminal status with a known publication outcome. Inventory reads use the same service connection.

The host selects services and renders configuration. For an Admin sync or the last step of a refresh, Data Manager reads the applied revision, region, hardlink plan and versioned, nonsecret selection facts from the read-only directory `state/data-manager/applied`. The host invalidates the plan before switching generations and replaces it atomically after the switch. A missing plan or changed revision prevents linking. Reapply the configuration on the host if the switch was interrupted. For a selected update, send the original form fields with `preview.update.digest` as `previewDigest` and `preview.update.confirmationToken` as `confirmationToken`. Confirm within 30 minutes. After a lost reply, retry the same request as the same administrator to retrieve the retained job, even after it finishes. A changed plan or an intentional new run requires a fresh preview. Older checkpoints allow observation only. Link and cleanup jobs lease the affected data services before changing files. Cleanup accepts named datasets under the data root. See [Preparing data](../install/preparing-data.md) for the scope of each command.

The host CLI prepares the release fence directly in PostgreSQL under the advisory lock used to admit jobs. An outstanding or unknown publication blocks preparation. A prepared fence blocks new jobs. An exact repeated prepare or settle returns the recorded answer. A different body or settlement outcome must conflict.

One data-manager process at a time runs and settles the data jobs of a database. It holds an advisory lock on its own PostgreSQL connection for as long as it lives. A second process refuses new jobs and settles none until it gets that lock. A process whose connection breaks takes the lock again. If another process was faster, it exits.

A restarted data-manager therefore knows that its old worker is gone and ends the worker's job as failed. It first settles what can outlive the worker: the request at Valhalla, the scripts on the transit runner, the slots MOTIS serves and imports, and the sessions in PostgreSQL. Until each of them has confirmed its end, the job stays open and keeps its targets. The feed proxy gets the routes of the recorded slot back. If the lease of the job was cleared, data-manager changes nothing outside the job while a host command holds one of its targets. The publication of a job that had begun counts as committed because data may have changed. Link plans must therefore be repeatable and confined to their intended data roots.

## Release pins and rollback

Use the release manifest's pinned images as a set. Rendering without a new release preserves the applied pins. Check the state epoch and database migration head before replacing a version. A different epoch requires a fresh installation. A newer applied database migration can make a software rollback unsafe.

`openmapx control rollback` selects a retained generation with a different pinned release digest and renders its release **and configuration** again. It cannot rewind the database. Review [upgrade recovery](../install/upgrading.md) and preserve backups before attempting it.

## Operator exit

Inspect `openmapx control status`, Docker state, the journal and the applied revision. Resolve an operation only when the outcome is known and the writer is gone. A clear can release a stale claim while leaving a data fence prepared. Resolution checks that the fence and maintenance record agree. Data-manager owns settlement of its own work. Follow the [CLI reference](./cli-reference.md#control) for the applicable recovery command.

## Operation keys and the control prune

Keep the original root identity, issuer and deadline on delegated work. Never recycle expired keys. Prune terminal records only when the root expired, every child settled, leases released and no open recovery or privacy case still requires them. A full record store must reject new work before effects. Never delete records by hand to free capacity.

## Bundle contract

Bundles support TileServer GL, OSRM, OTP and Pelias. Version 2 records require source hashes and a SHA-256 over sorted `[path, sizeBytes, sha256]` tuples. A local OSRM generation can still be rolled back if it lacks the [additional metadata for transfer](../install/preparing-data.md).

`validateBuildBundle` takes a readable stream, an empty private staging directory, `ArtifactArchiveLimits`, and an abort signal. It returns the manifest, archive and manifest digests, expanded file bytes and artifact fingerprint only after exact membership and streamed digest verification. It accepts plain tar and gzip by magic, bounds tar/PAX/GNU metadata before payload creation, and rejects links, special files, duplicate/unsafe names, inconsistent sizes and trailing streams. Files are created exclusively through descriptor-anchored parents with 0600/0700 modes. Linux uses `/proc/self/fd`; macOS uses the held descriptor's `/.vol/dev/ino` anchor. Unsupported platforms fail closed.

The defaults are 1 TiB upload, 2 TiB expanded/entry bytes, 4 TiB stage policy, 250,000 entries, 64 MiB manifest, 4,096 path bytes, depth 64, 16 KiB extended headers and expansion ratio 1,000 after 64 MiB. Aggregate stage reservations, free-space/inode preflight, concurrent transfer admission and process memory qualification belong to the transfer store; the archive module does not substitute its byte limits for that store's reservations.

For MOTIS, [configure credentials and sync feeds](../guides/transit-engines.md) on the destination. Keep the private keys and generated proxy configuration out of bundles. Transit sync manages its own slots.

## Database trust

Restore each role's objects under that role. Keep PostGIS in the protected extensions schema and service search paths narrow. Database roles limit the data-manager's access to API data. The API remains more privileged because it owns tables that data-manager uses. See [database roles](../install/configuration.md#database-roles) before changing grants or restore behavior.
