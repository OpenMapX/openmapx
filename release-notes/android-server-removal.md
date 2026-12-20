---
impacts: [security]
---

## What changes

Removing a saved server on Android now waits for WebView to clear its site data. As on iOS, removing a server can also sign you out of other servers under the same domain and erase their website data. The server stays listed if WebView cannot complete the request.

## Who is affected

People who remove saved servers from the OpenMapX Android app.

## Required action

Install the updated Android app. If removal fails on an older WebView, update Android System WebView and try again. The update does not clear data for previously removed servers. No server upgrade is required.
