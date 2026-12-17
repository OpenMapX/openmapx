---
impacts: [operator-action]
---

## What changes

After an interrupted volume archive, the next manual backup or scheduled check restarts the service the backup stopped. Services that were already stopped stay stopped.

## Who is affected

Operators who run manual or scheduled host backups.

## Required action

To recover before the next timer check, run `openmapx backup run-due` from the instance directory. This also runs any scheduled work that is due. Check `openmapx services status` and `openmapx backup list`. Take a new backup if needed. Interruptions from older versions have no record of which service was running and still require manual inspection.
