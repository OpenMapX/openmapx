---
description: Configure privacy operations and handle access and portability requests.
sidebar_position: 4
title: Data-subject requests
---

# Data-subject requests

People start Article 15 access and Article 20 portability requests from Account
settings or the published privacy contact. Operators handle cases at
`/admin/privacy`, which requires an `admin` account. The deployment owner
remains responsible for controller facts, processor instructions, deadlines and
independent review. A working export is not a compliance certificate.

## Request states

Every request is in one of five states:

| State                  | Meaning                                                      |
| ---------------------- | ------------------------------------------------------------ |
| `open`                 | Received; the requester's identity is not yet verified       |
| `in_progress`          | Identity is known and the case is being worked               |
| `waiting_on_requester` | The operator asked the requester for something               |
| `completed`            | Answered, or withdrawn by the requester (reason `withdrawn`) |
| `refused`              | Refused with a recorded reason code                          |

Allowed moves: `open` to `in_progress`, `waiting_on_requester` or
`refused`; `in_progress` to `waiting_on_requester`, `completed` or `refused`;
`waiting_on_requester` to `in_progress`, `completed` or `refused`. `completed`
and `refused` release the case's retention holds. `refused` is final, and so
is `completed` with one exception: when the person's export finishes after the
case was completed and had to leave an extension's data out, the system moves
the case back to `in_progress` (reason `export-incomplete`) with an operator
task for that extension, and puts back the retention holds the completion
released until the case is closed again. Every move is recorded as a case event
with its reason code.

## Self-service download

A signed-in person selects **Download my data** in Account settings. The API
accepts the export only after a recent interactive sign-in (within ten minutes,
including a configured second factor). Otherwise it answers
`FRESH_SIGN_IN_REQUIRED`; the web app sends the person through a new sign-in
and continues the download when they return. That fresh sign-in is the
identity proof, so a self-service request starts `in_progress`.

The export creates the request, or reuses the person's active one of the same
kind, including an assisted case an administrator linked to the account, collects
every source and then streams the ZIP archive straight to the browser with
`Cache-Control: private, no-store`. Nothing is stored on the server. While the
archive is assembled, large sources pass through a short-lived encrypted spool
in the temporary directory with a per-process key; it is removed when the
download ends. If the download is interrupted, the request stays
`in_progress` and the person can download again.

The archive contains the full scope and the Article 15(1) information:
purposes, categories, recipients, retention, sources, rights and the
supervisory authority. Sources that only an operator can check
(`application-logs`, `redis-subject-controls`,
`data-manager-trigger-attribution`, `backup-retained-copies`,
`off-host-processor-sources` and `extension-erasure-pending`) do not block the
download; the report lists them as checked separately by the operator.

The `extension-erasure-pending` task concerns the erasures extensions still owe
a deleted account. For an account that still exists nothing can be pending:
resolve the task with a reason such as `account-exists`. For a deleted account,
look up what is still owed:

```sql
select integration_id, attempts, last_error, requested_at
from subject_erasure_pending where subject_user_id = $1;
```

