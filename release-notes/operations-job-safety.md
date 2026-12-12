---
impacts: [operator-action]
---

## What changes

The watchdog skips queued restarts when it cannot confirm the same container
is still unhealthy and eligible. Activity accepts cancellation requests while
the job waits for confirmation. Interrupted diagnostics, backup copies and
verification runs release their slots after the database returns and the
abandoned claim expires.

Each new alert occurrence gets its own five-minute delay. A slow mail server
no longer blocks webhooks. Dispatch continues if the API cannot raise a
delivery failure warning. Unavailable backup inventory keeps a low-space
warning open. Diagnostics downloads stay within 2 MiB and report the
original and final log counts even after repeated trimming.

## Who is affected

Administrators of self-hosted installations and clients that cancel jobs.

## Required action

No migration or configuration change is required. Before starting conflicting
work, check Activity for a terminal job status. A successful cancellation
response confirms receipt of the request and the job may still be stopping.
