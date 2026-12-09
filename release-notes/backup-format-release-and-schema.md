---
impacts: [breaking]
---

## What changes

Backup manifests start at backup format 1. A manifest lists the backed-up
services as `services` (`id`, `version`) and every file as one flat
`components` list: a `database` dump (`.dump`, with its PostgreSQL user and
database), a `volume` archive (`.tar.gz`, with its Docker volume name) and, in
an instance backup, the `recovery-kit` (`recovery-kit.tar`, with the erasure
journal's coverage) and the `extension-state` (`extension-state.tar.gz`, with
the installed extensions and their versions), each with its size and SHA-256.
It also records its `scope` (`instance` or
`services`), its `labels`, its `expiresAt` and the SHA-256 fingerprints of the
secrets key and the erasure journal key (`keys`), never the keys themselves.
Every reader, in the CLI, the release helper and the operations agent, reads a
manifest through one parser. It ignores fields and labels it does not know,
keeps components of a kind it does not know aside (a full restore of such a
backup is refused, a restore of named services is not) and refuses a manifest
of a newer format, naming the release to restore it with.

A manifest records the release the installation had applied (`release`: its
id, its manifest digest and its registry digest `ociDigest`, or `null` when the
configuration pins none) and the newest migration the OpenMapX database had
applied (`databaseMigration`: `tag` and `when`, or `null` when the backup holds
no `postgis` dump). `tag` is `null` when neither the applied release nor the API
migration journal names the migration; the backup is still taken, since a
restore compares only `when`. Without a pinned release, backups and restores
that the operations agent runs use the migration journal its CLI was built
with. The `openmapxVersion` field, which held the extension
protocol version, and the hard-coded managed Dawarich provenance block are gone.

A restore of the OpenMapX database no longer compares extension protocol
versions. It refuses when the backup's migration is newer than the running
release's database migration head, the rule rollback already applies, and names
the backup's release to apply first. The admin backup list shows the applied
release instead of a platform version (`release` replaces `openmapxVersion` in
`GET /admin/services/backups`).

## Who is affected

Operators who create or restore backups, and clients of the admin backup list.

## Required action

None. Readers accept only format 1, so backups written by earlier development
builds are refused with "Unsupported backup format in …: the backup was written
before backup format 1; restore it with the release that wrote it"; take a new
backup after updating.
