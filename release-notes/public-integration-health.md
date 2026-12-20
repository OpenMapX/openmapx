---
impacts: [security, breaking]
---

## What changes

Public integration health responses omit probe URLs and error messages to protect internal service details.

## Who is affected

Clients that read `GET /api/integrations/health`.

## Required action

Use the service ID, name, category, status and optional response time for public displays. Use the authenticated Admin interface to investigate failures.
