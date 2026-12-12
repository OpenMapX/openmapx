---
impacts: [security, migration]
---

## What changes

The API retries unfinished extension disables every five minutes, even when browsing the catalog postpones the next feed request. This includes containers left running after an enable rolls back. Updates that restore a retained secret declaration require confirmation. Updates keep the validated integrations active through the database commit. Enabling rolls back if an integration is missing or fails to load. A database migration extends name claims to bind kept data to the extension publisher and trust level. Malformed catalog versions no longer prevent listing installed extensions.

## Who is affected

Operators of installations with community extensions.

## Required action

Reinstall from the same catalog document or, for a direct installation, the same full manifest URL. Purge kept data before switching publishers or trust levels. Purge permanently deletes that data. Check the admin overview for selected services that still require disabled services. Remove those dependencies from the selection. Check Activity for persistent failures and restore access to the operations agent if necessary.
