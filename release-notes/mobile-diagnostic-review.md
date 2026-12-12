---
impacts: [security]
---

## What changes

The mobile app checks new and stored diagnostic values before they can appear in a report. Recovery screens let you review a summary and choose whether to share that exact text. The app creates no export file and performs no upload.

Both native inboxes reject misleading or overlong filenames. A device clock rollback can invalidate a pending share. Future-dated items are discarded so they cannot outlive the 24-hour limit. The shell checks shared item metadata and chunk lengths before forwarding them to the map.

## Who is affected

People using OpenMapX on iOS or Android.

## Required action

Install the updated app to use these checks and the diagnostic preview. If a geographic file has an overlong name, shorten it and keep its original extension. After correcting the device clock, share the original again if necessary.
