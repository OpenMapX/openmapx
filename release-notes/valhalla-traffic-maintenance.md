---
impacts: [breaking]
---

## What changes

Data Manager requests traffic maintenance through the shared Valhalla graph directory. The Valhalla watchdog rebuilds the extract and applies predicted speeds. The operations agent no longer accepts traffic operations.

## Who is affected

Installations using live or predicted traffic with Valhalla.

## Required action

Install Data Manager and the Valhalla watchdog from the same release. Give both services write access to the shared graph and traffic state directories. Allow space for the previous extract and a second copy of the loose graph tiles during predicted traffic maintenance. See Graph maintenance pauses in the monitoring guide before retrying a failed request.
