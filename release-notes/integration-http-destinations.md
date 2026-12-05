---
impacts: [security, operator-action]
---

## What changes

The host integration HTTP client now refuses non-public destinations and pins validated DNS addresses on every request and redirect. The integration's enabled resolved service requirements and the documented built-in operator backends retain private-host access.

## Who is affected

Extensions that previously sent requests to arbitrary private or loopback URLs through `ctx.http` now receive `HTTP_DESTINATION_REFUSED`. This guard does not sandbox installed code; install only trusted extensions.

## Required action

Declare and resolve private companion services as integration requirements. A configurable endpoint alone does not grant private access. Existing built-in operator endpoint settings continue to work. Review unexpected refusals before upgrading an affected extension.
