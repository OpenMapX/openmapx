---
impacts: [breaking, migration, operator-action, security]
---

## What changes

The fresh beta baseline stores approved remote extension operations. Requests now require a current approval for the operation and destination. Changed provider or account details can invalidate previous approvals. Retained road observations still require permission to use their data. Incomplete results cannot establish a clear road.

## Who is affected

Operators enabling hosted providers or installing extensions, authors of extensions that make remote requests, and clients consuming road conditions.

## Required action

Install the beta on empty storage. Keep development databases and backups separate. Review each provider, including MBTA if you use it for station facilities. For an installed remote service, save the [version-specific declaration](https://docs.openmapx.org/administration/community-extensions/) before approving discovery, status and queries separately. Repeat the review after changes. Treat HTTP 503 as unavailable and partial or truncated road results as incomplete.

Extension developers with a fixed upstream must use `ctx.http` and supply a [static source declaration](https://docs.openmapx.org/developer/building-an-external-extension/#approve-a-static-source) for the operator to approve. The grant supports uncredentialed GET queries at one public HTTPS origin per integration. Replace calls to `fetchJson` or `safeFetch*` that need this grant.
