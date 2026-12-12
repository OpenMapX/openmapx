---
impacts: [security, operator-action]
---

## What changes

Recovery stops if a backup directory name disagrees with its manifest.
Every format 1 manifest requires an instance UUID. Creation and import refuse instance backups whose recovery kit disagrees with the manifest on the instance UUID or either key fingerprint.
Foreign backups and those with incompatible keys remain available for manual recovery and no longer count
as local protection or qualify for managed off-host copies. The admin API flags them and refuses copy requests before queuing a job. A backup with a
failed integrity check no longer clears a stale-backup warning or satisfies a scheduled slot. Copy retries
recognize a shorter local expiry without rewriting the remote pair.
Versioned S3 targets must expire noncurrent versions within one day.

## Who is affected

Operators who import backups, rebuild an instance or use an S3 backup target.

## Required action

Restore original directory names before recovery. Set NoncurrentDays to 1
without a version-count restriction before copying to a versioned bucket.
With 30-day retention, allow 31 days from upload plus one noncurrent day
for deletion eligibility. Physical removal depends on the provider.
Before raising retention again, check which remote copies remain. Their
original expiry still applies if the shorter policy has not yet removed them.
Queued restore tests stop without counting a failure if the backup was replaced.
Manual tests of foreign imports do not count toward the weekly restore test.
Every version 1 sidecar must include the digest that binds the manifest to the copy metadata.
