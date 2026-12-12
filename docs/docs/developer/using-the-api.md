---
title: "Use the HTTP API"
description: "Find the services available on an instance, check authentication and read a response from the OpenMapX API."
---

# Use the HTTP API

Start with an instance you have permission to query. For a [local development server](./development-setup.md), use `http://localhost:3001`. For a deployment, use the HTTPS origin that serves the map and its `/api` routes.

## Check what the instance offers

```bash
origin=http://localhost:3001
curl -i "$origin/api/capabilities"
```

Expect `200 OK` and a JSON object with `services` and `features`. A response might include this entry under `services`.

```json
{
  "routing-valhalla": {
    "enabled": true,
    "healthy": true,
    "available": true,
    "domains": ["routing"],
    "modes": ["walking", "cycling", "driving", "motorcycle"],
    "timeAware": true,
    "exclusions": true,
    "trafficProof": true
  }
}
```

The keys identify integrations. Filter by `domains` and `available` to find candidates. An integration can be present but disabled, or enabled while its health check fails. An enabled provider can appear available before the first health check or when it declares no checks. A positive result alone tells you nothing about coverage for a given trip. The response can be cached for 60 seconds.

For enabled integrations’ frontend metadata, translations, source disclosures and credits, request `GET /api/integrations`. Keep the `ETag` from a successful response and send it as `If-None-Match` on the next request. Reuse your cached body on `304 Not Modified`.

## Find an operation

Open the [generated OpenAPI document](https://github.com/OpenMapX/openmapx/blob/main/apps/api/openapi.json) at the release or commit you run. Search `paths` for the URL, then check the method, `parameters`, `requestBody`, `responses` and `x-openmapx-auth`. For example, `GET /api/capabilities` names the `CapabilitiesResponse` schema under `components.schemas`.

This is the application's own API. Pin clients to an OpenMapX version and review the diff before upgrading. The [native protocol](./mobile-architecture.md#the-native-client-contract) has its own version checks. Some operations list only their method, path and authentication. Check the handler and its route tests when the document omits a payload schema.

The inventory includes built-in integrations even when a particular instance has disabled them. Installed extensions supply their own routes under `/api/integrations/<id>/`. Check the publisher's documentation for those routes. Better Auth handles `/api/auth/*` separately.

## Check access

| `x-openmapx-auth` | What the client needs                                                             |
| ----------------- | --------------------------------------------------------------------------------- |
| `public`          | No credentials. Rate limits and provider policies still apply.                    |
| `session`         | A signed-in user's session. Use the application's sign-in flow.                   |
| `admin`           | An administrator session. Some actions also require recent authentication.        |
| `service`         | A designated service token or an administrator session on the data-manager proxy. |
| `internal`        | A restricted network. Keep these endpoints off the public internet.               |

For a browser request from the signed-in application, use the instance's API origin and include credentials only on trusted requests. A cookie-bearing `POST`, `PUT`, `PATCH` or `DELETE` needs an exact allowed `Origin`. Better Auth handles its own origin checks. Never embed a service credential in browser code.

On account routes that use `requireAuth`, send `X-OpenMapX-Expected-User` with the signed-in user ID to reject a write after an account switch. The server still checks the session.

## Handle failures

Check the HTTP status first. OpenMapX errors include readable `error` text and may supply a machine-readable `code`.

```json
{ "error": "Invalid coordinates", "code": "INVALID_QUERY" }
```

Branch on the status and documented codes. Better Auth uses `code` and `message`. OAuth errors use a lower-case `error` token.

- On `401`, check the session and selected account. On `403`, check permissions, authentication requirements and the browser origin.
- On `404`, check the API prefix and that the integration is enabled on this instance.
- On `429`, respect the operation's retry instructions. After an interrupted write, check its status before retrying. Keep the same idempotency key and payload where the operation supports them.

## Use the application client in the repository

The private workspace package `@openmapx/core` provides generated clients for selected operations. For example, this TypeScript code reads public capabilities without cookies.

```ts
import { createApiClient } from "@openmapx/core";
import { getApiCapabilities } from "@openmapx/core/api-sdk";

const client = createApiClient({ baseUrl: "http://localhost:3001", credentials: "omit" });
const response = await getApiCapabilities({ client });
console.log(response.data.services);
```

To add or change a route or generated client, follow [Change an API route](./api-surface.md). Installed providers use the separate [extension SDKs](./building-an-external-extension.md).
