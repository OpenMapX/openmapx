---
impacts: [breaking, operator-action]
---

## What changes

Service credential writes (`PUT /api/admin/services/{id}/credentials/{key}`) reject malformed values and extra fields before the requested effect. They accept only `{ "value": "nonblank secret" }` and preserve the secret's bytes.

Data operations now queue validated raw form input and normalize it again at
execution. Full Update Pipeline requests with country filters can reach the typed
update operation; previews and audit details remain normalized.

## Who is affected

Administrators running data operations, especially Full Update Pipeline jobs
with a nonempty countries filter, and administrative scripts that write service
credentials with extra fields or malformed values.

## Required action

Before upgrading, update administrative callers that write service credentials to send the accepted shape.

Previously queued jobs containing normalized countries arrays remain invalid.
Inspect their outcome before explicitly submitting a new intended operation if
needed. This correction does not convert queued jobs, retry them automatically,
or require a database migration or cache reset.
