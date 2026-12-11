---
impacts: [breaking, security, operator-action]
---

## What changes

OpenMapX drops all Linux capabilities by default when rendering community
services, including services from already installed extensions. Built-in
services keep their existing settings.

## Who is affected

Authors and operators of community images that rely on Docker's default
capabilities may see startup or runtime failures when containers are recreated.

## Required action

Before upgrading, test community images with all capabilities dropped. Authors
should set ownership during the image build and start as a non-root user.
Request any remaining capabilities individually in `container.capAdd`.
OpenMapX rejects `ALL`. Before upgrading, operators should check that each
installed community extension runs without default capabilities (OpenConditions
0.9.0 does). If one does not, update it to a version that requests the
capabilities it needs, or disable it, before upgrading.
