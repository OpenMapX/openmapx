---
title: User erasure operations
description: Verify account deletion, backup expiry and restore replay, and handle external Mangrove and Dawarich data.
sidebar_position: 8
---

# User erasure operations

Use this runbook after an authorized account deletion. For a self-service
request, the person deletes their account in settings after a recent sign-in; for an administrator-led
request, verify identity and scope before using **Users → Delete**. Keep a
separate record of processor and off-host work that OpenMapX cannot perform.

OpenMapX account deletion removes live account-owned rows through database
cascades and clears every other column that names the account through a
foreign key or the database's erasure trigger, which runs on every deletion of
an account row: from the app, from the restore replay or from plain SQL. The
trigger deletes pending verification challenges: rows whose value is the
account ID, rows for the account's email, the emailed sign-in, email
verification, password reset and email change codes for that address, and
the codes sent to a new address the account asked to change to. Another
account's challenges stay, including those for a longer address that contains
this one. It also deletes persisted log entries that mention
the account's ID or its email as a whole address (in any letter case, but not
a longer address that contains it), pending administrator confirmations of account
actions and the sessions the account impersonated as an administrator. It
clears the account from data jobs it started. Audit events and privacy case
events may remain for accountability, but the deleted actor's ID, IP address,
user agent, target ID and matching details are cleared. The API also removes the
account's offline-package records, which name it only by a keyed hash. Once the
account row is deleted, and before that transaction commits, the API durably
appends an HMAC-pseudonymised request to the erasure journal. If the journal is
unavailable, the transaction rolls back and the deletion fails without
pretending that it succeeded. A deletion the database refuses, for example
because of an extension's foreign key, leaves no request in the journal; the
API checks deferred keys and constraints before it writes the request, so this
holds for them too. A failure after the request is written, such as the server
stopping or an error between the journal write and the commit, rolls the
deletion back but leaves the request in the journal. The account then still
exists, and a later restore of a backup erases it, because the restore
replays every request in the journal. The deletion had been asked for, so the
restore errs on the side of erasing.

Extensions that keep data about people register a handler that erases it.
The trigger records the deleted account once for each such extension, also
while the extension is disabled, failed, held back by safe mode, left out by
the loader or uninstalled with its data kept. The API then asks each running
extension to erase the account's data: right after the deletion, after every
reload of the integrations and once a day. The deletion itself never waits
for an extension. A record stays until the extension reports success, so an
extension that is not running, fails or does not answer within 30 seconds is
asked again later; accounts whose erase failed least often go first, so one
account that keeps failing does not hold up the others.

The administration's attention list shows "Erasure pending in _extension_"
whenever records are waiting and the extension either failed to erase (with
how many accounts wait, how often erasing failed and the latest failure code when available) or
cannot erase now (with the reason, for example that it is disabled or failed
to load, and how many accounts wait). The item disappears once nothing is
pending for that extension. The record holds the deleted account's ID,
extension, request time, attempt count and a host-defined failure code.
`erase_failed` means the handler failed, `erase_timeout` means the deadline
passed and `erase_stalled` means that call is still pending at retry.
The host omits the handler's error text from both the record and the item.
The process log reports the integration ID, failure code and error class.
These diagnostics stay out of the admin log. The upgrade clears older error
text without resetting attempt counts.

The record is removed without an erase only when the extension runs without
a handler (an update dropped it) or its data is removed. The API log then
says how many owed erasures were dropped and why, and the item is resolved.

If an extension's foreign key refuses an account deletion, the deletion is
rolled back and the account stays unchanged; the person is told that an
installed extension keeps the account from being deleted. The API log names
the key, its table and schema, and the attention list shows "_extension_
blocks account deletion" with the same. The key must be changed to
`ON DELETE CASCADE` or dropped, by an update of the extension that owns the
table or of the extension whose migration added the key; removing the
extension alone keeps its schema and the key. The item resolves itself at
the next daily check once the key no longer refuses deletions (you can
acknowledge it before); then ask the person to delete the account again.

Delete accounts in the app. Deleting with plain SQL as `openmapx_api`
(`DELETE FROM "user" WHERE id = …`) runs the same trigger but not the API's
journal entry or offline-package cleanup. `TRUNCATE "user"` fires no row
trigger and leaves all of this behind.

After the server confirms self-service deletion, the browser attempts to clear
React Query state, OpenMapX IndexedDB data, offline packages, Cache Storage and
local/session storage. Browser restrictions or storage errors can prevent parts
of that cleanup; manually clear the app or site data when verification is needed.
The operator cannot remotely erase storage on other devices, which also need
local cleanup.

## Access and portability requests

The account settings **Your data and access request** section downloads an
Article 15 copy together with the Article 20 portable data. The response
deadline is recorded when the request is received. A fresh sign-in (including
configured MFA) is required for each download. The archive streams straight to
the browser and is never stored on the server, and no download link is sent by
email.

