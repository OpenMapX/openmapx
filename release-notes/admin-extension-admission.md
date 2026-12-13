---
impacts: [breaking, security, operator-action]
---

## What changes

Host review and the worker both check critical advisories before allowing installation or update. Versions above an advisory's `maxVersion` remain eligible. Removal remains available. A direct manifest URL receives community trust. Catalogue identity, version and digest checks still apply.

Installed inventory remains available when optional catalogue enrichment fails. The installed `hasUpdate` field can be null when comparison is unavailable. The catalogue list still returns a boolean. **Local integrations** is read-only. The host operator manages standalone code.

## Who is affected

Host operators, administrators and clients of the extension administration API.

## Required action

Follow the [host review steps](../docs/docs/administration/community-extensions.md#use-the-cli). Pass the fingerprint for every extension package install and update. If the review changes, inspect the new version and access before continuing. Check **Admin → Activity** for queued package jobs before retrying. Treat `hasUpdate: null` as unknown.

For a [standalone integration](../docs/docs/administration/community-extensions.md#standalone-integrations), verify the archive’s SHA-256. If the host command loses its reply, check **Local integrations** and the host audit before trying again.
