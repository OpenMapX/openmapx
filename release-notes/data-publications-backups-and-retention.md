---
impacts: [breaking, migration, operator-action]
---

## What changes

Data Manager publishes a rebuilt search index, notable places, Overture release, OSM POI snapshot or set of matching links by renaming the new copy into place and dropping the old one afterwards. Searches can continue during publication. A regional nearby-places build keeps the last good generation live if a source changes during the build.

Automatic rollback snapshots preserve published search and place data. They omit unpublished and replaced copies, unfinished nearby places candidates and the contents of the matching workspace and embedding cache. A publication can time out after about two minutes waiting for a snapshot. A concurrent publication can also cause the snapshot to fail.

The API now deletes, once a day, the records whose period the privacy
catalogue declares: sessions, administrator confirmations, OAuth tokens and
client assertions 30 days after they expire, administrative receipts after
one year (the newest receipt for each integration and account stays),
disclosure records after three years, share links and parked locations 30
days after their expiry, and offline-package records that match no existing
account 30 days after they were recorded. A record covered by the retention
hold of an open privacy request stays until the request closes. The catalogue,
the privacy page and the export copy state these periods.

Data-manager's runtime schemas changed: points are indexed `geometry`
columns, H3 cells are `bigint`, nearby places keep every generation in one
partitioned table, the embedding cache lives in its own schema
`overture_embeddings` and survives Overture releases, and runtime indexes are
named after their table. The API's migration baseline gained the indexes the
retention task prunes by.

## Who is affected

Every database and data volume created by an earlier development build. No
released installation exists. Operators who schedule backups or rebuilds.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore. Rebuild the datasets after installing. Schedule updates outside large publications and [retry interrupted work](https://docs.openmapx.org/administration/backup-and-restore/#backups-during-data-publications).