The archive covers explicit OpenMapX projections and connected managed Dawarich
data when that processor responds. Other controllers, off-host backups,
operator logs and unavailable sources appear as reviewed omissions or tasks.
Each running extension that keeps data about people is asked for it, and its
answer is filed under `extensions/` in the archive; the README names the
extensions asked and their files. An extension that may hold data about the
person but could not be asked does not stop the download: one that is not
running, offers no export, is no longer installed while its data is still in
the database, fails, does not answer within 30 seconds or answers with more
than 8 MiB. The README lists it under "Extensions that could not be asked"
with the reason and says that the operator has been asked to provide the
data, and the manifest records it with a reason code. The case gets an
operator task named `extension:<id>` whose public code is that reason, so it
cannot be completed until you resolve it: provide the person with the
extension's data (from its `ext_<id>` schema, or by repairing the extension (a
disabled extension is enabled again with **Enable** under
**Admin → Extensions → Installed**) and letting the person download again),
then resolve the task. The
API log has one line per extension left out, with the case ID, integration ID
and warning code. For export failures the API logs a fixed cause code and
omits the extension's exception text. The cause `timed_out` means the
handler missed its deadline. A later attempt logs `previous_call_pending`
if the same handler is still running.
The **Download browser data** action is a separate local JSON supplement: it
contains only an allowlisted preference snapshot and offline-map metadata, not
cookies, sessions, credentials, caches or raw map archives.

Account deletion keeps the privacy case records, which are needed to account
for the response, and marks every request of the deleted account as such.
This includes cases that reference the account only for preservation. Deletion
increments the case version, updates the timestamp and clears the account
references. Reload a case before acting on an older version.
Nothing else about the case survives: there is no stored archive or evidence
file to delete. A restore replays the same change for an account deleted after
the snapshot.

A request for data held in backups is answered manually with the
[manual backup export](./backup-and-restore.md#manual-backup-export-for-a-privacy-request).

## Backups

Keep `RETENTION_BACKUP_DAYS` aligned with the period disclosed in your privacy
notice (default 30). The operations agent prunes at startup and daily, every
successful backup also prunes, and ordinary restore refuses expired archives.
If release update history is unreadable, local expiry pruning stops to protect
recovery backups and expired copies can remain until you repair the records
and rerun pruning.
An interrupted release revert can keep and restore its pre-update backup past
expiry until the database restore completes. Resume it promptly. Restore
also verifies the journal/key binding, refuses a backup older than journal
coverage, and replays every retained erasure request after loading the OpenMapX
database: it deletes each matching account row as `openmapx_api`, which runs
the erasure trigger with the API role's rights. The replay cannot derive the
offline-package key hash, so restored offline-package records of an erased
account remain until their 30-day retention ends: the API's daily retention
deletes offline-package records that match no existing account 30 days after
they were recorded. That includes every record under an earlier offline-package
principal key once the key is rotated. The package files stay on disk until the
Data Manager evicts or invalidates them; they are area extracts that name no
account. Journal compaction advances the coverage floor when old requests
are discarded; increasing backup retention later cannot make those older
backups safe to restore again. When `api`
is running, restore requires `--stop-running`; it keeps the API offline until
that replay succeeds and leaves it stopped if replay fails.

Copy these three items together for disaster recovery and protect them at least
as strongly as the database:

- `infra/docker/backups/`
- `infra/docker/data/erasure/journal.jsonl`
- `infra/docker/secrets/erasure-journal-key`

Off-host storage needs its own lifecycle rule. OpenMapX cannot prune a copy it
does not control.

The journal must be a regular, single-link `0600` file in its protected `0700`
directory. The key must be a regular, single-link `0444` file owned by the
configured `ERASURE_JOURNAL_KEY_UID`; generated Compose supplies that UID.
For local development, set it to the actual key-file owner. Reads reject
symlinks, oversized files and metadata changes during the read.

Journal writes and compaction use `journal.jsonl.lock` to prevent a deletion
request from being lost during atomic compaction. If a process is forcibly
killed, it can leave that empty lock directory behind. First confirm no API,
restore, or compaction operation is active; only then remove the stale directory
and retry. Account deletion and restore fail closed while the lock exists.

## External systems

Mangrove reviews are public, signed records outside the OpenMapX database. A
user should delete reviews through the review controls before deleting the
OpenMapX signing key. Account deletion cannot retract them afterwards.

A connected or managed Dawarich account and its location history are a separate
data store. Disconnecting or deleting OpenMapX removes only the encrypted
connection. For the currently pinned managed Dawarich release, an authorised
operator must use the Dawarich Rails console in the `dawarich-app` container,
locate the exact account, review the match, and call `destroy!`; follow the
Dawarich release documentation and take care not to target another user. Record
completion in the controller's request ticket without copying location history.

For any other configured processor or external integration, forward the erasure
request where the operator is the controller, document the response, and tell
the user which independently controlled public data cannot be removed by
OpenMapX.

## Verification checklist

1. Confirm the account can no longer authenticate and no `user` row remains.
2. Confirm account-owned API resources return no records.
3. Confirm journal append/completion succeeded without exposing its protected
   contents. An incomplete pair requires investigation; do not insert completion
   records by hand. Journal identifiers are HMAC-pseudonyms, not raw user IDs or
   emails.
4. Run `openmapx backup prune --retention-days <configured-days>` and verify
   off-host lifecycle rules.
5. Complete any Dawarich/processor action and communicate the external Mangrove
   boundary.
6. Check the attention list for "Erasure pending in …" items. Each one means
   an extension still holds data of deleted accounts. Act on what it says:
   repair it, or remove and reinstall a disabled one, or remove its data; the API
   asks a running extension again. The list covers only extensions that
   registered a handler: data an extension keeps through tables that cascade
   from the account is deleted with the account, and data in tables a
   migration created outside its own schema is neither erased nor shown.
   While the API has not started, or before its first run after a restore,
   the list is not yet up to date.

For a recovery drill, restore a retained backup in a disposable deployment and
verify that replay removes the erased account before the API resumes. This is a
runtime check; inspecting the journal or reading a saved test receipt does not
establish restore safety for the current deployment. See
[Backup and restore](./backup-and-restore.md#restoring).
