---
title: Privacy requests and erasure
description: Set up privacy casework, handle a data export, check external sources and verify account erasure.
---

# Privacy requests and erasure

Use **Admin → Privacy → Privacy requests** (`/admin/privacy`) to handle access and portability requests. The operator is responsible for identity checks, responses, deadlines and coordinating with processors. Use your own legal assessment of the [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj), [access guidance](https://www.edpb.europa.eu/documents/guideline/guidelines-012022-on-data-subject-rights-right-of-access_en) and applicable local law.

## Initial setup

In **Privacy setup**, enter the controller's name, postal address, privacy contact, jurisdiction and supervisory authority. Declare additional data sources and review case retention (three years by default). Configure **Settings → Email** and send a test. Environment overrides appear locked. Changes to the displayed mail service can take a minute to appear.

Check both language versions of `/privacy` against your deployment. Set the [public contact and service details](../install/configuration.md#privacy-and-retention) and review the notice before accepting users or changing a service.

### Review the privacy notice

**Legal basis and contact.** Confirm who controls the processing, how to reach them, whether you need a data protection officer or representative and which legal basis applies to each purpose.

The notice assumes Article 6(1)(b) covers the processing necessary to provide a requested service, including public review uploads. Verify that assumption for your service, including use without an account. A publication request confirms the content and licence. For reviews revealing health information or other special categories of data, separately assess which Article 9(2) exception applies. See [the distinction between a contract and consent](https://www.edpb.europa.eu/system/files/documents/files/file1/edpb_guidelines-art_6-1-b-adopted_after_public_consultation_en.pdf#page=7).

**Device storage.** Review optional storage, shared devices and evidence of consent. The browser stores cloud search choices. The scope sent to the server identifies the offer and account. Anyone with those details can compute it. In Germany, see [§ 25 TDDDG](https://www.gesetze-im-internet.de/ttdsg/__25.html) and [§ 38 BDSG](https://www.gesetze-im-internet.de/bdsg_2018/__38.html).

**Recipients and transfers**

- Name the operators of any separate services, including private AI servers, controlled search and routing endpoints, identity and email services, managed Dawarich, extensions, backups and infrastructure logs. State the purposes, data, location, retention periods or deletion criteria and how to exercise rights. Verify your processor agreements. Check extension notices even after disabling a feature. Preserve necessary disclosures about earlier processing when removing an extension.
- Identify each transfer outside the EEA, including onward transfers. Give the destination, applicable adequacy decision or other transfer mechanism and how to obtain a copy of the safeguards. Verify the recipient and scope before relying on an adequacy decision. A provider's address, an API approval or a publication checkbox alone cannot establish a lawful transfer. See the [Commission's adequacy decisions](https://commission.europa.eu/law/law-topic/data-protection/international-dimension-data-protection/adequacy-decisions_en) and [EDPB guidance on derogations](https://www.edpb.europa.eu/system/files/documents/files/file1/edpb_guidelines_2_2018_derogations_en.pdf).
- Test with the features you enable and compare actual requests with the named recipients. Resolve missing notices and transfer arrangements before enabling the affected service. Adapt the policy if your legal bases, audience or practices differ. Notify affected users of material changes in advance and obtain fresh consent where needed. Publishing the page does not send notifications.

### If exports are blocked

`PRIVACY_CONFIGURATION_INCOMPLETE` means an export lacks a valid controller name, postal address, contact email, jurisdiction or supervisory authority. Find the missing detail in **Needs attention**.

**Download my data** still opens a linked case. Look for `privacy-setup-incomplete` under **Events**. Correct the settings, then tell the requester to download again. Only they can complete that download. In the meantime the case remains open and its deadline keeps running.

Keep `infra/docker/secrets/secrets-key` safe. It protects the details used to identify assisted requesters.

## Access and portability requests

### Self-service download

The account holder selects **Download my data** in account settings. The app requires a sign-in within ten minutes, including any configured second factor. A fresh sign-in verifies identity for this case and can link the download to an existing assisted request of the same kind.

OpenMapX streams the ZIP directly to the browser. Large sources can use a temporary encrypted file during collection. The server keeps case records without retaining the archive. An interruption leaves the case in progress so the person can try again.

The archive includes account-owned OpenMapX data, disclosure information and the timeline connection record when present. The operator checks managed location history separately. It excludes other people's case details, sharing tokens and traffic or hazard reports signed in the browser without an account link. **Download browser data** creates a separate local JSON file with selected preferences and offline-map metadata. It excludes credentials, sessions and raw maps.

### Working a case in Privacy requests

1. **Register the request.** For assisted intake, enter the actual receipt time, type and exact identifier. For an inaccessible or deleted account, avoid creating a replacement. A matching account ID can preserve records without giving the account access or notifying it. Check the original deadline and controller time zone.
2. **Verify identity.** An assisted case starts `open`. Check the person's identity and any representative's authority independently. Choose **Verify identity** and record a reason. If the person instead verifies through their account and downloads the archive themselves, you cannot use that proof to export their data to someone else.
3. **Review Tasks.** Investigate each [source requiring manual review](#operator-held-sources). A download alone can leave a case `in_progress`. Resolve each task with an action and reason.
4. **Deliver a response.** For a manually verified, linked account use **Download export**. Sign in again for this case, download once and send through the agreed secure channel. If the case has only an email or other reference, answer it manually. On HTTP 409 (`SUBJECT_LOCATOR_CONFLICT`), verify the subject independently and answer manually. For a deleted account, verify the exact ID even if no conflict is reported.
5. **Record the decision.** Use `waiting_on_requester` when you need more information. Record the actual notification time before extending a deadline. The app limits extensions to two calendar months after the original deadline. Close the case only when all tasks are resolved. Refusal requires a reason and confirmation. After a version conflict or account deletion, reload before acting.

Requesters with an account receive acknowledgment and status notifications. Administrators receive alerts for new cases and reminders for approaching or overdue deadlines. Check **Events** for the recorded decisions.

OpenMapX retries failed email for a day, as it does for [alerts](./monitoring.md#notifications). It drops obsolete reminders and status messages. A restart just after the mail server accepts a message can lead to duplicate delivery.

If sending fails or delivery cannot be confirmed, **Needs attention** links to the case. Check the deadline and [mail provider](../install/configuration.md#email), then contact the person another way. Accounts without email addresses, such as some OpenStreetMap or Mapillary accounts, receive no email.

### Operator-held sources

Check application logs, Redis controls, data job attribution, [retained backups](#manual-backup-export-for-a-privacy-request), off-host processors and pending extension erasures. The archive identifies sources you need to check independently. Review collection failures such as `limit_exceeded` before responding.

**Managed Dawarich.** For `managed-dawarich`, check whether the instance holds a [managed timeline](../guides/dawarich.md) for the person, even if they have disconnected it. If there is no match, record the reason on the task. An external Dawarich account belongs with its own operator.

For a match, verify the OpenMapX account ID against the OpenID Connect subject in Dawarich. An email address alone is insufficient. Preserve relevant records for the request, use Dawarich’s own export for that account and check the result against the request scope and cutoff.

Review pending jobs, attachments and shared or family records separately. Withhold credentials, webhook secrets, private URLs and other people’s data. For portability, supply the eligible records as JSON Lines, as listed in the OpenMapX report. Deliver the reviewed files through the agreed secure channel and record the outcome before closing the task. Keep location data out of case notes.

**Extensions.** A task named `extension:<id>` means the export omitted that extension. Check the archive's README and the case reason. An extension can be disabled or absent, lack an export handler, fail, time out after 30 seconds or exceed 8 MiB. Repair it and let the person download again, or provide the verified account's data through an authorized review of the extension's `ext_<id>` schema.

A later incomplete export can reopen the task and a completed case, restoring retention holds.

For `extension-erasure-pending`, an existing account has no pending deletion. For a deleted account, query with the exact ID as a bound parameter and resolve outstanding erasures before closing the task.

```sql
SELECT integration_id, attempts, last_error, requested_at
FROM subject_erasure_pending WHERE subject_user_id = $1;
```

### Manual backup export for a privacy request

Only extract data after verifying the case and deciding which retained backups are in scope. Never restore into production to answer a request. The backup can contain other people's data and the keys to stored credentials.

<details>
<summary>Export from an isolated scratch database on Linux</summary>

Choose a trusted, unexpired [verified backup](./backup-and-restore.md#creating-a-backup) of the OpenMapX database. This example uses `weekly`. Run from the instance directory as the deployment account with Docker Engine and OpenSSL. Use one shell. Stop if a command fails, except while waiting for the database to start.

Check that the container and volume names below are unused. The database accepts local connections without a password. Keep the parent directory at `0700`, disable networking and mount no production credentials, journal or keys. Untrusted database expressions could run as the scratch database superuser.

```bash
SNAPSHOT=infra/docker/backups/weekly
POSTGIS_IMAGE=$(docker inspect --format '{{.Image}}' openmapx-postgis)
SCRATCH=$(mktemp -d)
mkdir "$SCRATCH/socket"
docker run -d --name openmapx-privacy-scratch --network none --shm-size 1g \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  -v openmapx-privacy-scratch-data:/var/lib/postgresql \
  -v "$SCRATCH/socket":/var/run/postgresql \
  "$POSTGIS_IMAGE"
docker exec openmapx-privacy-scratch pg_isready -h 127.0.0.1 -U postgres
```

Repeat the last check until the final server accepts connections. Load the dump without production roles.

```bash
docker exec openmapx-privacy-scratch createdb -U postgres -T template0 openmapx
docker exec -i openmapx-privacy-scratch pg_restore \
  --exit-on-error --no-owner --no-privileges -U postgres -d openmapx < "$SNAPSHOT"/postgis__*.dump
```

Change to a [prepared checkout](../developer/development-setup.md) matching the running release. Set `ACCOUNT_ID` to the verified account ID, `CASE_ID` to the case UUID and `RECEIVED_AT` to the original receipt time in ISO 8601 format. Provide the public `LEGAL_*` settings and applicable `RETENTION_BACKUP_DAYS`. Never source production secrets.

This example requests an access export. Use `--kind portability` or `--kind access_and_portability` when appropriate. For German output add `--locale de`.

```bash
pnpm --filter @openmapx/api exec tsx scripts/privacy/export-from-database.ts \
  --socket-dir "$SCRATCH/socket" --database openmapx --user postgres \
  --kind access --received-at "$RECEIVED_AT" \
  --subject "$ACCOUNT_ID" --case "$CASE_ID" --out "$SCRATCH/backup-export.zip"
```

Review omissions in the ZIP. Inspect relevant `ext_<id>` schemas manually and check managed Dawarich in its own scratch database. Deliver only the reviewed response through the agreed channel and record the result on the case.

Verify ownership before removing the scratch container and volume. Check the printed path before deleting the private directory and its ZIP.

```bash
docker rm -f openmapx-privacy-scratch
docker volume rm openmapx-privacy-scratch-data
printf '%s\n' "$SCRATCH"
```

</details>

## Operational checks

Check overdue cases, notification health and `privacy_export_failures`. An open case can preserve matching records beyond normal expiry. Completion or refusal releases those holds. A closed case can stay longer if a staff member involved in it has an open request. Case cleanup runs hourly.

The API checks other retention periods daily. Allow for backlogs and investigate `Declared retention prune failed`. Expired sessions, tokens, client assertions and expiring share links normally clear 30 days after expiry. Unmatched offline-package records expire 30 days after creation. Normal retention is 365 days for administrative receipts and 1,095 days for disclosure records. The latest receipt per account and integration remains available.

## User erasure

Before deletion, verify identity and scope. Ask the person to remove any public Mangrove reviews they want to retract while they still hold the signing key. Confirm which external processors also need action.

Delete through account settings after a recent sign-in, or use **Admin → Users → Delete**. Direct SQL bypasses the API's erasure journal and offline cleanup.

1. Confirm sign-in fails and account-owned resources are gone. Privacy case and audit events can remain with account references cleared. Refresh open cases before acting.
2. Check journal completion without exposing its contents. An unavailable journal stops the deletion. If the database rolls back after the journal write, the account can still exist but a later restore will replay the erasure. Investigate any incomplete request. Never fabricate a completion record.
3. Check **Needs attention** for extension failures. **Erasure pending** means an extension still owes a deletion. Repair, update, re-enable or reinstall it. The host refuses to remove the extension or purge its data until the deletion is done. OpenMapX retries registered handlers after reload and daily. A disabled or uninstalled extension can still hold data. Review separately any storage outside its registered schema and handlers.
4. If an extension **blocks account deletion**, the database rolled back. The owner must correct the blocking foreign key or remove the affected data and schema. Uninstalling while keeping data leaves the key in place. Retry deletion after the correction.
5. Check browser and device storage separately. The app attempts local cleanup, but browsers can block it and an operator cannot clear other devices remotely.

### External systems

Deleting an OpenMapX account removes the connection to Dawarich. Location history stays in the separate Dawarich account. For managed Dawarich, have an authorized operator verify the exact account in the `dawarich-app` Rails console and follow the installed release's deletion procedure (`destroy!`). Record completion without copying location history. Forward other processor requests and explain which independently controlled public records remain.

### Backups

Align `RETENTION_BACKUP_DAYS` with your published retention period and check independent off-host copies. Existing backups still contain personal data. Keep the current journal and key with your recovery materials. [Restore](./backup-and-restore.md#restoring) replays retained requests before the API can resume. Test this on a disposable recovery host.

Keep `infra/docker/state/api/erasure/journal.jsonl` as a regular single-link `0600` file in a `0700` directory. Its `infra/docker/secrets/erasure-journal-key` must be a regular single-link `0444` file owned by the configured `ERASURE_JOURNAL_KEY_UID`. If a crash leaves `journal.jsonl.lock`, first prove that no API, restore or compaction operation is active. Only then remove the stale empty lock directory.

After restore, orphaned offline-package records can remain for the 30-day retention period. Package files contain area extracts without an account reference and stay on disk until Data Manager evicts or invalidates them.
