---
impacts: [migration]
---

## What changes

The phone app can remember more than one server. It upgrades its local database automatically, assigns existing trips, alerts and command replies to the build’s default server and keeps replies separate by server. The iOS app no longer declares App-Bound Domains. Service worker caches and an offline page may be unavailable there.

## Who is affected

People using the installed iOS or Android app, including Android Auto users.

## Required action

No manual migration is needed. To change servers, end your trip and open **Servers**. Use only a trusted HTTPS server on a distinct host. Open the map online before starting a trip on iOS.
