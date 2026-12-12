---
impacts: [migration, security]
---

## What changes

Assisted requests reject conflicting account IDs. Downloads stop if a case is refused during collection. Open extension tasks keep the case active and its retention holds in place. Extension export failures log fixed causes, and managed timeline exports limit family invitations to the sender and recipient.

## Who is affected

Operators handling privacy requests and people downloading their data.

## Required action

The normal database migration records a case-specific digest for existing links to exact account IDs and updates account deletion to mark preservation-only cases as deleted. No manual migration is required. If a link conflicts with the encrypted account ID, downloads remain blocked even after deletion. Verify the subject independently before responding manually.
