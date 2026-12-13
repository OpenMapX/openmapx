# Crash-point suite

Run this suite against a disposable Linux environment. It exercises update and recovery through the operator's CLI, HTTP and external process failures. Scenarios use `driver.ts`. Preserve the scenarios when updating internals. If the specification changes an expected outcome, identify the affected scenarios and specification section in the commit body.

## Run the suite

Each role runs in its own mount and PID namespace that reproduces its Compose bind mounts and user, so the suite needs Linux, passwordless `sudo`, `unshare` and `setpriv` (util-linux) and the Docker CLI with the Compose plugin (only `docker compose config` is run for real). The suite uses a Docker shim for every call from the roles, launcher and CLI. It needs no Docker daemon. Inside each namespace an empty file masks `/var/run/docker.sock`. It has the host socket's group so the nested launcher computes the same supplementary groups without access to the host daemon. Each scenario creates and drops its own database and role on the server `DATABASE_URL` names, whose user must be allowed to create roles and databases. `OPENMAPX_RUN_CRASH_POINT_TESTS=1` turns a missing prerequisite into a failure; CI sets it. The scenario with a full agent state filesystem also mounts a small filesystem and runs only with `OPENMAPX_RUN_CRASH_DISK_TESTS=1`; without it, that scenario is skipped. CI sets it too. `OPENMAPX_CRASH_DEBUG=1` prints the provisioning steps and `OPENMAPX_CRASH_KEEP=1` keeps the host directory (role logs and the Docker trace are in its `work/`) and the database after a run.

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

The catalog in `known-failures.json` records exceptions. Each entry gives a one-line `reason` and a `fails` signature: a regular expression matched against the failure's message and, for an assertion, the values it compared. Every scenario declares itself through `crashScenario()` (`scenario.ts`), which opens one fresh host for it and closes it afterwards. A scenario that fails keeps its host's role logs, launcher and operator command logs (`work/launcher-*.log`, `work/operator-*.log`), Docker trace and release update records in `OPENMAPX_CRASH_LOG_DIR` (by default a new private `openmapx-crash-logs-*` directory under the system temp directory, whose path the run prints) before the host is removed. The roles' environment files and the agent's other state hold the run's tokens and passwords and are not kept, because CI uploads that directory (`support/evidence.ts`). A listed scenario passes only when it fails with its signature within its normal timeout. CI turns red when it passes, when it fails any other way (the original error is reported) and when it hangs. The rules:

- Entries may only be removed, when their scenario passes.
- Scenario files never change to make a scenario pass. An update-system replacement may change a scenario's expected outcome where the spec changes it (Updates §16.1); the commit body names each scenario and the spec section.
- A signature names the defect, not just "something failed": the observation a held job shows, the assertion that fails, or the role's own error.
- `scripts/crash-point-scenarios.test.ts` checks that every entry names an existing scenario with a reason and a valid signature, and that each file declares one scenario through `crashScenario()`. Biome rules (`biome.json`) keep the suite's imports outside the control layer, the agent and the data-manager, and scenario files to vitest, the driver and the wrapper.

## Environment

The roles run offline: inside their namespaces no name but `localhost` resolves, and the database is reached by its address. The data-manager's first notable-places build is switched off (`NOTABLE_PLACES_REFRESH_CRON=off`), as it is in the native update smoke.

The agent refuses an operation whose targets another lease holds with the error class `busy` (HTTP 409), naming the holder. Some scenarios still accept a held job with `recovery_required` as held and visible, which an earlier agent reported for the same refusal.

On a new installation the first notable-places build starts right after the installation, downloads for minutes and holds the `data-manager` target as a data job. An update applied meanwhile is refused as busy (C13 pins the same refusal for any data job).

The fake engine refuses two mounts at one container path with the daemon's "Duplicate mount point" error. Before it did, every scenario that reached the configuration helper passed while every real self-update failed to start the helper.

### Updates are the operator's

