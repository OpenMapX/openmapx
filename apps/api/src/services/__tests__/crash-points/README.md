# Crash-point suite

Run this suite against a disposable Linux environment. It exercises update and recovery through the CLI, HTTP and external process failures. Scenarios use `driver.ts`. Preserve the scenarios when updating internals. If the specification changes an expected outcome, identify the affected scenarios and specification section in the commit body.

## Run the suite

Each role runs in its own mount and PID namespace that reproduces its Compose bind mounts and user, so the suite needs Linux, passwordless `sudo`, `unshare` and `setpriv` (util-linux) and the Docker CLI with the Compose plugin (only `docker compose config` is run for real). It needs no Docker daemon. Each scenario creates and drops its own database and role on the server `DATABASE_URL` names, whose user must be allowed to create roles and databases. `OPENMAPX_RUN_CRASH_POINT_TESTS=1` turns a missing prerequisite into a failure; CI sets it. The scenario with a full agent state filesystem also mounts a small filesystem and runs only with `OPENMAPX_RUN_CRASH_DISK_TESTS=1`; without it, that scenario is skipped. CI sets it too. `OPENMAPX_CRASH_DEBUG=1` prints the provisioning steps and `OPENMAPX_CRASH_KEEP=1` keeps the host directory (role logs and the Docker trace are in its `work/`) and the database after a run.

On macOS, or any machine without those prerequisites, run it in a disposable privileged Linux container with its own dependency install, never sharing the host's `node_modules`:

```bash
docker network create crash-net
docker run -d --rm --name crash-pg --network crash-net \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=openmapx_test \
  ghcr.io/baosystems/postgis:18-3.6@sha256:dd7515b7d8b8b8bac3516a9c3e12584df5890b0864c29295c1b934ecd1db81a7
docker run -d --init --privileged --name crash-dev --network crash-net node:24.22.2-bookworm sleep infinity
docker exec crash-dev sh -c 'apt-get update -qq && apt-get install -y -qq sudo curl \
  && arch=$(uname -m) \
  && curl -fsSL "https://download.docker.com/linux/static/stable/$arch/docker-29.0.0.tgz" | tar -xz -C /tmp \
  && cp /tmp/docker/docker /usr/local/bin/ \
  && mkdir -p /usr/local/lib/docker/cli-plugins \
  && curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
       "https://github.com/docker/compose/releases/download/v2.40.3/docker-compose-linux-$arch" \
  && chmod +x /usr/local/lib/docker/cli-plugins/docker-compose'
docker exec crash-dev sh -c 'useradd -m runner && echo "runner ALL=(ALL) NOPASSWD:ALL" >/etc/sudoers.d/runner && mkdir /work && chown runner /work && corepack enable'
git ls-files -co --exclude-standard | grep -v '^node_modules/' | COPYFILE_DISABLE=1 tar -cf - -T - \
  | docker exec -i -u runner crash-dev tar -xf - -C /work
docker exec -u runner -w /work crash-dev pnpm install --frozen-lockfile
docker exec -u runner -w /work \
  -e DATABASE_URL=postgresql://postgres:postgres@crash-pg:5432/openmapx_test \
  -e OPENMAPX_RUN_CRASH_POINT_TESTS=1 -e OPENMAPX_RUN_CRASH_DISK_TESTS=1 \
  crash-dev pnpm test:database crash-points
docker rm -f crash-dev crash-pg && docker network rm crash-net
```

A tmpfs for `TMPDIR` inside the container (`mount -t tmpfs tmpfs /fast` as root, then `-e TMPDIR=/fast`) makes runs on Docker Desktop considerably faster.

## Known failures

The catalog in `known-failures.json` records exceptions. Each entry gives a one-line `reason` and a `fails` signature: a regular expression matched against the failure's message and, for an assertion, the values it compared. Every scenario declares itself through `crashScenario()` (`scenario.ts`), which opens one fresh host for it and closes it afterwards. A scenario that fails keeps its host's role logs, Docker trace and release update records in `OPENMAPX_CRASH_LOG_DIR` (by default a new private `openmapx-crash-logs-*` directory under the system temp directory, whose path the run prints) before the host is removed. The roles' environment files and the agent's other state hold the run's tokens and passwords and are not kept, because CI uploads that directory (`support/evidence.ts`). A listed scenario passes only when it fails with its signature within its normal timeout. CI turns red when it passes, when it fails any other way (the original error is reported) and when it hangs. The rules:

- Entries may only be removed, when their scenario passes.
- Scenario files never change to make a scenario pass. An update-system replacement may change a scenario's expected outcome where the spec changes it (Updates §16.1); the commit body names each scenario and the spec section.
- A signature names the defect, not just "something failed": the observation a held job shows, the assertion that fails, or the role's own error.
- `scripts/crash-point-scenarios.test.ts` checks that every entry names an existing scenario with a reason and a valid signature, and that each file declares one scenario through `crashScenario()`. Biome rules (`biome.json`) keep the suite's imports outside the control layer, the agent and the data-manager, and scenario files to vitest, the driver and the wrapper.

