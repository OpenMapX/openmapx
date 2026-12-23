---
impacts: [breaking]
---

## What changes

Source receipts returned by the contributor helpers are frozen. The host shares
one receipt between all records it credits instead of validating and copying it
for each of them. This affects the helpers of
`@openmapx/integration-sdk/attribution` that return receipts, such as
`parseContributors`, `snapshotContributors`, `contributorsForRecords`,
`contributorsForFields` and `contributorsForField`, and `parseContributors`,
`snapshotContributors` and `readCapturedContributors` of `@openmapx/web-sdk`.
The arrays they return can still be changed.

## Who is affected

Extensions that assign to a property of a receipt they got from one of these
helpers. The assignment now throws a `TypeError`.

## Required action

Derive a new receipt instead of changing the shared one: replace
`receipt.attributionText = text` with `{ ...receipt, attributionText: text }`.