Updates run as an operator runs them on a host: `openmapx update check`, then `update apply --release-id <id> --digest <hex>`, and for recovery `update status`, `update finish` and `update revert`, without the API. The driver installs the launcher that release N prints (`openmapx launcher print --image <N's ops-agent image>`) and runs `sh <root>/bin/openmapx <command>` as the instance's owner, with no Docker host or context set. The script's `docker run` of the current generation's `cli-image` starts the bundled CLI (`/app/apps/ops-agent/dist/cli.mjs`, mapped to this checkout's agent bundle) in its own namespaces as a launcher container. That CLI pulls the candidate's operations-agent image, checks its helper interface label and runs itself again in that image, naming the release in `OPENMAPX_LAUNCHER_RELEASE`. The candidate's container then takes the `release.apply` host lease on every service, records its attempt, closes data admission in PostgreSQL and takes the pre-update backup unless `--no-backup` is given, publishes the update's records and runs the release helper in its own process. The checkout's CLI on the host (`via: "checkout"`) remains available for the outside-launcher form.

Every `docker run` container gets its own `hostname`, `hosts` and `resolv.conf` from `…/containers/<id>/`, bound at their container paths after the namespace's inherited mounts of other containers' directories are unmounted, as Docker gives a container. The CLI finds its launcher container's id there (`ownContainerId`), so an attempt names the container it ran in, and `update finish` and `update revert` take over the lease of an attempt whose container has stopped. Docker calls from a launcher container carry the caller `launcher`; the script's own run of the CLI carries `host-cli`. Scenarios match both with the caller `operator`. Neither the script's run of the CLI nor a re-execution counts as an effect: the commands the CLI then sends are counted instead.

`killOperator()` kills the newest launcher container as `docker kill` does: after a re-execution, the candidate's container that holds the lease. `stopOperator()` sends that container SIGTERM alone, as Ctrl-C reaches it through Docker's signal forwarding; the shim forwards no signals itself. `restartHost()` ends the operator's processes and every launcher container with the roles.

The fake engine answers ordinary `psql -c` queries in a read-only transaction. For a host release it accepts only the CLI’s complete data admission transactions, rebuilt from validated arguments. Each runs in a separate PostgreSQL session. The driver counts the writes as effects and omits the fingerprint, backup state and fence reads.

Administrative configuration changes still run through the API, the agent and the data-manager's fence until the runtime Docker path is retired. `changePlatformConfiguration()` changes the backup retention from the admin panel, which the API and the agent read, so the change runs a configuration maintenance: the agent's prepare, the fence, the generation's render, the configuration helper's replacement of both services and the settle.

## Migrations, backups and probes

