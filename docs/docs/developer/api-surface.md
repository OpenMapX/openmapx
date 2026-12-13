---
title: "Change an API route"
description: "Register a route, enforce access, update OpenAPI and test the response that clients receive."
---

# Change an API route

For requests against an existing instance, start with [Use the HTTP API](./using-the-api.md). Follow this guide when changing an endpoint, its authentication or its payload.

## Register the route

- **Core routes** belong in a plugin registered through [`registerCoreRoutes`](https://github.com/OpenMapX/openmapx/blob/main/apps/api/src/routes/index.ts). The generator mounts the plugins on a bare Fastify server and reads the route table. A route added directly to `app.ts` would escape that inventory.
- **Built-in integration routes** use `ctx.registerRoute`. The host dispatches them through wildcards. The generator parses source without running setup. Pass literal method and path strings and an inline options object with a literal `requireAuth` boolean. Omitting `requireAuth` makes the route public. Avoid spreads, computed keys and indirect options. Register shared framework factories in `SHARED_ROUTE_FACTORIES` in `collect-integration-routes.ts`.
- **Installed extension routes** share the dispatcher. Document them in the extension because the repository inventory only includes built-ins.

## Declaring how a route authenticates

`declareRouteAuth` records `x-openmapx-auth` in the document. **It does not enforce access.** Place it beside the matching runtime guard. For example, the saved-places plugin has this pattern.

```ts
declareRouteAuth(fastify, "session");
fastify.addHook("onRequest", requireAuthHook);
```

Use `config: { auth: "session" }` for a single-route metadata override. Check the handler's actual guard as well. See the [access levels](./using-the-api.md#check-access). An unclassified operation fails the freshness test.

Authenticate before Fastify buffers a request body. Put the guard in `onRequest` after the host's origin and rate-limit checks and any plugin cache headers needed on rejection. Reserve `preHandler` for checks requiring parsed input. Verify the requesting user's ownership of each object. Enforce the administrator and additional authentication checks appropriate to sensitive actions.

Cookie-bearing mutations require an exact trusted origin in `CORS_ORIGIN`. Better Auth handles its own subtree. CORS controls browser access to responses and cannot replace a guard. Keep `/api/internal/*` inaccessible to the public and preserve the restrictions on peers from the extensions network.

## Define the wire contract

A Fastify `response` schema changes serialization. An undeclared field can disappear between the handler and the client. A `body` or `querystring` schema can change which inputs receive `400`. Add tests for actual serialized responses and headers, rejected input, unauthenticated callers and wrong owners.

Keep requests within the default 1 MiB body limit. Document exceptions beside their declarations. Integration handlers can request up to 8 MiB with `bodyLimit`. The host closes incomplete body uploads after 60 seconds, except for administrative artifact transfers. A deadline on the whole response would interrupt healthy streams and long-running jobs.

Before changing a native route, check [the native client contract](./mobile-architecture.md#the-native-client-contract). Before adding persistent fields, review the [user-data trust model](./user-data-trust-model.md).

## Error responses

Use `httpError(status, text)` or `reply.status(status).send({ error, code })`. Extend `apiErrorSchema` from `@openmapx/core/api-contracts` for operation-specific fields. Keep `error` readable and `code` stable in upper snake case. Never expose raw upstream errors, credentials, private data or stacks. The host replaces thrown server failures with generic text. Better Auth and OAuth preserve their respective error formats. See the [client example](./using-the-api.md#handle-failures).

## Regenerate and verify

From the repository root, run the following for a generated operation.

```bash
pnpm openapi:generate
pnpm sdk:generate
pnpm check-openapi
pnpm check-api-sdk
git diff -- apps/api/openapi.json packages/core/src/api
```

Inspect the method, path, authentication level, status variants, schema and generated method. Investigate unexpected changes before committing. For a route outside the SDK, omit `pnpm sdk:generate`. Generation needs no running server. Exercise the actual plugin and client separately.

```bash
pnpm exec vitest run apps/api/src/routes/__tests__/runtime-metadata-sdk.test.ts
```

This example passes requests through Fastify and the generated client. Add equivalent coverage for the changed family. For integration routes, also test that setup registers the route under the intended conditions.

## Generated runtime metadata SDK

The [SDK generator](https://github.com/OpenMapX/openmapx/tree/main/scripts/api-sdk) selects specific operations from the committed [OpenAPI document](https://github.com/OpenMapX/openmapx/blob/main/apps/api/openapi.json). Inventory entries alone provide no payload validator. The application clients use these entry points under `@openmapx/core`.

| Client                                          | Contract                                                                          |
| ----------------------------------------------- | --------------------------------------------------------------------------------- |
| `api-sdk`                                       | Runtime capabilities, integration metadata and conditional reads                  |
| `api-admin-sdk`                                 | Administration of data, activity, services, extensions, settings and integrations |
| `saved-places-sdk`, `garage-sdk`, `sharing-sdk` | User content and sharing                                                          |
| `data-manager-sdk`                              | Internal service calls with service credentials                                   |

Find the application schemas under [`packages/core/src/api/contracts`](https://github.com/OpenMapX/openmapx/tree/main/packages/core/src/api/contracts). Keep recursive validators and generated output types aligned. The internal data-manager uses its own [contracts](https://github.com/OpenMapX/openmapx/tree/main/packages/core/src/services/data-manager/contracts). Run `pnpm data-manager:openapi:generate`, `pnpm data-manager:sdk:generate` and the matching `pnpm check-data-manager-openapi` and `pnpm check-data-manager-sdk` checks there. Browser callers must go through the guarded application routes.

### Responses with special handling

- Pass an isolated client for each server request or separately configured origin. Keep cancellation active through body consumption. Preserve bodyless `304` responses on conditional reads. Do not expose validation inputs on errors.
- Check download and stream behavior on the wire. The audit export is a text download even when the format is JSON. For a service log download, use `download=true` with `follow=false`. Release streams on cancellation. Closing a stream says nothing about whether a job succeeded.
- Never put account responses in shared caches. Validate ownership and private cache headers. Return the share token only on creation and keep public share reads cookie-free and uncached. Timeline success payloads use the dedicated validators in `packages/core/src/api/personalTimeline.ts`.
- Plain client reads default to an 8 MiB success limit. Derive exceptions from bounded producer output. Examples include 64 MiB for route plans and road conditions, and 128 MiB for public lists and timeline days.

## Retrying service and backup mutations

Read the service selection with `GET /api/admin/services/selection`. The bulk endpoint accepts `start`, `stop`, `restart` and `build`. Use the [host commands](../install/managing-services.md) to change the selection, pull or update images and start or stop the whole stack.

Verification can test a backup in a temporary database. To replace live data, follow the [host restore procedure](../administration/backup-and-restore.md#restoring).

Send one `Idempotency-Key` of 16 to 128 characters per intended single-service action, bulk action or backup create, delete, copy or verify operation. After a lost reply, retry with the same administrator, key, action and body. A different action or payload returns `409`. A replay keeps the originally admitted job and expanded service selection. Only bulk builds accept `continueOnError`.

Treat an accepted job ID as a handle. Follow the job in Activity until it reaches a terminal state. An unknown outcome requires reconciliation. Never retry an extension mutation automatically. Check the current inventory, job, reviewed fingerprint, grants and advisory state again before asking the operator to proceed. See [operation recovery](./build-artifacts-control.md).
