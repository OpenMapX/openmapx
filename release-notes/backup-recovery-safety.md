---
impacts: [security, operator-action]
---

## What changes

Fresh-host recovery checks the recovery kit against the trusted release repository. Supplying an age identity requires encrypted input.

## Who is affected

Operators storing or restoring instance backups, especially those using a private release repository.

## Required action

Protect backup storage from unauthorized writes. Verify custom release repositories independently and name them with `--release-repository` on restore and resume. Keep the release and its images available.
