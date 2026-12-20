---
impacts: [security]
---

## What changes

The API removes expired mobile sign-in handoffs at startup and hourly, even if nobody signs in again. Privacy holds still apply. Routine and rollback backups omit handoff data.

## Who is affected

People who sign in on a phone and administrators who back up or restore an instance.

## Required action

No action is required. Start a new sign-in if a restore interrupts one.
