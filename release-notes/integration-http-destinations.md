---
impacts: [security, operator-action]
---

## What changes

The host integration HTTP client now refuses non-public destinations and pins validated DNS addresses to sockets. Installed integrations retain private-host access only to enabled, declared and resolved services delivered by the same extension package, verified by agent-recorded ownership. Core services and other packages' services are not exempt. Built-ins retain resolved-service access and the documented operator backends.

## Who is affected

Extensions that previously sent requests to arbitrary private or loopback URLs through `ctx.http` now receive `HTTP_DESTINATION_REFUSED`. This guard does not sandbox installed code; install only trusted extensions.

## Required action

Deliver private companion services in the same extension package, with host-recorded ownership, and declare and resolve them as integration requirements. A configurable endpoint or a requirement on another package's service alone does not grant private access. Existing built-in operator endpoint settings continue to work. Review unexpected refusals before upgrading an affected extension.
