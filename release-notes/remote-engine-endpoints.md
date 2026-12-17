---
impacts: [breaking, operator-action]
---

## What changes

Configured routing, geocoding and transit engines require HTTPS outside localhost, loopback and literal private IP addresses. Requests and health checks reject credentials in engine URLs. Each engine integration can send a separate Authorization header to its configured origin.

## Who is affected

Operators using HTTP with a DNS name or public IP address, or credentials embedded in an engine URL. Managed local services and the public defaults need no changes.

## Required action

Before upgrading, serve the engine over HTTPS with a trusted certificate and remove URL credentials. After upgrading, set the full header value under **Admin → Integrations → Credentials → Endpoint authorization** where needed. Use separate origins for authenticated MOTIS and its Transitous fallback. Configure an OTP endpoint or select the service if you previously relied on the implicit localhost URL. Check the source on **Health** and try a query. Remove the credential before changing to another server.
