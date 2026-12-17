---
impacts: [migration]
---

## What changes

Saved places and labels can keep identifiers from multiple providers. Reopening a saved destination keeps its location when live details disappear.

## Who is affected

All installations that store saved places or labels.

## Required action

Apply migration 0024 with the normal database upgrade before starting the updated API. It adds a nullable column to each table. Existing places keep their original identifiers and require no backfill.
