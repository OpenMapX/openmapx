---
impacts: [breaking]
---

## What changes

Saved trips keep the selected points. OpenMapX checks provider details when saving, opening, sharing and exporting. Unverified stop names can appear as coordinates. Shared lists omit personal notes. Unavailable trips count toward the 500-trip limit and can be removed individually after confirmation.

## Who is affected

People who save or share destinations and clients using the saved places, trips and sharing APIs.

## Required action

Review the points and enter a name when saving a trip. If a trip is unavailable, update OpenMapX and try again. Download your account data before confirming permanent removal without a preview.

If saving a trip returns HTTP 503 with `SAVED_DESTINATION_UNAVAILABLE`, keep the route open and retry later. The failed request creates no trip.

Clients must tolerate missing stop names and the absence of notes in shared places. Read `totalCount` and `unavailable` together from the owner’s trip list. If both are missing, the total is unknown. Use `DELETE /api/saved/journeys/:id/unavailable/:state` only after confirming the specific unavailable trip. Refresh the list on a state conflict before asking for confirmation again.
