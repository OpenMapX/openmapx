---
impacts: [breaking, security, operator-action]
---

## What changes

A community service that reads data the platform prepared, such as the OpenStreetMap extract or timetables, needs a `platform-data` grant for each data type. The installation review shows it as elevated access.

Community services can no longer read `motis-feed-proxy-config`, which holds provider credentials, or declare `produces`. From the next timetable update, the files with those credentials are readable only by the account that runs OpenMapX.

The security policy and the extension guide now say that a revocation warns you and blocks installing, updating to and enabling an affected version. It never stops a running extension.

## Who is affected

Operators with an extension whose service lists `consumes`, and authors of such extensions. Built-in services are not affected.

## Required action

Install the extension again on the rebuilt instance. `openmapx ext preview <id>` lists the new grants, and `openmapx ext install <id> --confirmation <fingerprint>` approves them. OpenMapX refuses to generate a configuration with the service until they are approved.

Authors must remove `produces` and `motis-feed-proxy-config` from community services, keep their own data in `volumes` and offer it over a network.

When a revocation warning appears, disable or update the extension yourself.
