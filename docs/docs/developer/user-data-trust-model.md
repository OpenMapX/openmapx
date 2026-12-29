---
title: "Protect account data"
description: "Classify private fields and verify access, encryption, export, backup and erasure boundaries."
---

# Protect account data

Ordinary synchronized content is **not end-to-end encrypted**. The API and operators with application or database access can read saved places, vehicle profiles and shared snapshots. TLS protects transport when configured. Server-held keys protect selected credentials against a database-only disclosure. Passkeys authenticate users without changing how their saved content is stored.

## Protection classes

| Class                           | Examples and handling                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public                          | Submitted OpenStreetMap edits and public Mangrove reviews. Keep private drafts and credentials separate.                                                          |
| Server-required secrets         | Password hashes, sessions, OAuth tokens and integration credentials. Hash verification-only values and use server-held encryption when the plaintext is required. |
| Server-readable private content | Account fields, places, vehicles and shared snapshots. Verify ownership and limit retention and processor access.                                                 |
| Transient inputs                | Search text, trip endpoints, navigation positions and timeline queries. Justify and bound any cache or persistence.                                               |
| Client-encrypted content        | Locally managed Mangrove signing keys. A delegated signer has a different trust model. A compromised web origin can attack an unlocked key.                       |

Parking pins and notes stay in browser storage across sign-out. Include them in the browser download only.

A [shared arrival](../features/directions.md#share-your-arrival) lives only in the memory of the API process, so it is in no database, backup or privacy export. Whenever the share is updated or read, the API looks up the sign-in that made it in the database, and forgets the share once that sign-in is gone. Anyone with the link sees the account name, the latest position, the destination, the means of transport and the arrival time. The link's token cannot change them.

A separate key can: it updates or ends this one share and does nothing else. The device keeps it with the trip, in IndexedDB in a browser and in SQLite in the installed app, until the share or the trip ends. The key of an interrupted trip is deleted with that trip when it is discarded, or when OpenMapX next opens more than 24 hours after its start. In a browser, anyone who can use the same browser profile and any script of the instance can read the key. In the installed app, only the app can. Keep the key, the token and positions out of logs, diagnostics, stored command replies and persistent caches.

A bearer link gives anyone holding the token access until expiry or revocation. Document that transition when private content becomes shareable. Review both the server projection and the browser's handling after sign-out or an account switch.

## Maintainer review checklist

For each new or changed field, record:

- Its protection class, purpose, ownership and readers, including operators and external processors. Identify the server work that requires plaintext.
- Every storage location: database, browser or device, logs, metrics, caches and backups. Keep secrets and private inputs out of public cache entries and log projections; document any intentional retention.
- The access checks and explicit response/export projections. Authentication alone does not establish ownership. Encryption with a server-held key does not establish end-to-end confidentiality.
- Retention, expiry and deletion behavior for live rows, client state, processor copies and backups. Deleting a live row does not rewrite existing snapshots; operators must control backup access and expiry and apply erasure handling during restore.
- Consistency with the processing registry and the English/German privacy disclosures. Add verification for the relevant ownership, disclosure, redaction and deletion boundaries.

### Changes to client encryption

Before expanding client encryption, identify the exact fields and remaining metadata. Obtain product agreement on losses or replacements for server-side search, sharing, support, recovery and synchronization. Specify storage, authenticated device enrollment, directory rollback protection, revocation, key rotation, envelope limits, interoperable encoding and migration or rollback of existing plaintext.

Prototype recovery and permanent-loss flows on every supported client, including a non-passkey fallback. Test with reviewed libraries and cross-client vectors, malicious clients, revoked devices, restore, deletion and lost recovery material. Require independent security review of the protocol, residual metadata, implementation plan and claims before rollout. Never generalize protection of one field to the whole account.

## Privacy export boundary

Privacy exports use reviewed projections of controller-held data. A registry entry declares the purpose, legal basis, origin, recipients, retention, portability decision and secret policy. A collector must then use an ownership-first projection and a bounded, repeatable-read snapshot. It may emit metadata about secrets, but never secret material, bearer tokens, password hashes, private keys or artifact keys.

## Source classes

- **OpenMapX live database:** explicit account, authentication, content, vehicle, sharing, timeline, mobile and audit projections.
- **Managed Dawarich:** the OpenMapX archive includes the timeline connection when present. An operator must [check the timeline separately](../administration/data-subject-requests.md#operator-held-sources), even after disconnection. Match the account ID to the OpenID Connect subject, use Dawarich’s own export for matching records and record the outcome of the task. An unavailable service cannot establish that there are no records.
- **Retained backups:** not searched or extracted per person. The operator handles a request for backup data manually, as described in [Export personal data from a backup](../administration/data-subject-requests.md#manual-backup-export-for-a-privacy-request).
- **External/off-host sources:** operator tasks the administrator checks outside OpenMapX and resolves with a reason code.
- **Browser-only data:** a local allowlist export, kept separate from controller-held data.

## Integrity and authorization

The API keeps no reusable download. The API collects automated sources and builds every archive member before the response starts; the ZIP then streams straight to the client. Large sources wait in a short-lived spool encrypted with a per-process key and are removed when the download ends. A self-service download requires a recent interactive sign-in; an administrator export for an assisted case requires a one-time, purpose-bound administrator reauthentication. Reusable URLs are not supported.

## Completeness

Every catalogue source is reported in the response: collected, reviewed by an operator, or unavailable with a reason. Short-lived categories that may have expired before collection are named in the response report, and retained backups are handled manually by the operator. An export does not authorize an automatic GDPR-compliance claim. See [Data-subject requests](../administration/data-subject-requests.md#operational-checks) for deployment prerequisites.
