# Package Changesets

Changesets manages versions and changelogs for the qualified public packages: `@openmapx/extension-contracts`, `@openmapx/integration-sdk`, `@openmapx/web-sdk` and `@openmapx/extension-cli`. Contracts and the CLI keep independent `0.x` versions. The SDKs carry their protocol's major and, once frozen, minor; both first publish as `1.0.0` and take no Changeset before that publication. Until then, `ignore` in `config.json` lists both SDKs, so a contracts release does not bump them through their dependency on it; the first publication removes them from that list. Changesets refuses a versioned package that depends on an unversioned private one, so the backend SDK can leave the list only once its bundled private workspace packages are no longer in its `dependencies`; the declared-imports policy check currently requires them there, so that check changes in the same step. Source versions do not establish registry availability. Private workspaces are not versioned or tagged by Changesets.

Add a note when a contribution changes a qualified package's delivered artifact or consumer contract:

```bash
pnpm exec changeset
```

Use a patch for compatible fixes and a minor for new features or incompatible changes while a package is below `1.0.0`. Explain incompatible changes and how consumers should update. A move to `1.0.0` is a deliberate package maturity decision, not a result of an old major-bump request.

For a change that does not need a release, use the specific explanation described in [Contributing](../CONTRIBUTING.md#release-information). Do not add empty notes or select private implementation packages. Product release notes belong in [release-notes/](../release-notes/README.md), separately from package versions.

The old mixed queue was cleared without applying its bumps. Its contents remain in [Git history](https://github.com/OpenMapX/openmapx/tree/c9f66f2b21acc2f48eeb2aa6e63a9625f340362f/.changeset).

Use the manual-only [package release workflow](../docs/docs/developer/package-releases.md) to prepare a canonical version PR, qualify exact candidates, and separately approve publication. An empty queue is a no-op. Initial npm setup and first publication require separate authorization; qualification never bootstraps or publishes. A version PR must match the canonical Changesets transformation checked by CI; automatic Changesets formatting is disabled so that replay does not invoke a package manager or change the lockfile.