## Environment

The roles run offline: inside their namespaces no name but `localhost` resolves, and the database is reached by its address. The data-manager's first notable-places build is switched off (`NOTABLE_PLACES_REFRESH_CRON=off`), as it is in the native update smoke.

The agent refuses an operation whose targets another lease holds with the error class `busy` (HTTP 409), naming the holder. Some scenarios still accept a held job with `recovery_required` as held and visible, which an earlier agent reported for the same refusal.

On a new installation the first notable-places build starts right after the installation, downloads for minutes and holds the `data-manager` target as a data job. An update requested meanwhile is refused as busy (C13 pins the same refusal for any data job).

The fake engine refuses two mounts at one container path with the daemon's "Duplicate mount point" error. Before it did, every scenario that reached the configuration helper passed while every real self-update failed to start the helper.

Before an update the agent reads the database's migration fingerprint with `docker compose exec` of `psql -c` in the PostgreSQL service. The fake engine answers `psql -c` there, unaligned and without headers, from the host's database in a read-only transaction, and refuses every other `exec`. Then the agent plans the update with the candidate's release helper, which it starts with `docker run` and removes once the helper wrote its plan. The driver counts neither the fingerprint read nor a plan's launch and removal as effects: they change no container, image or row of the stack. The launch of the helper that applies the update (or resolves an interrupted attempt) is an effect; scenarios name it with the `helper launch` match.

## Migrations, backups and probes

