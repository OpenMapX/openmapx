---
impacts: [breaking, operator-action]
---

## What changes

The privacy page groups potential recipients by feature and shows operator-specific privacy details. Search history, the last map view and offline saved places require an explicit choice on this device. Existing automatic copies are cleared when the updated client starts. Server-side saved places are unaffected. The browser asks before cloud search, public review uploads and publication.

## Who is affected

Operators, people sharing a device, users of offline data and clients of the natural-language search API are affected. A cloud request without a matching `cloudScope` now uses local processing, including in open mode. Cloud prompts now round the map centre to at most two decimal places. Previous choices require fresh confirmation.

## Required action

Before enabling services, review both versions of `/privacy` using [Privacy setup](../docs/docs/administration/data-subject-requests.md#initial-setup). Set the public notices `LEGAL_PRIVACY_DETAILS_EN` and `LEGAL_PRIVACY_DETAILS_DE` and, if applicable, `LEGAL_DPO_CONTACT`. Verify processors, retention and international transfers. Recheck Data use approvals for affected Deutsche Bahn, Entur, TfL, MBTA and Mangrove sources because changes to source declarations invalidate existing approvals. Inform users before rollout so they can save needed local information. Cleared local history cannot be restored by enabling it again.

For a separately hosted OpenTripPlanner server, confirm the exact base URL in **Operator-controlled endpoint** as described in [Run OpenTripPlanner](../docs/docs/guides/transit-engines.md#self-hosting-opentripplanner). The managed service needs no additional setting. Publish the names and locations of any separate engine and private AI server operators. Check browser connections and requests forwarded by installed extensions even with **Local queries only** enabled.

Update custom search clients to scope version 2 following [Privacy and consent](../docs/docs/developer/natural-language-search.md#privacy-and-consent). Obtain a new choice when the account, policy or disclosed processors change.
