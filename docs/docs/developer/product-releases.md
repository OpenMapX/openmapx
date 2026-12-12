---
title: Product releases
description: Prepare, rehearse and deliberately publish one coherent prerelease.
---

# Product releases

Named product releases are deliberate milestones, without a promised cadence. The first intended version is `v0.1.0-alpha.1`. This workflow is independent from npm packages, mobile store versions and documentation images. It currently targets `linux/amd64`; stable support is a later decision.

The five-image manifest is the selection unit. A new name never makes reused images appear newly built: their original revisions, build times, provenance and SBOM stay attached to their exact digests.

## Prepare a candidate

Before dispatch, identify the reviewed preparation commit, a complete successful
main CI producer run and the account authorized for `named-release` approval.
The workflow validates the configured environment policy; source tests do not
establish live registry, GitHub or staging access.

1. Prepare a normal PR with `node scripts/prepare-product-release.mjs --version 0.1.0-alpha.1 [release-notes/selected-fragment.md ...]`. Review `scripts/product-release.json`, the matching page under `docs/docs/releases/`, and the migrations the helper appended to `apps/api/src/db/migrations/released-migrations.json`; from then on the drift gate keeps them unchanged (see [API migrations](./development-setup.md#api-migrations)). Curate ordinary changes from merged PRs; incorporate and remove only fragments included in that release. The helper only edits local metadata and notes; it creates no commit, PR or release. For an existing page, incorporate fragments by hand and set `version`, `notesPath` and `impacts` together in `scripts/product-release.json`. Rerunning the helper for that version without fragments preserves the page and its impact labels. The helper refuses an existing page for a different version or a new fragment selection for an existing page.
2. Merge the reviewed preparation PR and wait for its complete main CI run, including the coherent Docker producer. A superseded or skipped producer is ineligible. If no eligible complete image set exists, prepare a new reviewed source/run; there is no old-commit build bypass.
3. Dispatch **Prepare, publish or promote a named product release** on **main**, operation `prepare`, with that successful `source_run_id`. It reads the selected source's preparation record and notes as data. It runs trusted orchestration code from the main workflow ref. Main may have advanced after the selected eligible producer finished.
4. Inspect the GitHub draft and its assets. The small candidate metadata container is built before rehearsal, using unchanged product digests. No final version or preview alias is moved. The draft contains `candidate.json`, `release-manifest.json`, `INSTALL.md`, `notes.md`, the `openmapx` launcher and `SHA256SUMS`. Keep Compose and privacy evidence with the separate rehearsal records. Inspection accepts only `readiness.json` as an additional attachment.

Each new producer identity is `<commit>-<run-id>-<attempt>`. Existing historical identifiers remain readable. Preparation retries and inspection use the candidate's recorded attempt and immutable producer metadata digest, not the run's latest attempt or a moving registry tag.

A draft is not a published release. Its `target_commitish` is the exact producer source. Preparation rejects conflicting version content. A partial upload can be retried for identical bytes only. Changing the candidate requires a new bound rehearsal and approval; normally use another prerelease version.

## Rehearse and record evidence

This requires separately authorized owned staging. Select the frozen metadata digest, not a moving pointer. Exercise a clean installation and, for each origin in `upgradeOrigins`, an upgrade from an actual deployment of it. An empty `upgradeOrigins` declares a release for clean installation only; alpha.1 is one, because its database starts from a single migration baseline. Record service health, authentication, navigation, saved places, representative provider failure and credit paths, and privacy evidence. Record recovery only where actually tested; image rollback does not undo migrations. These scripts do not create backups.

Upload a real `readiness.json` asset to the draft. Its strict schema contains:

- `schemaVersion: 1`, the exact `candidateHash` and `candidateManifestDigest` from `candidate.json`.
- Actual `environment`, `platform: "linux/amd64"`, ISO `testedAt`, the rehearsed `upgradeOrigin` (one of `upgradeOrigins`; omitted when that list is empty), and `limitations` array.
- `checks` entries `cleanInstall`, `authentication`, `navigation`, `savedPlaces`, `providerFailure`, `credits`, `serviceHealth`, and `upgrade` when `upgradeOrigins` is not empty. Each has `passed: true` and an HTTPS `evidence` link to actual results.
- `immutableReleases`: `enabled: true`, `repository`, the same `candidateHash`, maintainer `checkedBy`, ISO `checkedAt` and an HTTPS `evidence` link to the settings readback.

Before approving, the maintainer checks `gh api repos/OpenMapX/openmapx/immutable-releases` with their existing administration authority and records the actual enabled readback. Ordinary GITHUB_TOKEN cannot read this Administration endpoint; no new publishing token or invented YAML permission is used. Readiness JSON is a record, not independent proof: review the referenced evidence. No passing readiness file is generated automatically.

Use `gh release upload v0.1.0-alpha.1 readiness.json --repo OpenMapX/openmapx` after review. SHA256SUMS describes the fixed staged assets; readiness is separately included in the approval snapshot and published native attestation.

## Approve and publish

Dispatch operation `publish` on main with `version` and exact `candidate_hash`. The inspect job revalidates candidate source/run, frozen metadata, all draft assets and readiness, then shows their identities and approval hash. Review the draft and evidence before the **single named-release environment approval**. That environment requires Medformatik as its only eligible approver, allows self-review and admits only the main branch.

After approval, publication re-reads the same assets and rejects any paused-approval mutation. The approval snapshot binds the release ID, version, name, public notes body, exact target, prerelease flag and every asset. It is checked again after scanning and registry promotion, immediately before GitHub publication. Every exact image passes the current mandatory HIGH/CRITICAL fixable-vulnerability scan using trusted orchestration policy. It promotes existing images without application rebuilds, verifies all five image version aliases and the named metadata alias, verifies/creates the exact-source Git tag, then publishes the complete GitHub prerelease. Native immutable-release and per-asset attestations are verified before preview advances. GitHub's immutable policy protects published assets/tag; registry version aliases are separately protected by exact-content conflict checks. Other package-write workflows are not a repository-wide cryptographic barrier.

Preview advances last. Failures before that write leave discovery unchanged. If the registry acknowledgement or readback fails after the write, preview may already point at the fully published candidate; retry inspects and reconciles that exact selection. Retry identical content to finish missing work; do not delete/rewrite published artifacts. A published GitHub release with a failed preview update can resume without uploading or rebuilding. All six immutable version aliases (one per product image and the release-metadata alias) must still exist at the expected digests; a published retry never recreates or overwrites them. An older retry never downgrades a newer preview. Named runs serialize, but GitHub concurrency is not a FIFO queue and does not retain every pending run. Corrected image bytes need another version.

## Promoting a prerelease to stable

A stable release is always the promotion of a published prerelease, without rebuilding any application image. Before extracting the launcher, promotion checks the immutable prerelease’s `candidate.json`, `release-manifest.json`, `notes.md` and `readiness.json` against the repository, source revision, prerelease version and registry manifest digest. A security fix ships as `X.Y.Z-rc.1` and is promoted the same day.

Dispatch operation `promote` on **main** with inputs `from` (a published prerelease, for example `1.4.0-rc.2`) and `version` (the target stable semver, for example `1.4.0`). The `promote` job uses the same `named-release` environment approval as `publish`.

Promotion reads `release-manifest:v<from>` and writes a new manifest that copies the prerelease manifest whole — keeping the five image digests, `buildMetadata`, `producer`, `databaseMigrationHead`, `stateEpoch`, `sourceSequence`, `upgradeFloor`, and every `product` field (`compatibility`, `upgradeOrigins`, `limitations`, `sourceRelease`, `sourceRevision`, `notesSha256`, `impacts`) — changing only `release` (`v<version>`), `createdAt` and `product.version`. It stages the exact stable manifest, notes, launcher and checksums in a draft and rejects extra attachments. It then tags the five product images and `release-manifest` at `:v<version>`, publishes the GitHub release with `prerelease: false` and `make_latest: "true"`, verifies asset bytes and attestations, and then moves `stable` and `preview`, each never backwards.

Retry an interrupted promotion with the same `from` and `version`. The workflow reuses the timestamp from the staged manifest or an existing version alias only if the entire promoted manifest matches. A published retry verifies all six version aliases without changing them.

## Ordering fields and the upgrade floor

Every release manifest the Docker producer publishes carries `sourceSequence`, `createdAt` and, when a floor is set, `upgradeFloor`. An installed release orders a candidate by them before it applies it.

- `sourceSequence` is the number of first-parent commits up to and including the release commit (`git rev-list --count --first-parent <sha>`, computed in `.github/workflows/docker.yml`). A higher value is `newer`, a lower one `older`.
- `createdAt` is the time the manifest was produced. Two manifests with the same `sourceSequence` are a rebuild of one commit: the later `createdAt` is `rebuild`, the earlier one `older`. Promotion copies `sourceSequence` and sets a new `createdAt`.
- `upgradeFloor` comes from `release-floor.json` at the repository root, read from the release commit:

  ```json
  { "version": 1, "upgradeFloor": null }
  ```

  To require an intermediate release, set `upgradeFloor` to `{ "sourceSequence": <n>, "release": "v1.4.0", "reason": "<at most 500 characters>" }`. CI refuses the file unless `version` is 1, `sourceSequence` is a positive integer no greater than the release's own, and `release` is a product version (`vX.Y.Z` or `vX.Y.Z-alpha|beta|rc.N`). An installed release whose `sourceSequence` is below the floor's refuses the candidate as `below_floor` and names `release` as the version to update to first. Raise the floor in a normal PR before the release that needs it.

These manifest fields, and `databaseMigrationHead` and `stateEpoch`, are frozen once a release that reads them is published: installed releases parse and compare them, so a later release may add fields but never rename, remove or reinterpret these.

## Deprecations and the upgrade floor

- A renamed or removed environment variable, setting key, service configuration key of a built-in service, host CLI command or flag, admin API route or request field keeps working, mapped to its replacement, for at least two named minor releases and six months after the release that deprecates it, whichever is longer. This matches the extension platform's promise for SDK exports ([Extension compatibility](./extension-compatibility.md#deprecation-promise)).
- A release that removes a deprecated name raises `upgradeFloor` in `release-floor.json` to at least the release that introduced the replacement ([Ordering fields and the upgrade floor](#ordering-fields-and-the-upgrade-floor)), so an instance can never skip the releases that warned it.
- Exceptions: a security necessity, or a new `stateEpoch`. Both are marked `breaking`. Names stored in the database are migrated by SQL migrations.
- Experimental surfaces may be marked so in the documentation and are exempt.
- The first release that deprecates a name adds `packages/core/src/deprecations.ts` and a warning where the name is read. The policy is published in the [upgrading guide](../install/upgrading.md#how-long-renamed-names-keep-working) and here.

## When GitHub requires maintainer workflow authority

GitHub's [Create and Update release endpoints](https://docs.github.com/en/rest/releases/releases?apiVersion=latest) require Workflows write permission when the target's workflow files differ from the default branch. `GITHUB_TOKEN` cannot receive that permission. An existing exact-source tag is not a documented exemption. Eligible older candidates remain supported without rebuilding or changing their source.

Before a release mutation, automation compares the target and current default branch workflow blob paths and SHAs. An incomplete comparison fails closed. If they differ, the run returns `status: owner-action-required` with a concrete handoff in its JSON output and Actions summary. This is a successful staging/validation handoff, **not a published release**. It contains the repository, exact source, version, current default revision and exact API request. Prerelease handoffs also identify the candidate hash and frozen metadata digest. Publication includes the draft ID, frozen metadata digest and complete public snapshot, plus the approval hash for prereleases. No credentials are printed or stored.

Use your existing authenticated maintainer `gh` session. Review the bound candidate and evidence, save exactly the handoff's `request.body` JSON as `request.json`, and run the printed `command` (`gh api ... --method POST|PATCH --input request.json`). Do not substitute another SHA, draft or body. For preparation, the POST creates only the exact tagless draft; retry the same `prepare` operation to upload and verify its assets. Do not publish it from that preparation handoff.

For stable promotion, a `promote-prepare` POST creates an empty draft. Retry `promote` to stage the assets and assign the aliases. If a `promote` PATCH is required, check the exact draft against the snapshot before publishing it, then retry `promote` to verify publication and advance the channels.

For prerelease publication, the handoff is produced only after the protected owner approval, current scans, exact registry version aliases and final draft-snapshot check. Recheck the displayed draft and complete public snapshot against the approval hash immediately before the owner PATCH. That manual mutation is the owner's final publication approval using their existing authority; the script cannot enforce human approval outside Actions. The owner must not execute a stale or changed handoff. PATCH publishes the exact draft and creates its exact-source tag if absent. Preview remains unchanged. Retry the same publish operation, including the normal protected approval: automation requires the native immutable release, exact tag, full approved content, asset attestations and all six existing registry aliases before advancing preview. If any differ, stop rather than repairing published artifacts. No new stored token or broader Actions permission is needed.

GitHub authorization errors remain errors. They are never treated as a missing draft or a reason to retry under another identity.

## Select updates

| Selection                         | Meaning                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| `OPENMAPX_RELEASE=stable`         | Most recent promoted stable named release; default channel. Missing stable fails.                |
| `OPENMAPX_RELEASE=preview`        | Most recent deliberately published named release. Missing preview fails.                         |
| `OPENMAPX_RELEASE=main`           | Automatic complete development builds; an instance tracking `main` sets `OPENMAPX_RELEASE=main`. |
| `OPENMAPX_RELEASE=v0.1.0-alpha.1` | Exact named prerelease; content must match the version.                                          |
| `OPENMAPX_RELEASE=sha256:<64hex>` | Exact metadata image digest, including an authorized staged candidate.                           |
| `OPENMAPX_RELEASE=local`          | Explicit local workflow; the applied release pins still apply until cleared.                     |

An exact version may also be stable semver such as `v1.0.0`. The optional trusted repository setting is `OPENMAPX_RELEASE_MANIFEST_REPOSITORY`, default `ghcr.io/openmapx/release-manifest`. The default channel is `stable` with no automatic fallback to a faster channel; set `OPENMAPX_RELEASE=preview` for named prereleases or `OPENMAPX_RELEASE=main` for development builds. See [configuration migration](../install/configuration.md#changing-release-selection).

Use `openmapx compose release --status` to inspect deliberate pins. For existing installations, `compose release --check` caches a candidate without changing selected pins; System → Updates or authenticated `update apply` applies the exact checked ID/digest through the coordinated producer. Bare `compose release` is limited to bootstrap or recovery of the applied manifest digest, or the exact manifest cleared from the applied generation, even without Data Manager. Normal service commands keep the applied configuration's release pins. A configuration change requires a new check. See [Upgrading](../install/upgrading.md).

## Verification boundaries

Portable tests exercise selection, identity, failure recovery and publication state machines using synthetic registries/GitHub data. They do not establish live workflow dispatch, GHCR promotion, installation, upgrade, restore or native-device acceptance. The first real candidate and preview-to-preview cycle require those separate authorized gates. The committed preparation record does not establish that alpha.1 has been
published or accepted on a running instance. Inspect the actual release, bound
readiness evidence and target deployment before making those claims.
