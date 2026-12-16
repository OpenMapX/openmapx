---
impacts: [security, migration]
---

## What changes

The API checks for unfinished extension disables every five minutes, even when browsing the catalog postpones the next feed request, and names `openmapx ext disable <id>`, which finishes them. This includes containers left running after an enable rolls back. A disable requests removal of known containers even if the status check or selection read fails. If the agent refuses one removal, the API attempts the others and reports the first refusal in Activity. The admin overview flags disabled services selected through the environment and keeps dependency warnings visible during cleanup. Updates that restore a retained secret declaration require confirmation. Updates keep the validated integrations active through the database commit. Enabling rolls back if an integration is missing or fails to load. A database migration extends name claims to bind kept data to the extension publisher and trust level. Malformed catalog versions no longer prevent listing installed extensions.

## Who is affected

Operators of installations with community extensions.

## Required action

Reinstall from the same catalog document or, for a direct installation, the same full manifest URL. Purge kept data before switching publishers or trust levels. Purge permanently deletes that data. Check the admin overview for selected services that still require disabled services. Remove the dependent services from the selection. If you set `OPENMAPX_ENABLED_SERVICES`, remove disabled services and their dependents from that variable in `infra/docker/.env` and run `openmapx compose up` on the host. Check Activity for persistent failures and restore access to the operations agent if necessary.
