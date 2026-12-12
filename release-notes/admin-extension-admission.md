---
impacts: [breaking, security, operator-action]
---

## What changes

Extension preview, install, update and worker execution block a critically
flagged extension until its advisory is cleared, for every version up to the
advisory's `maxVersion` (see `extension-manifest-contract.md`). A queued job is
checked again before installation effects. Removal remains available.

Direct manifest URLs resolve using the validated manifest identity at community
trust. Catalog identity, version and digest checks remain enforced. Preview has
an independent one-request/30-second bucket; install and update share their own
bucket at the same limit. Unknown dependency failures use bounded public messages
and safe diagnostics.

Administration requests now reject unknown keys, wrong types, explicit JSON null
and empty effective install selectors. Optional update/refresh bodies may be
absent; refresh accepts only an empty object when supplied. Remove requires the
data choice (see `extension-store-lifecycle.md`). ID keeps precedence over a
second manifest URL selector.

Installed inventory remains available when optional catalog enrichment fails.
Its `hasUpdate` field is now nullable: null means update comparison is unavailable,
not that the installed version is current. Catalog-list `hasUpdate` remains boolean.
Browser and CLI show unavailable comparisons explicitly; a failed browser refetch
retains the last inventory with a warning and removal controls, without allowing
updates based on stale metadata.

After a rollback, Local integrations still shows the digest of a structurally
valid standalone integration that needs a newer protocol. Administrators can
remove it with the usual ownership and digest checks. It stays disabled, and
new installations still require compatible protocols.

## Who is affected

Deployment administrators and custom clients of the extension administration API,
including operators attempting an update of a critically flagged extension.

## Required action

Update custom clients to send canonical request fields and handle installed
`hasUpdate: null` as unknown, without enabling update. Wait for a critical
advisory to be cleared before attempting another deliberate install or update;
remove the extension if appropriate. Treat HTTP 202 as queued acceptance and
check Activity for completion. Respect 429 `Retry-After`; do not automatically
retry mutations.

The internal operator CLI now previews before install/update. Run
`pnpm openmapx ext preview <idOrUrl>` to inspect the full commit, effective
host/container ports, bind addresses/protocols, source trust and security rating
(including deployment variables and factors), and the grants, settings and
database roles described in `extension-service-grants.md`. Preview may fetch
and stage repositories. Deliberately supply the inspected fingerprint with
`ext install <idOrUrl> --confirmation <fingerprint>`, which every install needs,
or `ext update <id> --confirmation <fingerprint>` after previewing that same
catalog ID, which an update needs when it asks for anything new. Because
install, and update with `--confirmation` or `--set`, obtain another preview, respect the
one-preview-per-30-seconds limit after `ext preview`; a 429 exits without
retrying. Wait for `Retry-After` before a deliberate new invocation.

Missing or mismatched confirmation exits nonzero before the write. A moving
snapshot requires a new explicit preview and deliberate review. There is no
`--yes` bypass, automatic fingerprint consent, mutation retry or job watcher;
the worker still enforces the inspected snapshot. Direct URLs remain community
content. Reads have 30-second deadlines and preview/writes 180 seconds, including
response bodies. Timeout leaves an uncertain result and does not cancel host
work: check Activity before deliberately retrying. Invalid responses and failures
produce safe stderr and a nonzero exit. No data migration or cache version change
is required.
