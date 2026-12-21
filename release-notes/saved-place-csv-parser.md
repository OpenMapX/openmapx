---
impacts: [security]
---

## What changes

The saved places importer uses Papa Parse 5.7.2. This includes the fix for [GHSA-2m3w-6mh6-8j3w](https://github.com/advisories/GHSA-2m3w-6mh6-8j3w), which can cause a browser tab to stop responding while reading a CSV file.

## Who is affected

People who import saved places from CSV files in the web application.

## Required action

Deploy the updated web application as part of the next OpenMapX upgrade. Existing saved places and configuration need no changes.
