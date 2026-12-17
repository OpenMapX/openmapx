---
title: "Recover interrupted host operations"
description: "Understand which process owns each operation, when to release resources and how to verify portable data bundles."
---

# Recover interrupted host operations

Use this guide when changing service operations in the API, CLI, operations agent or data-manager. For an incident on an installation, start with [service management](../install/managing-services.md) or [update recovery](../install/upgrading.md#operations-whose-outcome-is-unknown).

## Who owns the work

| Owner                | Durable record                                     | Decision                                                       |
| -------------------- | -------------------------------------------------- | -------------------------------------------------------------- |
| API                  | Administrative job and `protocol`                  | Which request was accepted, who owns it and which work remains |
| Operations agent     | Journal, execution record and target leases        | Which typed operation may affect each service                  |
| Configuration writer | Staged generation and applied pointer              | Which configuration has committed                              |
| Data-manager         | Job records and `data_manager.configuration_fence` | Whether data preparation can proceed during maintenance        |
| Update helper        | Handoff and progress records                       | Which recreation steps completed while replacing the agent     |

Target leases are one shared record in `infra/docker/state/leases`. The host CLI, the agent and data-manager each open it and claim their targets before changing a service or the data it serves. Data Manager mounts the lease directory for writing and the host configuration directory read-only. It takes leases for its own data jobs on the services it prepares data for, never a release or maintenance lease, and changes only leases it owns.

Keep Docker operations and registry credentials in the agent. Authenticate requests by role and bind each operation to its permitted resources. Derive the target set from the actual effects, including dependencies and helper processes. A child's key, deadline, body and target grant must agree with the parent's record.

## Agent operations

1. Authenticate and validate the request. Reuse an existing operation only for the same key and body. Reject a conflicting body or expired key.
2. Acquire the required leases and persist the journal and execution record before starting work. Persist the attempt before the first host effect.
3. Observe the existing operation after a lost reply. A failed transport cannot prove that the effect never happened. Never dispatch a recorded host effect again on startup.
4. Release targets only after every attempted child has a known terminal outcome. Keep unresolved leases and fences until recovery determines the result.

### Agent job states

`OpsJobState` in `@openmapx/core/ops/contract`, journaled by `apps/ops-agent`. Terminal states carry `errorClass` when they are not `succeeded`.

| From                                       | Event                                                       | To                                                              |
| ------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------- |
| (none)                                     | Operation admitted and journaled                            | `queued`                                                        |
| (none)                                     | Admission planning refuses it before any lease              | `failed` with the refusal's `errorClass`; nothing ran           |
| `queued`                                   | Worker starts                                               | `running`                                                       |
| `running`                                  | Typed result                                                | `succeeded`                                                     |
| `running`                                  | Classified failure                                          | `failed` with its `errorClass`                                  |
| `queued`, `running`                        | Cancellation request or deadline while the worker is active | `termination_pending`                                           |
| `termination_pending`                      | Deadline passed and the worker stopped                      | `timed_out` (`errorClass: timeout`)                             |
| `termination_pending`                      | Cancellation completed                                      | `failed` (`errorClass: runtime`)                                |
| `termination_pending`                      | A fixed leaf handler had already committed its host call    | `succeeded`                                                     |
| `queued`, `running`, `termination_pending` | Agent restart finds the entry unfinished                    | `failed` (`errorClass: recovery_required`); never re-dispatched |
| Any non-terminal                           | Recovery forced while the worker is active                  | `termination_pending`, then `failed` (`recovery_required`)      |

A restart marks unfinished agent work interrupted. A successful child can still have committed despite a later cancellation or cleanup failure. Test interruption before admission, before the first effect, after commit and before the reply. The [crash tests](https://github.com/OpenMapX/openmapx/tree/main/apps/api/src/services/__tests__/crash-points) describe covered scenarios.

## Configuration changes

The API prepares an immutable candidate under `admin_job.protocol.candidate`. Preserve these phases during recovery.

| Phase                | Recovery rule                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `candidate_prepared` | Recheck the retained candidate, source fingerprint and ownership before saving desired rows. Abandon canceled or invalid work.               |
| `rows_saved`         | Desired rows and their versions committed together. Continue with the original operation identity. Hold unknown outcomes for reconciliation. |
| `generation_applied` | Observe the actual commit result, complete outstanding follow-up work and retire the candidate.                                              |

Serialize CLI and agent writes to the same local infrastructure directory. Hold the writer across input reads, staging, activation, follow-up and cleanup. The expected current revision and candidate revision are independent. Compare the former before changes and again at activation. Bind the request payload by digest. Never rebuild a different snapshot under the same key.

The applied pointer rename is the commit point. Preserve `committed` even if `followUp` failed, cleanup failed or cancellation arrived afterward. Report a known `not_committed` reason for conflict, contention or failure. Record missing evidence as unknown.

A maintenance operation prepares its lease and data fence before changes. Commit configuration before applying hardlinks and recreating services. For release updates, drain active work before self-replacement and recreate the agent last. The restarted agent must observe the helper's recorded progress before deciding whether a step completed.

## Data-manager admission

Admin submits data operations to Data Manager with the API service token. Keep the operation key, input fingerprint and deadline in the private job checkpoint before sending a request. Recover a lost response by looking up that key. Only an authenticated missing execution lets the API resubmit the same input under that key before the deadline. If another request holds the admission lock, keep the checkpoint and look up the key again. During cancellation, never resubmit. Wait for the execution to appear or for Data Manager to confirm under the admission lock that the key has expired and no execution exists. Check the identity before canceling and wait for a terminal status with a known publication outcome. Inventory reads use the same service connection.

The host selects services and renders configuration. For an Admin sync or the last step of a refresh, Data Manager reads only the applied revision, region and hardlink plan from the read-only directory `state/data-manager/applied`. The host invalidates the plan before switching generations and replaces it atomically after the switch. A missing plan or changed revision prevents linking. Reapply the configuration on the host if the switch was interrupted. Link and cleanup jobs lease the affected data services before changing files. Cleanup accepts named datasets under the data root. See [Preparing data](../install/preparing-data.md) for the scope of each command.

Fence preparation shares the advisory lock used to admit jobs. An outstanding or unknown publication blocks preparation. A prepared fence blocks new jobs. An exact repeated prepare or settle returns the recorded answer. A different body or settlement outcome must conflict.

A restarted data-manager can determine that its own old in-process worker is gone. It still checks agent work before settling the job. A partially written publication can count as committed because data may have changed. Link plans must therefore be repeatable and confined to their intended data roots.

## Release pins and rollback

Use the release manifest's pinned images as a set. Rendering without a new release preserves the applied pins. Check the state epoch and database migration head before replacing a version. A different epoch requires a fresh installation. A newer applied database migration can make a software rollback unsafe.

`openmapx control rollback` selects a retained generation with a different pinned release digest and renders its release **and configuration** again. It cannot rewind the database. Review [upgrade recovery](../install/upgrading.md) and preserve backups before attempting it.

## Operator exit

Inspect `openmapx control status`, Docker state, the journal and the applied revision. Resolve an operation only when the outcome is known and the writer is gone. A clear can release a stale claim while leaving a data fence prepared. Resolution checks that the fence and maintenance record agree. Data-manager owns settlement of its own work. Follow the [CLI reference](./cli-reference.md#control) for the applicable recovery command.

## Operation keys and the control prune

Keep the original root identity, issuer and deadline on delegated work. Never recycle expired keys. Prune terminal records only when the root expired, every child settled, leases released and no open recovery or privacy case still requires them. A full record store must reject new work before effects. Never delete records by hand to free capacity.

## Bundle contract

The five portable layouts are tileserver, OSRM, OTP, Pelias and MOTIS. Other services must use their database or service-specific backup workflow. Safe version 1 records remain readable, including optional `sourcePbf` metadata. Version 2 adds source hashes and a SHA-256 over sorted `[path, sizeBytes, sha256]` tuples. Historical version 1 records do not acquire invented source hashes.

`validateBuildBundle` takes a readable stream, an empty private staging directory, `ArtifactArchiveLimits`, and an abort signal. It returns the manifest, archive and manifest digests, expanded file bytes and artifact fingerprint only after exact membership and streamed digest verification. It accepts plain tar and gzip by magic, bounds tar/PAX/GNU metadata before payload creation, and rejects links, special files, duplicate/unsafe names, inconsistent sizes and trailing streams. Files are created exclusively through descriptor-anchored parents with 0600/0700 modes. Linux uses `/proc/self/fd`; macOS uses the held descriptor's `/.vol/dev/ino` anchor. Unsupported platforms fail closed.

The defaults are 1 TiB upload, 2 TiB expanded/entry bytes, 4 TiB stage policy, 250,000 entries, 64 MiB manifest, 4,096 path bytes, depth 64, 16 KiB extended headers and expansion ratio 1,000 after 64 MiB. Aggregate stage reservations, free-space/inode preflight, concurrent transfer admission and process memory qualification belong to the transfer store; the archive module does not substitute its byte limits for that store's reservations.

MOTIS export requires `motis/live/portable-sources.json`, a strict object containing `version: 1`, `sourceFingerprints: [{id, sha256, sizeBytes}]` and `credentialRequirements: string[]`. This retained producer metadata contains no credential values. Export retains source archives and the data subtree, omits generated configuration/proxy files, and writes a version 2 manifest with `runtimeMaterialization: "motis-target-credentials"`. Credential-bearing legacy bundles fail with rebuild guidance. For a bundle that requires credentials, run `openmapx data generate-api-keys` on the destination and fill in `infra/docker/secrets/transitous-api-keys/api-keys.json` (mode `0600`). Import requires this standard mount and rejects a custom credential path. If the file changes after preview, preview again. Import materializes the target's credentials into a private candidate before it can declare readiness, and retains the original bundle digest separately from the materialized fingerprint.

## Database trust

Restore each role's objects under that role. Keep PostGIS in the protected extensions schema and service search paths narrow. Database roles limit the data-manager's access to API data. The API remains more privileged because it owns tables that data-manager uses. See [database roles](../install/configuration.md#database-roles) before changing grants or restore behavior.