A host opened with `migrates` publishes release N+1 with a migration head a minute newer than the checkout's, so its update migrates. The helper's `compose run` of the migration starts a one-off container (`oneoff=True`, with the helper's labels) whose command the driver answers: it adds a row at N+1's head to the host's migration ledger and exits 0, or, as a scenario sets it, fails without a change, or commits (or not) and keeps running until `docker stop` ends it. Every other `compose run` is refused.

A backup's `pg_dump` and a restore's `pg_restore`, `psql`, `createdb` and `dropdb` in the PostgreSQL service are modelled on the migration ledger alone: the dump holds the ledger's rows, and the restore's swap of the scratch database puts them back. That is what the database fingerprint, the helper's outcomes and the restore's version check read; every other table keeps its rows across a restore.

A scenario can make the next container of a service fail one healthcheck probe a while after it became healthy: the engine adds the failed probe to `Health.Log` and leaves the status healthy, as one failure under Docker's retries does.

## Known gaps

- **A failed helper launch is not pinned.** When the daemon refuses the release helper's `docker run`, the agent finds no helper container, writes the attempt's outcome `contained` and the update ends without recreating anything. `maintenance-holds-admission.test.ts` refuses the launch but pins only that nothing changed, not the outcome, so only unit tests cover it.
- **No restart count.** `RestartCount` stays 0, including when the host restarts a crashed role as a restart policy would. The helper's soak therefore fails a service only on a failed probe, or when its container stops or is replaced. No scenario relies on it.
- **A restore restores the ledger only.** Rows written after the backup stay in every other table, so no scenario can pin what a revert's restore does to data, only to the schema the fingerprint reads.
- **`psql -c` reads the live database whatever `-d` names.** A restore's reads of the scratch database, such as the user rows it checks, therefore see the live rows, not the archive's.

The native update smoke (`scripts/ci/update-smoke.sh`) runs a self-update and an update to an unhealthy API image against a real Docker daemon, which shows what this suite cannot: the engine here reports a recreated container healthy at once, and the roles see the host's file system. Every other fault is pinned here.

## Scenarios

| ID  | Fault and boundary                                        | Scenario file                                                                | Status on this branch                                                                        |
| --- | --------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| —   | Self-update to N+1, agent recreated last                  | `self-update.test.ts`                                                        | pinned                                                                                       |
| C1  | Two simultaneous update requests                          | `concurrent-admission.test.ts`                                               | pinned                                                                                       |
| C1  | Host `services start` while an update holds maintenance   | `maintenance-holds-admission.test.ts`                                        | pinned                                                                                       |
| C2  | API killed during the image download                      | `api-killed-during-download.test.ts`                                         | pinned                                                                                       |
| C3  | Lost prepare reply, then API killed                       | `lost-prepare-reply.test.ts`                                                 | pinned                                                                                       |
| C4  | API killed between saving and applying                    | `api-killed-before-apply.test.ts`                                            | pinned                                                                                       |
| C5  | Same operation key, other body, at the agent              | `same-key-conflict.test.ts`                                                  | pinned                                                                                       |
| C5  | Same key, other body, at the data-manager                 | —                                                                            | not expressible from outside: only the agent and the host CLI start DM executions            |
| C6  | Agent killed during a service start's Compose effect      | `agent-killed-during-start.test.ts`                                          | pinned                                                                                       |
| C6  | Cancel and deadline variants                              | —                                                                            | not pinned (deadlines are not reachable from outside)                                        |
| C7  | Agent killed after accepting, before the effect           | `agent-killed-before-effect.test.ts`                                         | pinned                                                                                       |
| C8  | Lost fence prepare reply                                  | `lost-fence-prepare-reply.test.ts`                                           | pinned                                                                                       |
| C9  | Lost fence settle reply                                   | `lost-fence-settle-reply.test.ts`                                            | pinned                                                                                       |
| C9  | Cancelled during the fence settle                         | `update-cancelled-during-settle.test.ts`                                     | pinned                                                                                       |
| C9  | Deadline variant                                          | —                                                                            | not expressible: the roles' deadlines are minutes to hours of real time                      |
| C10 | Data-manager restarted while the fence is held            | `maintenance-holds-admission.test.ts`, `fence-released-after-update.test.ts` | pinned                                                                                       |
| C11 | Data-manager killed in a data job while the agent is down | —                                                                            | not pinned: needs a traffic data job, which needs Valhalla and OpenConditions in the fixture |
| C12 | Agent restarted with a surviving data-manager child       | —                                                                            | not pinned: needs MOTIS and a transit job in the fixture                                     |
| C13 | Update requested while a data job runs                    | `data-job-blocks-update.test.ts`                                             | pinned                                                                                       |
| —   | Data-manager routes called with another caller's token    | `per-caller-tokens.test.ts`                                                  | pinned                                                                                       |
| C14 | Registry outage after the check                           | `registry-outage.test.ts`                                                    | pinned                                                                                       |
| C15 | New API image unhealthy                                   | `unhealthy-api-image.test.ts`                                                | pinned                                                                                       |
| C16 | Helper killed mid-recreate                                | `helper-killed.test.ts`                                                      | pinned                                                                                       |
| C16 | Cancelled mid-recreate                                    | `update-cancelled-mid-recreate.test.ts`                                      | pinned                                                                                       |
| C16 | Deadline variant                                          | —                                                                            | not expressible: deadlines are not reachable from outside                                    |
| C17 | Agent restarted while the helper runs                     | `agent-restart-during-helper.test.ts`                                        | pinned                                                                                       |
| C18 | Host lifecycle commands while the helper runs             | `cli-during-helper.test.ts`                                                  | pinned                                                                                       |
| C19 | Agent state filesystem full after an effect               | `state-filesystem-full.test.ts`                                              | pinned (needs `OPENMAPX_RUN_CRASH_DISK_TESTS=1`)                                             |
| C20 | Restore of the pre-update backup                          | —                                                                            | pinned for the migration ledger only, by the nightly revert scenarios                        |

## Nightly scenarios

These run only in the `crash-points-nightly` group, from `.github/workflows/crash-points-nightly.yml` (scheduled and on demand), never in a pull request or the merge queue. The workflow runs the group as two shards. A failed nightly run does not block a merge; a shard that fails or is cancelled uploads its evidence as an artifact of the run.

| Fault and boundary                                         | Scenario file                                        | Pinned outcome                                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| The migration fails before it commits                      | `migration-fails.test.ts`                            | `contained`; release N's API container runs again; G0 current; no service recreated              |
| Helper killed while an uncommitted migration runs          | `helper-killed-during-migration-rolled-back.test.ts` | one `resolve`, which ends `contained`                                                            |
| Helper killed while a committed migration's container runs | `helper-killed-during-migration-committed.test.ts`   | one `resolve`, which continues and ends `committed`                                              |
| API unhealthy after the migration, then `update finish`    | `unhealthy-api-after-migration-finish.test.ts`       | `partial` on G1 with release N's agent; `update finish` ends `committed`                         |
| API unhealthy after the migration, then `update revert`    | `unhealthy-api-after-migration-revert.test.ts`       | `partial`; with the API stopped, `update revert --yes` ends `reverted` at N's head with no lease |
| The recreated agent is unhealthy                           | `unhealthy-agent.test.ts`                            | `rolled_back` with release N's agent and API; the database unchanged                             |
| A rollback recreate fails                                  | `rollback-fails.test.ts`                             | `unknown`, open, maintenance root released; `update revert --yes` ends `reverted`                |
| A probe fails 30 s after the API became healthy            | `soak-probe-failure.test.ts`                         | `rolled_back`                                                                                    |
| The host restarts during the replacement                   | `host-restart-during-replace.test.ts`                | the agent that comes up launches one `resolve`, which ends `committed`                           |
| The candidate's helper lists only interface version `2`    | `helper-interface-missing.test.ts`                   | the job fails with the release refusal; no `update.json`; nothing recreated                      |
| An engine image of G0 is removed after a `partial`         | `revert-image-removed.test.ts`                       | `update revert --yes` pulls it before its first step and ends `reverted`                         |