Each row names an extension that still holds data about the person. Include
that in your answer, have the extension erase it (repair it, or remove and
reinstall a disabled one, or remove its data, as the attention list's "Erasure
pending in …" item says), and
resolve the task with a reason such as `extension-erasure-pending` or
`no-extension-erasure-pending` when the query returns no rows.

## Working a case in Privacy requests

Open **Privacy requests** at `/admin/privacy` with a real administrator
session. A version conflict retains your current draft, reloads the case and
requires another explicit confirmation.

- **Identity:** a self-service request is proven by the fresh sign-in. An
  assisted request linked to the person's account can be verified the same
  way: ask them to sign in and select **Download my data**. The fresh sign-in
  verifies the open case of the same kind (recorded as an `identity_verified`
  event with reason `account_session`), moves it to `in_progress` and
  downloads the export for that case. Otherwise, check the requester's
  identity outside OpenMapX (for example by letter), then record **Verify
  identity** with a reason code. This moves the case from `open` or
  `waiting_on_requester` to `in_progress`. A representative's authority is
  checked the same way and recorded in the reason code.
- **Operator-held sources:** each request has one task per source that only an
  operator can check. Check it outside OpenMapX and resolve it with one action
  and a reason code. A self-service request stays `in_progress` after the
  download until every task is resolved. An export that could not include an
  extension's data adds a task `extension:<id>` whose code says why
  (`extension-not-loaded`, `extension-not-installed`,
  `extension-no-export-handler`, `extension-handler-failed` or
  `extension-export-too-large`); see
  [User erasure operations](./user-erasure.md#access-and-portability-requests)
  for what to do. A later export that leaves the extension out again opens the
  task again. Opening these tasks is recorded in the case history as
  `export_incomplete` and raises the case version. If you completed the case
  while the export was still collecting, the case returns to `in_progress`
  (a `status_changed` event with the reason `export-incomplete`), so it shows
  up among the open cases again; on a refused case the export is refused
  instead.
- **Deadlines and decisions:** inspect the original deadline and controller
  time zone. Record the actual notification time before extending a deadline;
  extensions cannot exceed two calendar months after the original deadline.
  Completion requires every task to be resolved, and refusal requires
  confirmation. Completing or refusing notifies a requester who has an account.
- **Export for an assisted request:** after a manual **Verify identity**,
  **Download export** streams the same archive for the case's subject account.
  It needs a fresh, purpose-bound administrator sign-in (`privacy.export`) for
  that case, used once. A case verified by the account holder's own sign-in
  cannot be exported by an administrator: that sign-in proves who holds the
  account, not who sent the request, and the account holder already received
  the archive themselves. An assisted request that names someone only by email
  or another reference has no account to export; answer it manually.
- **Backups:** retained backups are not searched automatically. Follow the
  [manual restore runbook](./backup-and-restore.md#manual-backup-export-for-a-privacy-request)
  and resolve the `backup-retained-copies` task with its outcome.

Capability hints do not grant authority. Every mutation and byte response
checks the current server state. Both download routes check for refusal again
after collection, even when every extension responded. If the case was refused,
the API discards the archive before streaming and leaves the administrator's
sign-in proof unused. Completion during collection still allows an archive
with no missing extensions. A self-service download can complete a case only
if no task is open when the API locks the case for completion.

## Notifications

Requesters with an account receive an acknowledgement, an email each time their
request waits on them or its deadline is extended, and an email when it is
completed or refused. Each active administrator receives an alert for every new
request, including assisted requests without a subject account, and one
reminder per deadline when it is near or past; an extension's new deadline gets
a new reminder. Emails contain no request identifiers, links or
personal data.

## Initial setup

Sign in as an administrator and open **Privacy setup** at
`/admin/privacy-setup`. Enter the controller's name and postal address,
request contact, jurisdiction and supervisory authority. Configure the existing
email provider and use its explicit test action to check delivery. Review the
case retention (3 years by default) and declare the deployment's additional
sources. Environment values override saved settings and appear locked in the
editor. Public legal pages refresh their cached facts within about a minute.

Assisted requests store the requester's locator encrypted with the API's
secrets key (`infra/docker/secrets/secrets-key`). No other key or storage
volume is needed.

## Operational checks

Configure the controller facts, privacy sources and retention settings before
the first request; an incomplete configuration answers exports with
`PRIVACY_CONFIGURATION_INCOMPLETE`. Investigate stale cleanup or notification
health, export failures (`privacy_export_failures`) and overdue cases. Case
retention cleanup runs hourly.

Once a day, at startup and then every 24 hours, the API also deletes the
records whose period the catalogue declares:

| Records                                                                                  | Deleted                          |
| ---------------------------------------------------------------------------------------- | -------------------------------- |
| Sessions with their sign-in assurance, and administrator confirmations (`auth-sessions`) | 30 days after they expire        |
| OAuth access and refresh tokens (`auth-oauth-tokens`)                                    | 30 days after they expire        |
| OAuth client assertions (`oauth-client-assertions`, not personal)                        | 30 days after they expire        |
| Disclosure records (`disclosure-events`)                                                 | 1,095 days after the disclosure  |
| Account, sign-in policy and integration receipts (`administrative-receipts`)             | 365 days after they were made    |
| Share links with an expiry date (`share-links`)                                          | 30 days after they expire        |
| Parked locations with a parking time limit (`parked-locations`)                          | 30 days after the limit passes   |
| Offline-package records that match no existing account                                   | 30 days after they were recorded |

It deletes in batches of at most 500 rows and at most 200 batches per table and
run, so a backlog clears over several days without long locks. The newest
receipt for each integration and for each account stays whatever its age: the
integration page shows it as the last application. Offline-package records are
matched against every account only when one is older than 30 days; the scan
then walks all old records, 500 keyed hashes per batch, to the end. Records
under an earlier principal key count as orphaned too, so rotating the key
deletes them 30 days after they were recorded, and the package files of a
deleted record stay on disk until the Data Manager evicts or invalidates them. A record a
retention hold of an open case covers stays until the case closes. A failure is
logged as `Declared retention prune failed` and retried the next day.

## Intake

The API records receipt time, locale, time zone, request type and a response
deadline. A request creates its case, the operator-held source tasks and
retention holds that keep matching source rows until the case closes.
An exact account ID supplied for assisted intake can hold records without giving
the account access to the case or notifying it. Deleted accounts and IDs that do
not resolve at intake stay unlinked. Cases without an account reference do
not suspend account retention or closed-case cleanup. Existing cases receive no new
preservation links. The subject's own export includes cases matched through
the preservation reference.

If you also link an account, an exact account ID must match that link.
You can still supply an email address alongside an account link. For older
cases with an encrypted account ID and a link still present at upgrade time,
the migration stores a digest of the case ID and linked account ID. If the
IDs conflict, downloads return HTTP 409 (`SUBJECT_LOCATOR_CONFLICT`), even
if the account is later deleted. The self-service message asks the person
to contact the operator without revealing account details. Verify the subject
independently and respond manually.

If the linked account was deleted before the upgrade, OpenMapX cannot check
for a conflict. Manually verify the subject and exact account ID before
downloading an export for such an assisted case.

Short-lived categories, such as sign-in verifications, sessions and rate-limit
controls, may expire under their own retention between the request and the
export; the response report names them.

The OpenMapX export uses one repeatable-read database snapshot. It includes
explicit, ownership-filtered OpenMapX projections and data from a connected
managed Dawarich instance. Independent controllers, off-host systems and
operator-held sources are never represented as searched.

Frozen shares include list names, icons and saved place details, including
place IDs and contributor receipts, or route waypoints, preferences and
schedules. The export omits link tokens and hashes the target ID. A live
link has no frozen content.

Dawarich family location requests appear only for the requester and target.
Family invitations include only those sent by the person or addressed to
their Dawarich email when it matches their verified OpenMapX address.
The API sends a request-specific digest for this case-insensitive check.
Invitation rows omit addresses and tokens.

If a value exceeds a collector limit, such as 65,536 characters in a string
or 10,000 elements in an array, collection fails with `limit_exceeded`
instead of returning shortened data. Track geometry can exceed 10,000
vertices within the entry byte and record limits.

A staff member's own export lists what they did on other people's privacy
cases (registering a case, verifying an identity, decisions, extensions, task
resolutions and exports) and the case alerts sent to them, under
`privacy-case-handling-attribution`. Each entry names only the event, its time,
the request type, for a status change the status set, and a pseudonymous case
reference: the person a case concerns,
the locator, reason codes and other case details stay out. The report states
the configured periods of the audit log, finished admin jobs, application logs
and privacy cases rather than the catalogue's defaults.

Traffic and hazard reports are not part of any export. They are signed with a
key whose private part stays in the reporting browser, and they are never
linked to an account, so they cannot be found for a person; the privacy page
describes them.

A closed case also stays past its retention while a staff member who acted on
it, or was alerted about it, has an active request, so that request's export
still lists the staff member's handling of the case.

Use the intake form for inaccessible or deleted accounts. Supply the exact
locator and the actual receipt time; do not create a replacement account. Case
updates use versions and idempotency keys; reload after a conflict rather than
applying a stale decision. Do not use free-text scans to match a person.

## Browser-only supplement

The **Download browser data** action creates a separate local JSON file. It
contains only an allowlisted preference snapshot and offline-map metadata. It
is never uploaded; cookies, sessions, query caches, credentials and raw map
archives are intentionally excluded.

## Operator checklist

1. Confirm the request scope. For an assisted request, check the identity
   outside OpenMapX and record it with a reason code.
2. Check every operator-held source and resolve its task with a reason code.
3. For an assisted request with an account, download the export and send it
   through the agreed channel.
4. Complete the request, or record a refusal with its reason.
5. Retain only the case records required by the configured legal retention.

## Legal references and review boundary

This implementation is a technical aid and does not replace a controller’s
legal assessment. Operators should review the current text of the [GDPR
(Regulation (EU) 2016/679)](https://eur-lex.europa.eu/eli/reg/2016/679/oj), in
particular Articles 12 (transparent communication), 15 (access), 20
(portability), 23 (lawful restrictions) and 30 (records of processing), before
enabling a deployment-specific workflow.

The response and redaction design follows the [EDPB Guidelines 01/2022 on the
right of access](https://www.edpb.europa.eu/documents/guideline/guidelines-012022-on-data-subject-rights-right-of-access_en).
The [CJEU judgment in C-487/21 (Österreichische Datenschutzbehörde and
CRIF)](https://curia.europa.eu/site/upload/docs/application/pdf/2023-05/cp230071en.pdf)
addresses when a faithful copy of source material is necessary, while [CJEU
judgment C-154/21 (RW v Österreichische Post)](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A62021CJ0154)
addresses information about actual recipients. For German deployments, also
check the applicable [BDSG provisions, including Section
34](https://www.gesetze-im-internet.de/bdsg_2018/BJNR209710017.html), and
document the reason for any restriction or refusal.
