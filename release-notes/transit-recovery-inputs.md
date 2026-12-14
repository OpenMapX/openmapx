---
impacts: [operator-action]
---

## What changes

Instance backups now include the default transit feed overlay and the selected Transitous and GBFS catalogue versions. A fresh host restores the pair before starting services. Generated timetables, downloaded feeds and pending catalogue proposals stay out of the kit.

## Who is affected

Operators who edit transit feeds or select catalogue versions. An invalid default overlay or an unreadable catalogue selection can prevent an instance backup.

## Required action

Take and verify an instance backup after editing feeds. Keep private source files and any overlay outside the default location safe separately. Use an empty instance directory to [rebuild on a new host](https://docs.openmapx.org/administration/backup-and-restore/#rebuild-on-a-new-host). Check the recovered selection before rebuilding transit data.

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.
