---
impacts: [breaking, security, operator-action]
---

## What changes

A community service that reads data the platform prepared, such as the OpenStreetMap extract or timetables, needs a `platform-data` grant for each data type. The installation review shows it as elevated access.

Community services can no longer read `motis-feed-proxy-config`, which holds provider credentials, or declare `produces`. The files with those credentials are readable only by the account that runs OpenMapX.

The security policy and the extension guide now say that a revocation warns you and blocks installing, updating to and enabling an affected version. It never stops a running extension.

## Who is affected

Operators with an extension whose service lists `consumes`, and authors of such extensions. Built-in services are not affected.

## Required action

Review an affected extension with `openmapx ext preview <id>` and run `openmapx ext install` or, for an installed one, `openmapx ext update` with the confirmation it prints. OpenMapX refuses to generate a configuration with the service until its new grants are approved.

Authors must remove `produces` and `motis-feed-proxy-config` from community services, keep their own data in `volumes` and offer it over a network.

When a revocation warning appears, disable or update the extension yourself.
