---
impacts: [operator-action]
---

## What changes

OpenMapX compares container configuration hashes only when the Compose versions match. Converge leaves services with unreadable drift alone. Release updates still replace services whose drift cannot be read. The host CLI image now carries Docker Compose 5.8.1 instead of 5.7.2.

## Who is affected

Instances where a checkout, another release or a manual command created containers with a different Compose version.

## Required action

Use the installed release launcher for stack operations. If drift is unreadable after a Compose version change, check the service configuration and recreate affected containers through that release during a maintenance window.
