---
impacts: [security, operator-action]
---

## What changes

Fresh-host recovery checks the recovery kit against the trusted release repository. Supplying an age identity requires encrypted input. A present sidecar must be readable and match both digests. Restore refuses an unreadable backup manifest, an incomplete instance, an unusable newer journal or a pinned release older than the backed-up database schema.

Instance backups reject invalid component plans before interrupting services. Retention excludes incomplete off-host pairs and local backups that failed integrity checks from replacement counts. Volume backups and restores stop restarting services before accessing their volumes and leave inactive services stopped.

## Who is affected

Operators storing or restoring instance backups, especially those using a private release repository.

## Required action

Protect backup storage from unauthorized writes. Verify custom release repositories independently and name them with `--release-repository` on restore and resume. Keep the release and its images available. After a rollback, take a new backup with a compatible release if the schema is ahead. Check incomplete pairs before removing them. Versioned S3 targets need a covering noncurrent expiry without `NewerNoncurrentVersions`.
