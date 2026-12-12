---
impacts: [security, operator-action]
---

## What changes

Recovery stops if a backup directory name disagrees with its manifest.
Foreign backups remain available for manual recovery and no longer count
as local protection or qualify for managed off-host copies. A backup with a
failed integrity check no longer clears a stale-backup warning. Copy retries
can shorten sidecar expiry for an identical payload. Versioned S3 targets
must expire noncurrent versions within one day.

## Who is affected

Operators who import backups, rebuild an instance or use an S3 backup target.

## Required action

Restore original directory names before recovery. Set NoncurrentDays to 1
without a version-count restriction before copying to a versioned bucket.
With 30-day retention, allow 31 days from upload plus one noncurrent day
for deletion eligibility. Physical removal depends on the provider.
If shortening retention changes the archive, check both copies and secure
a recovery copy before removing the conflicting remote pair.
