---
title: Release extension packages
description: Prepare a Changesets batch, check the exact tarballs, verify npm provenance and recover a partial publication.
---

# Release extension packages

The [package workflow](https://github.com/OpenMapX/openmapx/blob/main/.github/workflows/package-release.yml) handles npm releases separately from [product releases](./product-releases.md). Run it on **main**. Only the approved publication job can publish or create tags.

[Public packages](https://github.com/OpenMapX/openmapx/blob/main/scripts/public-packages.json) have different version rules.

- `@openmapx/extension-contracts` and `@openmapx/extension-cli` have independent versions.
- `@openmapx/integration-sdk` and `@openmapx/web-sdk` follow the [extension protocols](./extension-compatibility.md). Each starts at `1.0.0`. Keep both on the Changesets ignore list until first publication so an update to contracts cannot bump an unpublished SDK. Check registry availability separately.
- Private workspaces have no release tags. List bundled private workspaces in `devDependencies` for packages marked `bundleWorkspaceDependencies` in the public package list. This keeps them visible to the declared-imports and release checks. Keep versioned runtime dependencies such as extension contracts in `dependencies`.

## Prepare and review a batch

1. Merge the changes and their [Changesets](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md) through normal review.
2. Run **Independent qualified package release** with operation **version**. An empty queue makes no changes. Otherwise the workflow opens or updates `changeset-release/main`, assigns Medformatik and adds the `ci` label.
3. Review versions, changelogs and consumed notes. This step leaves the lockfile unchanged. Editor schema IDs follow the extension protocol and stay fixed when the package version changes. CI regenerates the batch using trusted tooling. Put any additional source, configuration or dependency changes in their own PR.
4. Approve the bot's workflow run in GitHub if prompted. Merge only after required checks and review. Merging stages the versions for publication.

To validate pending notes locally without consuming them, run `node scripts/version-public-packages.mjs --check` in a clean checkout. Omit `--check` to generate the batch locally. If GitHub cannot open the version PR, check the repository setting for [creating pull requests from Actions](https://changesets.dev/guide/automating). The workflow opens a PR without approving it.

## Qualify initial candidates without publishing

Run **qualify** after versioning pending notes. This builds and packs all four packages. It exercises the exact tarballs in an isolated consumer, checks the declarations and builds, tests, lints, validates and packages the provider, engine and overlay examples. It has read access only.

Download the candidate artifact. Compare the tarballs, the Changesets plan and `receipt.json`. Check the source commit, workflow run and attempt, versions selected for publication, companion packages used only for testing, tool versions, SHA-512 integrities, plan hash and candidate hash. The consumer must use the same bytes throughout.

To repeat the consumer checks locally, run `pnpm check-packed-packages`. It prints the candidate versions and SHA-512 integrity values. After the first installation populates a temporary npm cache, the external author fixture replays the lockfile offline with scripts disabled. The fixture checks that a private import fails, builds two versions, runs the CLI install checks and renders the panel with the web SDK test host.

To exercise the installation with Docker available, add `--installed-host`. The test uses a disposable API host and migrated PostgreSQL container. It checks the route and served panel, update and disable, incompatible version recovery, same-publisher reinstall, refusal of a different publisher and final purge. It supplies installation records locally. Use [the installation smoke test](./ci-performance.md) for deployment checks.

To check existing tarballs, supply all four from the same qualification run. Use the actual paths from the candidate receipt.

```bash
pnpm check-packed-packages --installed-host \
  --tarball "@openmapx/extension-cli=$work/extension-cli.tgz" \
  --tarball "@openmapx/extension-contracts=$work/extension-contracts.tgz" \
  --tarball "@openmapx/integration-sdk=$work/integration-sdk.tgz" \
  --tarball "@openmapx/web-sdk=$work/web-sdk.tgz"
```

The backend SDK must pass NodeNext and Bundler resolution without browser peers or DOM globals. Use Bundler resolution for the browser SDK because a MapLibre dependency fails NodeNext library checking. Keep library checking enabled for both.

## One-time npm preparation and first publication

An npm owner must verify access, scope and package ownership, two-factor authentication and any private version history. A public registry 404 cannot establish ownership. Resolve conflicts before publishing.

The first publication of a package needs separate authorization. Use the reviewed version and tarball from qualification. The routine workflow refuses a missing package record. Never create a placeholder version to bypass this check.

Once both SDKs have been published and verified, remove them from `.changeset/config.json`’s `ignore` list in a separate reviewed change. A later contracts update can then bump dependent SDKs. Check the resulting versions against the [extension protocols](./extension-compatibility.md).

After first publication, configure [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) for each package. Select GitHub repository **OpenMapX/openmapx**, workflow **package-release.yml** and environment **named-release**. Allow direct publication with **npm publish**. Require two-factor authentication and disallow traditional tokens. Check when the trust configuration expires and validate it within that window. Ask the owner to recreate expired trust.

## Approve and publish a merged batch

1. Find a successful **CI** push or scheduled run on main at the exact dispatch commit. Run **publish** with the merged version PR number as `version_pr` and the numeric CI run ID as `source_run_id`.
2. Check that the merged version PR is an ancestor of the dispatch commit, package versions still match it and no qualified notes remain. Qualification compares the original PR and its merge against the expected transformations. Unexpected versions, private packages and out-of-batch entries, including tag-only entries, block publication.
3. Review the run summary and candidate receipt before approving **named-release**. Confirm the selected packages, companion packages, source, CI attempt, version PR, candidate hash and tarball integrities. Only one package operation runs at a time. Check pending dispatches before starting another.
4. The approved job retrieves the artifact by ID and verifies its run, source, attempt and contents again. It publishes only the selected tarballs with scripts disabled, public access, provenance and the npm `latest` tag. The pinned npm must be at least 11.19.0 for the attestation audit. A newer commit on main does not change the selected bytes.
5. Check every package's public bytes and integrity against the candidate. The workflow installs each exact version without scripts and runs `npm audit signatures --json --include-attestations`. The [verified provenance](https://docs.npmjs.com/generating-provenance-statements/) must identify the package digest, repository, workflow on main, dispatch event and source commit.
6. After all packages verify, check that each tag, for example `@openmapx/extension-cli@0.1.1`, points to the dispatch commit. A conflicting tag blocks the job. Package tags do not change product channels, images or GitHub releases.

## Partial failure and recovery

Treat an authentication error, timeout, malformed registry response or server error as an unknown outcome. Check the registry before retrying. Only a missing exact version of an existing package is eligible for routine publication.

For a partial batch, retry from the same source. Existing versions must match the candidate bytes and verified provenance. Investigate any mismatch. Never unpublish, overwrite a tag or move a distribution tag to hide a conflict.

A full rerun qualifies new artifacts for that attempt. A publication-only rerun cannot reuse another attempt's receipt. Missing or expired artifacts require new qualification and approval. Retention is 14 days.

Resolve provenance failures before retrying tags. If GitHub refuses a tag after main advances, give the maintainer the exact tag and original commit from the diagnostic. Keep publication behind the protected environment and fix missing trust permissions with the npm owner.
