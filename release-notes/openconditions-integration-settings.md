---
impacts: [breaking, operator-action]
---

## What changes

The built-in `openconditions` and `crowd-reports` integrations no longer read
`OPENCONDITIONS_URL`, `OPENCONDITIONS_OPERATOR_TOKEN`,
`OPENCONDITIONS_CONTRIBUTIONS_URL` or `OPENCONDITIONS_RELAY_TOKEN`. They reach
OpenConditions only through the installed `openconditions-ingest` and
`openconditions-contributions-api` services that the service registry
resolves. Their tokens are now integration settings: `operatorToken` for
`openconditions` and `relayToken` for `crowd-reports`. Both settings are
stored as secrets. A relay token shorter than 32 characters still stops
`crowd-reports` from starting.

## Who is affected

This affects every installation that set any of the four variables in
`infra/docker/.env`. Nothing reads these entries any more. If the operator
does nothing after upgrading:

- Reads from OpenConditions run in public scope, so the restricted sources
  disappear: fuel stations, car parks and charge points whose licence keeps
  them from public redistribution are no longer shown.
- Crowd-report enrollments from every user share the enrollment limit of one
  client address at the contributions service, the API's own: ten enrollments
  a minute for the whole instance. Report and vote limits count per reporter
  and are unaffected.
- A URL that pointed at an OpenConditions instance outside the installed
  services is no longer used. Without the installed `openconditions-ingest`
  service, `openconditions` registers nothing. Without the installed
  `openconditions-contributions-api` service, every crowd-reports route
  answers 502.

Crowd reporters start with a new reporting identity after the upgrade, because
the browser now keeps it under the extension's own storage names. The old key
stays in the browser until its site data is cleared.

## Required action

1. After upgrading, open Admin -> Integrations.
2. Store the operator token as the `operatorToken` setting of
   `openconditions`. Use the value the ingest service holds as its
   `OPENCONDITIONS_OPERATOR_TOKEN` credential.
3. Store the relay token as the `relayToken` setting of `crowd-reports`. Use
   the value the contributions service holds, at least 32 characters.
4. Once an installable OpenConditions release (0.9.0) is available, make sure
   both OpenConditions services are installed and enabled, so the registry
   resolves them.
5. Delete the four `OPENCONDITIONS_*` entries from `infra/docker/.env`.
