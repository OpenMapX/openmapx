---
impacts: [breaking, security, operator-action]
---

## What changes

Restoring the OpenMapX database ends all link and list sharing. It clears stored provider approvals, including online maps, hosted fallback and satellite proxy permission. A fresh host also drops provider approvals from the recovery kit's environment file. Saved lists and trips remain with their owners as of the backup.

## Who is affected

Operators restoring the OpenMapX database or reverting an update, people who shared lists or routes and their recipients. Restoring other services alone leaves these permissions unchanged.

## Required action

Keep the instance isolated during recovery. Check current environment overrides before restarting clients. Review provider destinations, credentials and terms before approving services again. Verify that old links no longer open. Ask owners to check their saved data and issue new links or invitations where needed.
