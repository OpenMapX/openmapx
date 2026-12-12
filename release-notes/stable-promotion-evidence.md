---
impacts: [security, operator-action]
---

## What changes

Stable promotion checks the immutable prerelease candidate, manifest, notes and rehearsal evidence before extracting the launcher. It stages the exact stable assets before assigning version aliases.

## Who is affected

Maintainers preparing or promoting named OpenMapX releases.

## Required action

Keep Medformatik as the sole required approver for the named-release environment. Attach readiness.json to the prerelease draft and keep other rehearsal records separately. If a maintainer creates an empty stable draft through the owner handoff, retry promotion with the same source and version to stage the assets before publication.
