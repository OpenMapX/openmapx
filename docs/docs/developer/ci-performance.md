---
title: "Check CI coverage and performance"
description: "Read the validation plan, diagnose missing checks and compare run times with controlled inputs."
---

# Check CI coverage and performance

Start with the exact commit, event and attempt. Inspect **select required validation** in the [CI workflow](https://github.com/OpenMapX/openmapx/blob/main/.github/workflows/ci.yml). Its plan determines which jobs and database groups the aggregate expects. A skipped job may be intentional. A successful focused rerun cannot establish the rest of the plan.

## Diagnose an incomplete run

1. Read the first failed job. A pull request lint failure cancels the rest of that run. Fix the cause and run the [local checks](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md#quality-bar) before pushing the complete change.
2. Compare the selected scope with changed paths and [the scope configuration](https://github.com/OpenMapX/openmapx/blob/main/scripts/ci-impact-rollout.json) on trusted main. Check the planned Docker targets and database partitions against the successful job records.
3. Inspect **lint / types / test** for missing, failed or canceled work. Check [branch protection](./repository-governance.md) separately, including the actual check producer and commit. A similarly named workflow or metadata-only success can belong to a different run.

## Understand a pull request run

A title or description edit waits for running code checks on the same pull request. The required gate still runs. It can reuse a successful result only for the same pull request, head, target branch, base commit, trusted policy contents and workflow. An edit replaced in the queue before any job starts does not invalidate a successful result. If the base advanced or the evidence is missing at selection, expect fresh validation. If the base or selected run changes during verification, the gate fails. Check the latest head and base, then request fresh validation for that pair. The separate metadata check validates the current title and release information.

An `application` change, such as a geocoder implementation or API route, keeps both client suites, Node tests, database checks, types, lint and the production build. It leaves the Linux deployment-user and CLI image tests to the merge queue. Changes to shared packages, integration manifests, the operations client or lockfiles still select the full scope. Check Docker targets separately. The Node suite runs in four parts and the web suite in two, so use all their results when diagnosing a failure. The parts are balanced by the seconds in [the recorded test times](https://github.com/OpenMapX/openmapx/blob/main/scripts/node-test-timings.json). When one part regularly takes longer than the others, take the times of its slowest files from the job log and update that file. The times decide only which part runs a test, never whether it runs.

## Merge queue and deferred database groups

Only the trusted `mergeQueueDatabaseGroups` list can defer database groups from a pull request to the merge queue. It covers crash points, and the export and restore of backups. The plan records the deferred groups. A green PR can still fail one of them in the queue. For a change to backups, restore or updates, run the complete validation on the branch first with `gh workflow run ci.yml --ref <branch>`. Empty the list before removing a queue requirement.

The queue tests the combined commit. A push to main can reuse a successful merge-group validation for that exact commit and workflow. Inspect `validationSource` and the aggregate's readback. A different commit, missing result or failed lookup needs full validation. Scheduled and manual runs remain independent.

## Measure a change

Compare equivalent events and scopes. Record source revisions, toolchain, runner type, concurrency, shard assignments, cache state, retries and skipped work. Separate queued time, the slowest required chain of jobs and total runner minutes. A faster response can cost more minutes. Compare repeated cold and warm runs separately and keep failures visible. Check that release plans, runtime files, required tests and applicable security checks remain equivalent before interpreting timings.

For database partitions, verify that each planned scenario runs exactly once in an isolated database. For image reuse, check the producing run, digests and complete build context. Never use an untrusted pull request image as a release candidate.

## Browser and documentation checks

The [browser journeys workflow](https://github.com/OpenMapX/openmapx/blob/main/.github/workflows/browser-journeys.yml) runs separately on a schedule or manual dispatch. It uses a fixture server and headless Chrome. Inspect the uploaded Playwright trace and report on failure.

Applicable pull requests build the documentation image through `docs/Dockerfile`. The [documentation workflow](https://github.com/OpenMapX/openmapx/blob/main/.github/workflows/docs.yml) builds from trusted main and scans the image before publication. A successful local site build establishes neither hosted publication nor native GitHub behavior.

## Replay a database workload

The [OpenConditions replay harness](https://github.com/OpenMapX/openmapx/blob/main/scripts/self-hosting-replay.ts) compares two clean, committed OpenConditions worktrees using synthetic fixtures. Install locked dependencies in both worktrees and OpenMapX. Use Docker with Testcontainers, a fresh shell without database connection variables and an ignored output directory under `plans/`. The harness must never target an existing database or use production data.

```sh
pnpm exec vitest run --config scripts/self-hosting-replay-vitest.config.ts --maxWorkers=1
pnpm -C scripts exec tsc --ignoreConfig --noEmit --strict --target esnext --module esnext \
  --moduleResolution bundler --skipLibCheck \
  --typeRoots node_modules/@types --types node self-hosting-replay.ts
pnpm -C scripts exec tsx self-hosting-replay.ts \
  --baseline-oc-root /absolute/isolated/oc-baseline \
  --candidate-oc-root /absolute/isolated/oc-candidate \
  --scenario all --postgres-major all --runs 5 \
  --output plans/replay-results
```

`--scenario` accepts `initial`, `unchanged`, `expiry-only`, `observation-only`, `changed`, `first-register-linking`, `complete-empty` or `all`. `--postgres-major` accepts `16`, `19` or `all`; `--runs` accepts 5 to 100. Output paths are relative to the OpenMapX worktree containing the script, even when launched from `packages/cli`.

Require both `runs.json` and `summary.json` to say `COMPLETE` with matching `invocationId`. Inspect fixture, build, server and revision hashes and reject differences in logical output. The harness owns fresh databases and validates cleanup. A failed rerun invalidates completion. Use a fresh output directory to avoid reusing a previously verified build.

Separate workload time from database counters that also include observation overhead. Compare identical PostgreSQL majors, clock, reset and cache conditions. Synthetic workloads cannot establish production memory use, publication deadlines or live import throughput.
