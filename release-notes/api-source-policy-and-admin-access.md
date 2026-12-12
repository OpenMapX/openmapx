---
impacts: [security, operator-action]
---

## What changes

Source exclusions apply as soon as integrations publish their sources. Map and route flow omit segments with excluded contributors, including on server cache hits. Browsers can reuse map flow for up to 60 seconds. Reloads check runtime source ownership against the incoming integrations. Upstream cache cleanup preserves concurrent refreshes.

Session and OIDC metadata reads use the public rate limit. Token exchange stays in the strict tier. OpenMapX queues anonymous authentication mail in memory. An API restart can interrupt delivery. Delivery failures log the provider, error class and available codes. The SMTP test requires an explicit host.

## Who is affected

Administrators with two-factor authentication enabled cannot use OpenStreetMap, Mapillary or sessions without a recorded sign-in method for administration, including managed OAuth client changes. Ordinary account access is unchanged.

## Required action

Sign in with a password and second factor or a passkey for administration. Configure the SMTP host before testing SMTP, even for localhost. Request a new verification or reset message if a restart interrupted delivery.
