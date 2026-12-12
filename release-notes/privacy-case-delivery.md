---
impacts: [migration, security, operator-action]
---

## What changes

Assisted requests reject conflicting account IDs. If a conflict blocks a download, the user sees a message asking them to contact the operator. Downloads stop if a case is refused during collection. Open extension tasks keep the case active and its retention holds in place. Extension export failures log fixed causes including a separate timeout code, and managed timeline exports limit family invitations to the sender and recipient.

## Who is affected

Operators handling privacy requests and people downloading their data.

## Required action

The normal database migration records a case-specific digest for existing links to exact account IDs and updates account deletion to mark preservation-only cases as deleted. No manual migration is required. If a link present at upgrade time conflicts with the encrypted account ID, downloads return HTTP 409 (`SUBJECT_LOCATOR_CONFLICT`) even after a later account deletion. Verify the subject independently before responding manually.

If the linked account was deleted before the upgrade, OpenMapX cannot check for a conflict. Manually verify the subject and exact account ID before downloading an export for such an assisted case.
