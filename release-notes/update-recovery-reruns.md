---
impacts: [breaking]
---

## What changes

An update whose API process restarts part-way now continues. The restarted API
runs the update's steps again under the same operation keys: a backup, image
download, maintenance preparation or configuration step that already reached the
operations agent returns its original operation instead of being repeated, and a
step whose request never reached the agent is sent again. Before, such an update
was held for recovery even when its download had finished, or was abandoned with
a conflict after the agent had prepared maintenance.

The operations agent can finish coordinator maintenance after the original job stops. It retries fence settlement when Data Manager does not answer, releases the services of a maintenance that settled just before a restart and gives back an expired preparation if nothing was applied. When
data-manager refuses the fence settlement for good, the agent stops sending it
and marks the maintenance as needing recovery. `openmapx control resolve`
refuses a maintenance the agent still drives (preparing, prepared or applying),
settles the fence with the outcome the agent already recorded, and ends the
maintenance when data-manager has no such fence or settled it otherwise.

Configuration transfer consumes the preview and saves the application changes in one transaction. If the API stops after the transaction commits, the job reports any pending activation without writing the values again. Extension jobs can resume their configuration changes after an API restart.

An administrative job whose agent operation was interrupted by an agent restart
now ends failed with the error code `recovery_required` instead of staying
running. The agent keeps that operation's services held until an operator
records the outcome with `openmapx control resolve`.

Configuration results in the administration API no longer contain
`publisherCleanupFailed`; the publisher it described was removed with the sealed
configuration queue, so the field was always `false`.

## Who is affected

Operators who update through the admin panel or `openmapx update apply`, and
clients of the administration API that read `publisherCleanupFailed` from
configuration results (integration credentials and bindings, transit feed
credentials and configuration job results).

## Required action

None for updates. API clients should stop reading `publisherCleanupFailed`. A job
that ends with `recovery_required` needs `openmapx control status` and
`openmapx control resolve` as described in the services administration guide.