A host opened with `migrates` publishes release N+1 with a migration head a minute newer than the checkout's, so its update migrates. The helper's `compose run` of the migration starts a one-off container (`oneoff=True`, with the helper's labels) whose command the driver answers: it adds a row at N+1's head to the host's migration ledger and exits 0, or, as a scenario sets it, fails without a change, or commits (or not) and keeps running until `docker stop` ends it. Every other `compose run` is refused.

A backup's `pg_dump` and a restore's `pg_restore`, `psql`, `createdb` and `dropdb` in the PostgreSQL service are modelled on the migration ledger alone: the dump holds the ledger's rows, and the restore's swap of the scratch database puts them back. That is what the database fingerprint, the helper's outcomes and the restore's version check read; every other table keeps its rows across a restore.

A scenario can make the next container of a service fail one healthcheck probe a while after it became healthy: the engine adds the failed probe to `Health.Log` and leaves the status healthy, as one failure under Docker's retries does.

## Known gaps

- **Releases N and N+1 run the same code.** Both images run this checkout's bundle; only their image ids, digests and labels differ. A change to the launcher interface or the helper between releases is not exercised.
- **The first write after lease acquisition.** The backup interruption scenario starts after the attempt record is durable. It does not cover a kill between taking the lease and recording it.
- **Short traffic runs and offline packages.** The crash scenarios check the prepared database fence and refuse dataset reloads between attempts. They do not start a live traffic run or build an offline package.
- **Data links are not exercised.** Releases N and N+1 have the same hardlink plan, so a committed update links nothing.
- **No restart count.** `RestartCount` stays 0, including when the host restarts a crashed role as a restart policy would. The helper's soak therefore fails a service only on a failed probe, or when its container stops or is replaced. No scenario relies on it.
- **A restore restores the ledger only.** Rows written after the backup stay in every other table, so no scenario can pin what a revert's restore does to data, only to the schema the fingerprint reads.
- **`psql -c` reads the live database whatever `-d` names.** A restore's reads of the scratch database, such as the user rows it checks, therefore see the live rows, not the archive's.

The native update smoke (`scripts/ci/update-smoke.sh`) runs a self-update and an update to an unhealthy API image against a real Docker daemon, which shows what this suite cannot: the engine here reports a recreated container healthy at once, and the roles see the host's file system. Every other fault is pinned here.

## Scenarios

Every update scenario runs the operator's commands through the launcher. A scenario whose boundary the API or the agent no longer has keeps its file name, so the database test groups stay unchanged, and names its new boundary in its own comment.

| ID  | Fault and boundary                                                                                                        | Scenario file                                                                | Status on this branch                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| —   | Host update to N+1 with the API stopped: re-execution in N+1's image, agent recreated last, lease released, audit written | `self-update.test.ts`                                                        | pinned                                                                                       |
| C1  | Two simultaneous host applies: one takes the lease, the other is refused busy before any record or backup                 | `concurrent-admission.test.ts`                                               | pinned                                                                                       |
| C1  | Host `services start` and data jobs while a host update holds its lease, across a data-manager restart                    | `maintenance-holds-admission.test.ts`                                        | pinned                                                                                       |
| C2  | Operator killed during the release download (the API no longer downloads an update)                                       | `api-killed-during-download.test.ts`                                         | pinned: no update, lease or backup; the next apply commits                                   |
| C3  | Lost maintenance prepare reply, then API killed before a queued Data Manager Apply continues                              | `lost-prepare-reply.test.ts`                                                 | pinned                                                                                       |
| C3  | Lost maintenance prepare reply, then API killed before a platform change is saved                                         | `lost-platform-prepare-reply.test.ts`                                        | pinned                                                                                       |
| C4  | API killed between saving and applying an Admin platform configuration change                                             | `api-killed-before-apply.test.ts`                                            | pinned                                                                                       |
| C5  | Same operation key, other body, at the agent                                                                              | `same-key-conflict.test.ts`                                                  | pinned                                                                                       |
| C5  | Same key, other body, at the data-manager                                                                                 | —                                                                            | not expressible from outside: only the agent and the host CLI start DM executions            |
| C6  | Agent killed during a service start's Compose effect                                                                      | `agent-killed-during-start.test.ts`                                          | pinned                                                                                       |
| C6  | Cancel and deadline variants                                                                                              | —                                                                            | not pinned (deadlines are not reachable from outside)                                        |
| C7  | Agent killed after accepting a service stop, its stop in flight and never carried out                                     | `agent-killed-before-effect.test.ts`                                         | pinned                                                                                       |
| C8  | Lost fence prepare reply in an Admin platform configuration change                                                        | `lost-fence-prepare-reply.test.ts`                                           | pinned                                                                                       |
| C9  | Lost fence settle reply in an Admin platform configuration change                                                         | `lost-fence-settle-reply.test.ts`                                            | pinned                                                                                       |
| C9  | Admin platform configuration change cancelled during the fence settle                                                     | `update-cancelled-during-settle.test.ts`                                     | pinned                                                                                       |
| C9  | Deadline variant                                                                                                          | —                                                                            | not expressible: the roles' deadlines are minutes to hours of real time                      |
| C10 | Data-manager restarted while a host update holds it, after a rollback and after a commit                                  | `maintenance-holds-admission.test.ts`, `fence-released-after-update.test.ts` | pinned                                                                                       |
| C11 | Data-manager killed in a data job while the agent is down                                                                 | —                                                                            | not pinned: needs a traffic data job, which needs Valhalla and OpenConditions in the fixture |
| C12 | Agent restarted with a surviving data-manager child                                                                       | —                                                                            | not pinned: needs MOTIS and a transit job in the fixture                                     |
| C13 | Host update applied while a data job runs                                                                                 | `data-job-blocks-update.test.ts`                                             | pinned: refused busy before any record, backup or stack change                               |
| —   | Data-manager routes called with another caller's token                                                                    | `per-caller-tokens.test.ts`                                                  | pinned                                                                                       |
| C14 | Registry outage after the check                                                                                           | `registry-outage.test.ts`                                                    | pinned: refused before the lease; offered again                                              |
| C15 | New API image unhealthy                                                                                                   | `unhealthy-api-image.test.ts`                                                | pinned                                                                                       |
| C16 | Operator killed mid-recreate; `update status`, then `update finish` with the API stopped                                  | `helper-killed.test.ts`                                                      | pinned (spec change: no automatic `resolve`)                                                 |
| C16 | Operator stopped (SIGTERM) mid-recreate                                                                                   | `update-cancelled-mid-recreate.test.ts`                                      | pinned                                                                                       |
| C16 | Deadline variant                                                                                                          | —                                                                            | not expressible: deadlines are not reachable from outside                                    |
| C17 | Agent restarted while a host update replaces services                                                                     | `agent-restart-during-helper.test.ts`                                        | pinned                                                                                       |
| C18 | Host lifecycle commands while a host update replaces services                                                             | `cli-during-helper.test.ts`                                                  | pinned                                                                                       |
| C19 | Agent state filesystem full after an effect                                                                               | `state-filesystem-full.test.ts`                                              | pinned (needs `OPENMAPX_RUN_CRASH_DISK_TESTS=1`)                                             |
| C20 | Restore of the pre-update backup                                                                                          | —                                                                            | pinned for the migration ledger only, by the nightly revert scenarios                        |

## Nightly scenarios

These run only in the `crash-points-nightly` group, from `.github/workflows/crash-points-nightly.yml` (scheduled and on demand), never in a pull request or the merge queue. The workflow runs the group as two shards. A failed nightly run does not block a merge; a shard that fails or is cancelled uploads its evidence as an artifact of the run.

| Fault and boundary                                           | Scenario file                                        | Pinned outcome                                                                                                                                                                               |
| ------------------------------------------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operator killed while writing the backup                     | `operator-killed-during-backup.test.ts`              | The next apply takes over the dead launcher’s lease, withdraws the unpublished update’s fence and commits a new update.                                                                      |
| The migration fails before it commits                        | `migration-fails.test.ts`                            | `contained`; release N's API container runs again; G0 current; no service recreated                                                                                                          |
| Operator killed while an uncommitted migration runs          | `helper-killed-during-migration-rolled-back.test.ts` | open with its lease held until, with the API stopped, `update revert --yes` takes it over and ends `reverted` at N's head (spec change: no automatic `resolve` to `contained`)               |
| Operator killed while a committed migration's container runs | `helper-killed-during-migration-committed.test.ts`   | open with its lease held until, with the API stopped, `update finish` takes it over, continues and ends `committed` (spec change)                                                            |
| API unhealthy after the migration, then `update finish`      | `unhealthy-api-after-migration-finish.test.ts`       | `partial` on G1 with release N's agent and the lease released; `update finish` ends `committed`                                                                                              |
| API unhealthy after the migration, then `update revert`      | `unhealthy-api-after-migration-revert.test.ts`       | `partial`; with the API stopped, `update revert --yes` ends `reverted` at N's head with no lease                                                                                             |
| The recreated agent is unhealthy                             | `unhealthy-agent.test.ts`                            | `rolled_back` with release N's agent and API; the database unchanged                                                                                                                         |
| A rollback recreate fails                                    | `rollback-fails.test.ts`                             | `unknown`, open, lease released; `update revert --yes` ends `reverted`                                                                                                                       |
| A probe fails 30 s after the API became healthy              | `soak-probe-failure.test.ts`                         | `rolled_back`                                                                                                                                                                                |
| The host restarts during the replacement                     | `host-restart-during-replace.test.ts`                | the agent that comes up launches nothing; `update status` names the stopped launcher container; `update finish` with the API stopped takes the lease over and ends `committed` (spec change) |
| The candidate's helper lists only interface version `2`      | `helper-interface-missing.test.ts`                   | release N's launcher refuses before it runs the candidate: no update, backup, lease or change                                                                                                |
| An engine image of G0 is removed after a `partial`           | `revert-image-removed.test.ts`                       | `update revert --yes` pulls it before its first step and ends `reverted`                                                                                                                     |
