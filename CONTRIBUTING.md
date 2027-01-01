# Contributing to OpenMapX

Use [Discussions](https://github.com/OpenMapX/openmapx/discussions) for questions and open-ended ideas, the [issue forms](https://github.com/OpenMapX/openmapx/issues/new/choose) for bugs and proposals, and [private reporting](SECURITY.md) for suspected vulnerabilities. Read the [Code of Conduct](CODE_OF_CONDUCT.md) and [CLA](#licensing-and-the-cla).

## Ways to contribute

| Task                                    | Start here                                                                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Change the application                  | [Development setup](docs/docs/developer/development-setup.md) and the [quality bar](#quality-bar)                                       |
| Write a built-in integration or service | [Integration walkthrough](docs/docs/developer/writing-an-integration.md) or [service manifest](docs/docs/developer/service-manifest.md) |
| Build an independent extension          | [External extension guide](docs/docs/developer/building-an-external-extension.md)                                                       |
| Improve the documentation               | [Writing documentation](docs/docs/developer/documentation.md)                                                                           |
| Translate the app                       | [Translation guide](packages/i18n/README.md) and `pnpm check-translations`                                                              |

## Issues and triage

Search [existing issues](https://github.com/OpenMapX/openmapx/issues) first. Give the issue a descriptive title. For a bug, describe what happened, what you expected and how to reproduce it. If it happens only occasionally, say what you tried and how often it fails. Include your environment and running app or server version when known. A local Git commit identifies only that checkout. Use public places or synthetic routes. Remove credentials, private URLs and location history from screenshots, logs and diagnostics.

For a feature, describe who needs it and why. Use the integration request form for a provider, data source or backend. Link any public documentation or terms you have. Leave unknown details for triage. Use Task for a bounded change or investigation.

Before enabling a provider, verify access conditions, rate limits and reuse rights. Follow the [data source contract](docs/docs/developer/integration-system.md#data-sources) for privacy, localized disclosures and attribution. Credit the sources that supplied each result.

Maintainers use the native Bug, Feature and Task types. Integration requests use Feature with `integration`. The [label definitions](.github/labels.json) list the expected names, colors and descriptions. New and reopened issues enter `needs-triage`. Keep `needs-info` while a specific linked question awaits an answer. Closing an issue clears these two labels. Check the history before restoring either after a concurrent close or reopen. Link blockers using GitHub dependencies.

A nightly test that fails opens an issue named after its workflow, such as `Install smoke: nightly run is failing`. Each later failure updates the issue, and the next nightly run that passes closes it. Keep notes in comments, because an update replaces the description.

Priority and Effort are optional public fields. Estimate the full scope of the issue, including completed work. Keep Start date and Target date visible only to organization members.

### Ready for implementation

Maintainers check the following before scheduling implementation.

- [ ] A verified problem or desired outcome, with reproduction evidence or a clear use case. Code claims reference the relevant files and revision; observations, hypotheses, and upstream behavior are distinguished.
- [ ] A bounded scope, explicit exclusions, and any unresolved decisions.
- [ ] Testable acceptance criteria and a verification approach. For an investigation, define the questions to answer and evidence to deliver.
- [ ] An appropriate issue type and any useful labels. Consider Priority and Effort and leave uncertain values unset.
- [ ] Dependencies and blockers recorded as linked issues where possible, or an explicit statement that none are known.

An open issue can remain in the backlog while these details are incomplete. Keep `needs-triage` until the initial review is complete; removing it does not by itself mean the issue is ready for implementation. Resolve or assign blocking decisions before starting the work. Large efforts should be split into linked tasks with independently verifiable outcomes.

## Project governance

OpenMapX is founder-led. Florian Rachmann is the project steward and makes the final decisions on project direction, licensing and releases. The goal is to keep a fully functional, self-hostable open-source edition available alongside any commercial offerings. The [CLA](CLA.md#open-source-commitment) sets out the steward’s specific obligations to contributors.

Propose major architectural or licensing changes in [Discussions](https://github.com/OpenMapX/openmapx/discussions) or a public issue before starting work. Describe who would be affected and what alternatives you considered. Maintainers invite feedback and record the decision and its reasons in the public thread. Report [security issues](SECURITY.md) privately.

If you’d like to maintain a component you regularly work on, start a discussion with examples of your contributions and the responsibilities you want to take on. If the steward invites you to maintain it, agree on those responsibilities together and record them publicly.

Maintaining a component doesn’t make you the project steward. Before a voluntary handover, the outgoing steward will explain the change in the repository, name the successor and give the effective date. The successor must accept the CLA obligations in writing.

### Interoperability and independent projects

For a change to the [extension contracts](packages/extension-contracts) that affects existing extensions or independent tools, start or join an [Ideas discussion](https://github.com/OpenMapX/openmapx/discussions/categories/ideas) before writing code. Describe the problem, who needs the change and which alternatives you considered. Show an example manifest and explain what happens when the host upgrades first and when the extension upgrades first.

Invite extension authors, independent tool developers and operators to try the example and identify migration problems. Maintainers explain the decision in the same discussion and link the PR. Follow the [compatibility policy](docs/docs/developer/extension-compatibility.md) and update the affected schemas and tests together. Clarifications and small fixes that preserve compatibility can go straight to a PR.

For an independent implementation, see the [reuse terms for schemas and tests](LICENSING.md#reusing-the-extension-contracts). We welcome independently maintained libraries under compatible licenses. Link to the upstream project and its terms when proposing a dependency. Contribute upstream under its own rules. If several projects depend on a shared specification, anyone can propose joint governance in Discussions, including who would review changes and decide compatibility questions.

## Development setup

Follow [Development setup](docs/docs/developer/development-setup.md) for the pinned Node and pnpm versions, environment files, local database, and API/web processes. The [self-hosting guide](docs/docs/install/getting-started.md) covers running the managed Docker deployment through the `openmapx` launcher, without a checkout; it is a separate workflow.

## Quality bar

Install both locked workspaces with `pnpm install --frozen-lockfile` and `pnpm -C docs install --frozen-lockfile`. Report what you actually verified and what remains for CI or a device.

**Before every push to a pull request**, run these checks from the repository root. Replace the last argument with your saved PR description. A failed lint job cancels the rest of the run on shared runners. Group changes into one push.

```bash
pnpm lint
pnpm check:policy
pnpm check-release-information --base origin/main --head HEAD --body-file /path/to/pr-description.md
```

| Change                                            | Additional checks                                                                                                                                                     |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Documentation                                     | Format changed Markdown. Run `pnpm -C docs typecheck` and `pnpm -C docs build`. [Inspect the result](docs/docs/developer/documentation.md#verify-a-change).           |
| Integration metadata or English disclosures       | Run `pnpm -C docs directory`, inspect and commit any directory update. CI checks the result against the sources.                                                      |
| Application or package code                       | Run focused [tests](#testing) and the affected packages' `check-types`. Use `pnpm check-openapi` for routes or schemas.                                               |
| Shared code, dependencies, root config or tooling | Run `pnpm verify:full` for lint, types, policy, OpenAPI and portable tests. It waits up to 60 seconds for the shared test lock. Retry after a competing run finishes. |
| Database, native clients or deployment behavior   | Add the [database groups](#testing), [mobile device checks](docs/docs/developer/mobile-feasibility.md) or the relevant deployment rehearsal.                          |

### Check a deployment

Use a disposable Linux host, checkout and Docker daemon with at least 8 GiB for Docker. `scripts/ci/install-smoke.sh` builds application images and starts the default stack. **Cleanup removes the Compose project and ignored files under `infra/docker`.** Never run the rehearsal against a real instance. See [CI and deployment checks](docs/docs/developer/ci-performance.md) for replay and recovery.

### Browser journeys

For map layers, styles, search, directions, the app shell and installed browser code, install Google Chrome and run the web journeys with ports 3001, 4311, 4312 and 4313 free.

```bash
pnpm --filter @openmapx/web build
pnpm --filter @openmapx/web test:e2e
```

The production web build uses local fixtures for API, tile and glyph requests. The fixtures include administrator pages and installed integration bundles. A passing run checks browser behavior with those fixtures. Verify live services separately. Set `OPENMAPX_E2E_ENGINES=all` after installing Playwright's Firefox and WebKit to include those engines.

### Run Linux tests on a Mac

Filesystem-heavy tests can time out under high parallelism on macOS. To reproduce a failure on Linux, run a committed snapshot in a disposable container. This excludes uncommitted edits, local secrets and native Mac dependencies. The example uses an official Node image and installs Corepack for the pinned pnpm and Python for archive tests.

```bash
git archive HEAD | docker run --rm -i "node:$(cat .nvmrc)-bookworm" bash -ec '
  apt-get update && apt-get install -y --no-install-recommends python3
  npm install --global corepack@0.37.0 && corepack enable
  mkdir /home/node/repo
  tar -xf - -C /home/node/repo
  chown -R node:node /home/node/repo
  su - node -c "cd repo && pnpm install --frozen-lockfile && pnpm test"
'
```

### Repository checks

Pre-commit checks staged files with Biome and Prettier. Commitlint checks messages. Full tests and policy checks run separately. See [CI checks](docs/docs/developer/ci-performance.md) for job selection and [repository protection](docs/docs/developer/repository-governance.md) for required checks.

When replacing a workflow, trace runtime registration, tests, manifests, operator guidance and translations. Transfer regression coverage before deleting old code. Run `pnpm check-dead-code` and inspect the advisory `pnpm report-production-usage`. Check public exports, runtime discovery, native and operational entry points before removing candidates. Register production roots in `knip.jsonc`.

For upstream schema refreshes, see the Entur [GraphQL](packages/mobility-formats/entur/README.md) and [Geocoder](docs/docs/developer/entur-geocoder.md) contracts. Policy checks use committed snapshots. The dependency audit requires a scoped, expiring entry in `scripts/production-audit-allowances.json` for an unresolved advisory with no fix.

### Testing

Give each contract a clear test owner. Prefer a real public entry point with controlled external dependencies; a fake should not implement the behavior the test claims to verify. Keep distinct security, persistence, lifecycle, wire and platform risks, including static checks that enforce operational contracts. Combine repeated scenarios and carry their unique assertions into the surviving owner before deleting them. For repaired or transferred regression coverage, confirm that a temporary production defect makes the intended assertion fail, restore the source, and rerun the owner. Test size and coverage overlap alone do not establish redundancy.

Run the repository suite from the root. `vitest.config.ts` defines the projects. `node` covers the API, integrations, packages, services and scripts. `web` covers the Next.js app and React packages in jsdom, with one shared process per worker. A web test that needs Node's own `crypto.subtle`, `ReadableStream` or decompression, or that redefines `window` or `location`, fails there. Add it to the `webOwnProcess` list in that file. Check individual package scripts for additional suites.

```bash
pnpm test                            # whole suite
pnpm test --project 'web*'           # scope to one environment ('web*' | node)
pnpm exec vitest run packages/core   # scope by path or test-name substring
pnpm test:database api-privacy       # migrated disposable PostGIS + Docker required
pnpm test:database ingestion         # isolated ingestion fixtures + Docker required
pnpm test:database crash-points 1/7  # run just the first CI partition
pnpm test:database export-restore    # migrated disposable PostGIS + Docker required
pnpm test:database crash-points      # process-level crash points (Linux, sudo)
pnpm test:database crash-points-nightly   # nightly crash points (Linux, sudo)
pnpm test:database                   # every CI group, serially (not crash-points-nightly)
pnpm build                           # production app/service/package outputs
pnpm check-packed-packages           # clean tarball consumer smoke test
pnpm test:coverage                   # V8 coverage report (written to coverage/), without the tests in scripts/
```

A local run takes the share of the processor cores that other work leaves free. Pass `--maxWorkers` to decide yourself. When several agents or worktrees share the machine, keep to one heavy job at a time: run the tests of the files you changed and check types with `pnpm exec turbo run check-types --filter=<package>`, which reuses results from every worktree. Leave complete suites, database groups and image builds to CI unless the change is about them.

The normal suite skips database tests. `test:database` enables them explicitly, including restore replay for `export-restore` and the all-groups command. Each CI group owns a separate runner and PostGIS service with the full production Drizzle migrations. CI runs four files of `api-privacy` and `ingestion` at a time and gives each worker its own copy of the migrated database. Set `OPENMAPX_TEST_DATABASE_WORKERS` to do the same locally. Put the database name in the URL path and use a role that can create databases. Each parallel run creates fresh copies and drops only the copies it created. Without this setting, and in every other group, files run one after another. The launcher stops at the first failing test so native recovery failures report promptly; successful groups run every selected test. Missing databases, schemas or Docker fail the run.

For a local run, use an owned disposable PostgreSQL 19 / PostGIS 3.7 database, export its `DATABASE_URL`, and apply production migrations first. API/privacy, export/restore and all-groups runs require that variable explicitly:

```bash
pnpm --filter @openmapx/api exec drizzle-kit migrate
```

The ingestion group runs the Transitous Python worker directly. In a Python environment, install its production dependencies first:

```bash
python3 -m pip install --require-hashes -r apps/transitous-runner/requirements.txt
```

Run the export group with:

```bash
pnpm test:database export-restore
```

### Crash-point suite

Use the [crash-point runbook](apps/api/src/services/__tests__/crash-points/README.md) for the disposable Linux environment, role isolation and failure diagnosis. The suite needs an isolated database server, passwordless sudo and Linux namespaces.

The group inventory lives in `scripts/database-test-groups.json`. The database CI contract discovers opt-in suites and checks that every suite has exactly one owner and that Vitest selects exactly those files. Register new database suites there; do not add another command that silently falls outside required CI.

Conventions:

- **Co-locate** tests as `*.test.ts(x)` next to the code (or a sibling `__tests__/`). Web/React and `packages/core` hook tests get jsdom automatically; a node-only test that lives under `apps/web` can opt out with a `// @vitest-environment node` pragma.
- **Use the shared toolkits** rather than re-rolling mocks: `@openmapx/integration-framework/testing` (`createMockIntegrationContext`, `fakeHttpClient`, `loadFixture`), `apps/api/src/test` (`buildTestApp`, `createDbMock`, `mockRequireAuth`), and `apps/web/src/test` (`createFakeMap`, `renderHookWithQuery`, `mockNextIntl`).
- **Integration providers**: stub the HTTP layer (`vi.stubGlobal("fetch", …)` for global-fetch providers, or `fakeHttpClient` through a mock context) and assert the mapped output against a captured fixture. Pull pure mappers out and test them table-driven; prefer adding `export` to a helper over moving it.
- **Capability contracts** are enforced repo-wide by `apps/api/src/services/__tests__/provider-contract-conformance.test.ts`: a provider that declares a capability must implement its method.

### Code style

- Biome handles formatting and basic linting; configuration lives in `biome.json`. Don't reformat unrelated code in a feature PR.
- `pnpm lint` also reads `biome.project.json`, which adds the rules that make Biome read the whole repository first: import cycles and floating promises. Leave such rules out of `biome.json`, so that `pnpm exec biome check --write <files>` answers at once while you edit.
- Biome cannot parse Markdown or YAML, so Prettier owns exactly those two extensions and nothing else (`.prettierrc.json`, `.prettierignore`). One tool per file type, so the two never format the same file. Generated documents are excluded, because their generators compare the committed bytes.
- TypeScript everywhere. Avoid `any`; prefer `unknown` plus a narrowing type guard at the boundary.
- Avoid em and en dashes in application text, comments and documentation. Use a short sentence, a comma or parentheses. Keep ordinary hyphens and exact names or notices from a source. The UI can use compact ranges and missing-value markers. In documentation, write ranges with “to” and use words for missing values. Never separate facts with a middle dot. Follow [the UI examples](docs/docs/developer/ui-guide.md#several-facts-together) for labels. Run `pnpm check-code-hygiene` to check tracked files. It also runs in `pnpm check:policy`.
- Don't add divider comments (`// ----` or `// ====`).
- Add a comment only when the _why_ is non-obvious. Let well-named identifiers explain _what_ the code does.

### Commit messages

Commit messages and PR titles use [Conventional Commits](https://www.conventionalcommits.org), enforced by commitlint via Husky and by the `pr-title` GitHub Action.

Examples:

```text
feat(transit-irail): add support for Belgian long-distance services
fix(routing): handle empty Valhalla isochrone response
docs(readme): clarify community integration install flow
```

### Release information

| Change                                                                                      | Required release information                                   |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Qualified public package artifact or consumer contract                                      | Covering Changeset, or a specific non-release explanation      |
| Product breaking change, migration, significant security impact or required operator action | Committed product release-note fragment                        |
| Ordinary product feature or fix                                                             | Clear PR description, curated into product release notes later |
| Internal maintenance                                                                        | Usually neither                                                |

Check [the public package list](scripts/public-packages.json). A change to a shipped README, schema, scaffold, bundled private dependency or resolved build dependency can affect a public package. Run `pnpm exec changeset` and name every affected qualified package. Describe what changes for consumers. Keep private packages out of the selection.

The integration and web SDKs are ignored until their first publication. Explain the unpublished-package exception in the PR. See [Package releases](docs/docs/developer/package-releases.md) for versioning, schema generation and publication.

For work that leaves delivered artifacts and behavior unchanged, put a specific explanation under **Release and upgrade impact**. For example, `No package release: Only the test runner configuration changed. The published files and consumer behavior stay the same.` CI checks the current diff. A pending Changeset from another PR does not cover it.

For important product effects, add a fragment following [release-notes/README.md](release-notes/README.md) and declare its categories in the same PR section:

```text
Product impact: migration, operator-action
```

The allowed categories are `breaking`, `migration`, `security` and `operator-action`. Ordinary product work needs no marker or fragment. Database migration SQL changes require migration information automatically. A breaking change to an SDK API report requires breaking information that tells extension developers what to change; see [Extension compatibility](docs/docs/developer/extension-compatibility.md#changing-an-sdk-export). Keep embargoed security details private under [SECURITY.md](SECURITY.md). Maintainers review classification, bump correctness, instructions and no-release explanations; CI cannot prove their semantic accuracy and does not introduce another required reviewer.

Release preparation combines the fragments with merged PRs in a versioned page. See [Product releases](docs/docs/developer/product-releases.md).

## Pull request workflow

1. Discuss substantive work in an issue. A small, well-defined fix can go straight to a PR. Create a branch from `main` in your fork or the shared repository.
2. [Update the existing guide](docs/docs/developer/documentation.md) when your change affects a reader's task. Remove obsolete steps and check the examples and links.
3. Run the [required checks](#quality-bar) and open a PR with a [Conventional Commit title](#commit-messages). Workflows from external forks need maintainer approval before they run.
4. Check the CI results, address review comments and keep the final title, description and attribution accurate. They become the squash commit message. PR builds do not publish releases.

### Descriptions and visual evidence

Explain the problem and the resulting behavior. Link related work and use closing keywords only if the PR completes the issue. Describe how to repeat your checks, what you observed and which checks remain. Distinguish local results from hosted CI, live provider responses, device tests and deployed behavior. Follow the [release information rules](#release-information) before combining or dropping unused template sections. Put long logs in a collapsed section or link to a durable public copy.

Write natural paragraphs without manual line wrapping. Preserve intentional Markdown breaks, code, tables, diagnostic logs and attribution.

Changes that visibly affect the OpenMapX application UI need screenshots prominently in the PR description. Documentation and configuration changes with no visible UI effect need no screenshots. Show labeled before/after views for existing behavior, with comparable data and viewports. Show an after view with context for a new surface. Include affected states and relevant mobile/desktop views. Capture the real result, inspect the images, and redact personal data, credentials and private locations. A recording can supplement screenshots for interactions.

Use the GitHub CLI to upload images. Reference their paths in the body so they appear beside the explanation.

```bash
gh pr create --body-file /tmp/pr-body.md --attach ./before.png --attach ./after.png
# For an existing PR:
gh pr edit 123 --body-file /tmp/pr-body.md --attach ./after.png
```

After upload, inspect the rendered description and hosted images. Local paths and expiring CI artifacts are not delivered evidence. If an attachment command fails, check whether the PR or some assets already exist before retrying.

### AI assistance and accountability

You can use AI tools and coding agents for authorized work. You are responsible for understanding the change, checking its accuracy, verifying it and responding to review. The same checks and screenshot requirements apply. Report only what you observed. Preserve meaningful provenance and credit quoted AI output where relevant. No AI declaration, footer or list of tools or models is required. Answer honestly if asked.

### Branch protection and review

All changes to `main`, including maintainer changes, go through a PR. Independent approval is optional. Required checks must pass and every review conversation must be resolved. Address the finding, explain a disagreement or agree on a follow-up before resolving a thread. Approval to run a fork workflow is separate from code review.

Branches do not have to be updated after every merge to `main`. Choose **Merge when ready**. The merge queue tests the PR on top of `main`, including the recovery database groups that PR runs leave out, and squash merges it when those checks pass. Post-merge CI checks the result again. Repair a failing `main` before unrelated merges continue. Administrator bypass is reserved for documented emergencies through a PR. See the [protection runbook](docs/docs/developer/repository-governance.md) for required checks and recovery.

## Licensing and the CLA

OpenMapX uses a two-license split: the product is AGPL-3.0-or-later and the reusable libraries are Apache-2.0. See [LICENSING.md](LICENSING.md) for the full breakdown.

Read the [individual Contributor License Agreement v3](CLA.md) before signing. You keep ownership and your moral rights. You can discuss an idea, share a draft or review a PR without signing. Tell us when a draft is ready for inclusion.

The steward can offer proprietary licenses for your work. Under [Section 2](CLA.md#open-source-commitment), the steward must publish the source of the parts they use by the first merge, distribution, license grant or use in a service offered to others. That includes a patch used in a hosted service even if the PR never merges. Other changes can stay private where the applicable licenses allow.

### Signing once

When CLA Assistant asks, open the [archived terms](https://github.com/OpenMapX/openmapx/blob/e1a1d7a218d15dac8ad9bd14ceda5230350df218/agreements/v3.md). If you agree and have permission to contribute, post the following sentence as a comment on the PR, on its own.

```text
I have read and agree to the OpenMapX CLA v3 (5e86451923a3).
```

Your comment and signature record are public. Opening a PR alone doesn’t sign the CLA. You sign once per repository and version. Your signature covers the changes you’ve submitted for inclusion in your open PRs, subject to the rule for reopened PRs below. Each time you choose to submit another change, including a later commit, you accept the terms for that change. You don’t have to contribute again.

If you signed an earlier version, sign v3 before your open PRs merge, even if the old check is green. If the check stays red, comment `recheck` or ask a maintainer for help.

Once you sign v3 publicly, earlier versions stop applying between you and the steward to anything you submit or discuss afterwards. The steward agrees to stop relying on earlier moral-rights waivers, including for pending and previously accepted work. From then on, the steward’s promises about publishing your source, keeping it available and passing on responsibility for the project also cover your previously accepted work. You grant no new rights over that work. Earlier signatures stay with their original agreements.

### Whose work is in the PR?

- List co-authors and identify third-party material, its source, license, attribution and restrictions. Obtain any employer permission first. Contact the maintainer before submitting work that needs a corporate agreement.
- Before applying a review suggestion, ask the reviewer to submit the change themselves. They can also link to the exact suggestion in a PR comment and explicitly submit it under v3. Check that they’ve signed. If the bot misses a reviewer or co-author, ask them to make a commit under their own account or open a separate PR.
- If someone reopens a PR that closed without merging, each contributor must confirm in a comment which changes they’re resubmitting under v3. You can also submit the work in a new PR. If you’ve signed v3, you don’t need to sign again.
- For a confidential security fix, follow [SECURITY.md](SECURITY.md). Even for an emailed patch, record your acceptance privately with the steward before use. Identify the fix, the archived agreement and the public revision you started from. Agree on any disclosure delay in writing.

## Reporting security issues

Report suspected vulnerabilities privately through [SECURITY.md](SECURITY.md) before opening a public issue or PR.

## Code of Conduct

By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
