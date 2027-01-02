# OpenMapX coding-agent instructions

## Documentation

Before editing documentation or changing how people use, operate or extend OpenMapX, read [Write and check documentation](docs/docs/developer/documentation.md).

- Find the reader's task. Update the existing guide, remove obsolete steps and link to it from other pages. Add a page, sidebar entry or README section only for a distinct reader need.
- Reread the whole section when a task changes. Keep the usual path and its success check together. Put special cases beside the step they affect or link to the relevant reference. Keep warnings before the action that needs them.
- Describe current supported behavior in plain language. Use the names people see in the product and keep Markdown paragraphs unwrapped. Avoid middle dot separators and em or en dashes. Write numeric ranges with “to”. Keep implementation history, milestone dates and test results out of instructions.
- Link to advanced reference material from introductory guides. Use manifests, schemas and generated references for facts they already cover. When integration metadata or disclosures change, run `pnpm -C docs directory` and review the generated diff.
- Preserve security, privacy, attribution, licensing and recovery guidance when simplifying. Verify instructions against the implementation, keep incoming links working and inspect the rendered result.

## Integration changes

Read the [integration system](docs/docs/developer/integration-system.md) for host,
provider and attribution contracts. Use the [built-in integration guide](docs/docs/developer/writing-an-integration.md)
for in-tree features and the [external extension guide](docs/docs/developer/building-an-external-extension.md)
for installed community extensions; built-in integrations may import host internals;
installed integrations import only `@openmapx/integration-sdk` and `@openmapx/web-sdk`.

- Access host services through `IntegrationContext`. Use its HTTP client (or an
  `HttpClient` injected from it) for credentialed, quota-bound, binary or tile requests
  and `upstreamRuntime` for quota-bound acquisition; preserve source-policy controls.
  `fetchJson` is for public, unkeyed JSON from a fixed host, `safeFetch*` for URLs from
  data or configuration when its feed-specific policy or download helpers are needed.
  `ctx.http` also blocks non-public addresses and pins DNS on every hop; only the
  installed integration's resolved services from the same extension package and
  addresses an administrator entered in a URL setting are exempt. Built-ins retain
  resolved-service access. Switching an integration on is the consent to its requests:
  never add a list of providers, an approval or a built-in's ID to host code.
  Raw `fetch` is refused by `pnpm check-provider-http`.
- Keep integrations' web-host imports within the focused `@/integration-api/...` surface.
- A change to anything the SDK packages export changes their API report: run
  `pnpm api-report:generate` and review the diff. During beta a breaking SDK change
  is allowed but needs a `breaking` release-notes fragment telling extension developers
  what to change (see the [compatibility policy](docs/docs/developer/extension-compatibility.md)).
- For statically declared upstreams, update manifest source/privacy metadata and
  source-ID-keyed localized disclosures together. Credit the sources that supplied the result.

## UI changes

Read [Build consistent UI](docs/docs/developer/ui-guide.md) before changing a screen, legend or
map popup. Use its shared parts and theme values. `pnpm lint` rejects typed text sizes, corner
radii and colours in component styles.

## API changes

Read the [API surface contract](docs/docs/developer/api-surface.md) before changing
routes, authentication declarations or request/response schemas.

- Register core routes through `registerCoreRoutes`. Keep `declareRouteAuth` beside the
  runtime guard it documents; that helper records metadata and does not enforce access.
- Integration `registerRoute` calls need literal method and path strings for static extraction.
- Regenerate the committed OpenAPI document with route changes and inspect its diff.
  Fastify response schemas alter serialization and can drop undeclared fields, so verify
  client-visible behavior when adding or changing them.

## Host operations

Run Docker and host operations through the host CLI and host timers. No application service may mount the Docker socket or registry credentials or expose a host control listener. See the
[host-authority gate](scripts/check-ops-authority.ts). For service definitions and
configuration changes, follow the [service manifest contract](docs/docs/developer/service-manifest.md).

## Scope and shared machines

- Keep read-only investigations read-only. When an experiment needs changes, use an isolated checkout and disposable data within the authorized scope.
- Keep Git hooks and signing enabled. Fix a failing check or report the blocker.
- Stop only processes you started for the task. Track their process IDs or container IDs and verify ownership before cleanup. Avoid broad process-name matches.
- Keep follow-up work within the requested scope. Explain any behavior you remove, including changes made while resolving conflicts. Merge, deploy or publish releases only with explicit authorization.

## Verification

Select checks and shared test fixtures from [Contributing: Quality bar](CONTRIBUTING.md#quality-bar)
and the affected packages' current scripts. Verify the affected runtime and report which
checks ran, including any database, browser or native-device verification left unperformed.

Other agents may share this machine. Run the tests of the files you changed, one heavy command at
a time, and leave complete suites, database groups and image builds to CI unless the change is
about them. [Testing](CONTRIBUTING.md#testing) has the commands.

Before every push to a pull request, run `pnpm lint`, `pnpm check:policy` and
`pnpm check-release-information` as [Contributing](CONTRIBUTING.md#quality-bar) describes.
A push starts the whole pipeline on shared runners, and a failed `lint` job cancels the
rest of its run. Collect your changes into one push instead of several.

## Pull request writing and visual evidence

Use the concise prompts in [Contributing](CONTRIBUTING.md#descriptions-and-visual-evidence).
For changes that visibly affect the OpenMapX application UI, capture and inspect the
actual rendered result. Documentation-only changes do not require screenshots. Put
screenshots near the explanation in the PR:
comparable labeled before/after for existing behavior, contextual after views for new
surfaces, and relevant changed states/viewports. Recordings supplement screenshots.

Use `gh pr create/edit --body-file ... --attach ...` to upload images and rewrite
referenced local paths to hosted assets. Inspect the final description and each hosted
image after upload; local paths are not delivered evidence. A partial upload can still
create/edit the PR, so read back its state before retrying. Report unavailable platform
checks accurately; a local preview does not establish native GitHub form acceptance.

Own the accuracy and verification of authorized AI-assisted work. No declaration or
model inventory is required; preserve meaningful provenance and never invent results.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
