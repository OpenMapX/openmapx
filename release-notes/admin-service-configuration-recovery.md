---
impacts: [breaking, operator-action]
---

## What changes

Service administration requests reject malformed values and extra fields before the requested effect.

- `POST /api/admin/services/{id}/action` accepts only an `action` of `start`, `stop`, `restart` or `apply`.
- For `POST /api/admin/services/bulk-action`, select services using `serviceIds`, `presetIds` or both. The `start`, `stop` and `restart` actions require a nonempty selection. Only `build` accepts the optional booleans `continueOnError` and `all` and the string `region`. A build requires a selection or `all: true`.
- Credential writes (`PUT /api/admin/services/{id}/credentials/{key}`) accept only `{ "value": "nonblank secret" }` and preserve the secret's bytes. Config writes (`POST /api/admin/services/{id}/config`) require `{ "config": { ... } }` with a JSON object under `config`. The manifest still determines which fields you can set and what values they accept.

Failed service configuration activation can restore saved overrides only while
that request still owns the exact database row version. Later edits are retained.
A failed or uncertain activation remains an error and does not promise restoration
or successful host activation.

Data operations now queue validated raw form input and normalize it again at
execution. Full Update Pipeline requests with country filters can reach the typed
update operation; previews and audit details remain normalized.

## Who is affected

Administrators changing service configuration or running data operations,
especially Full Update Pipeline jobs with a nonempty countries filter.
Administrative scripts and external API callers that omit the targets of an action or send extra fields or malformed action, credential or configuration values must also update their requests.

## Required action

Before upgrading, update affected administrative callers to send the accepted shapes above. Remove unsupported fields and use JSON booleans and arrays. Correct rejected requests before retrying.

After a failed configuration change, inspect the saved settings and applied host
state before deciding how to reconcile them. A newer saved edit may have prevented
restoration; an unknown host outcome is not evidence that activation failed.

Previously queued jobs containing normalized countries arrays remain invalid.
Inspect their outcome before explicitly submitting a new intended operation if
needed. This correction does not convert queued jobs, retry them automatically,
or require a database migration or cache reset.
