---
impacts: [migration, security]
---

## What changes

Personal data exports restrict family request history to participants, preserve frozen share content and report oversized Dawarich values. Assisted intake separates preservation from account access. Extension erasure failures use host-defined codes. Configuration import jobs stay available until their staged data is removed.

## Who is affected

Operators handling data requests, account deletion and configuration imports are affected.

## Required action

Apply the database migrations during upgrade. Check for configuration import previews referencing missing jobs before upgrading and reconcile any missing job history. Keep pending imports until their outcome is known. No manual account linking is needed.
