---
impacts: [breaking]
---

## What changes

Data Manager requests traffic maintenance through the shared Valhalla graph directory. The watchdog rebuilds the extract. The operations agent no longer accepts traffic operations. Self-hosted routes exclude baked speeds because the engine cannot check current feed permissions. Live speeds and closures remain available.

## Who is affected

Installations using live or predicted traffic with Valhalla.

## Required action

Install Data Manager and the Valhalla watchdog from the same release. Give both services write access to the shared graph and traffic state directories. Allow space for the previous extract. Scheduled and manual prediction updates are disabled. Existing tiles can still contain predictions. Activate a clean street graph before reconnecting direct Valhalla clients. See Graph maintenance pauses in the monitoring guide before retrying a failed request.
