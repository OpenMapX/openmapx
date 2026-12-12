---
impacts: [breaking, migration]
---

## What changes

System → Updates still shows the pinned release. The admin API and SDK no longer offer the action that always refused to clear it. The database migration removes this job type from Activity and leaves audit history intact.

## Who is affected

Administrators and clients that used the retired operation are affected. The migration expects no jobs of this type, since the API refused the request before queuing a job.

## Required action

Remove calls to the retired operation. To clear a pin on a source installation, run `pnpm openmapx compose release --clear` from the checkout. The installed launcher requires a pinned release.
