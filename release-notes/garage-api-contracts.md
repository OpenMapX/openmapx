---
impacts: [breaking]
---

## What changes

All four personal-vehicle operations share validated contracts and generated SDK callers. Vehicle creation returns a creation receipt. Read records include persisted timestamps. Vehicle replies omit the owning account ID. The client rejects invalid successful replies before updating account caches or completing local vehicle import.

Request objects reject unknown fields and incorrect JSON primitives. EV inputs use the existing connector vocabulary, at most ten connector entries and explicit numeric constraints. Existing domain normalization, account locking, ownership, the vehicle cap, default promotion, cascading deletion and no-store policy remain in effect. Signed-out vehicle storage and first-sign-in synchronization remain available.

## Who is affected

Direct callers of `/api/vehicles` and separately deployed OpenMapX web and API components. Application HTTP callers use the generated garage SDK. The internal endpoint map no longer includes handwritten vehicle URL constants.

## Required action

Upgrade API and application clients together. Send the documented request fields with correct types and use the creation receipt. Fetch the read record when persisted metadata is needed. See the [device parking change](./device-parking.md) for the separate removal of the parking API and its database migration.
