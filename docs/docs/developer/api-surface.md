---
title: API surface
description: "How apps/api/openapi.json is generated, what it covers, and how to keep it accurate when you add a route."
sidebar_position: 12
---

# The API surface document

`apps/api/openapi.json` records the declared core API routes and statically
collected built-in integration routes. It is generated and committed so route,
method, authentication and adopted wire-contract changes appear in review.
The generator needs no running server, database, cache or network connection.
It describes the built-in surface, not which integrations are enabled on a
particular deployment. Development-only host endpoints and Better Auth's
individual wildcard subroutes are not expanded into separate operations.

When changing a route:

1. Register core routes through `registerCoreRoutes`, or use literal
   `ctx.registerRoute` declarations for built-ins.
2. Keep the auth declaration beside the actual runtime guard. Metadata alone
   never enforces authentication.
3. For an adopted SDK family, update its canonical request/response contract and
   verify client-visible serialization.
4. Generate OpenAPI, then regenerate the SDK if its input contract changed.
5. Inspect the diffs and run the focused route/transport tests and freshness checks.

```bash
pnpm openapi:generate
pnpm check-openapi
# When an adopted generated-client contract changes:
pnpm sdk:generate
pnpm check-api-sdk
```

`check-openapi` runs in CI. The current pre-commit hook checks the staged
snapshot's formatting and lint; it does not run OpenAPI generation or the full
policy suite. `apps/api/scripts/openapi/__tests__/openapi-freshness.test.ts`
checks the committed document, authentication classification and admin-route
classification.

## Error responses

Every API error reply OpenMapX owns, from a core route, an integration route or
a data-manager route the API passes through, has one shape:

```json
{ "error": "Invalid coordinates", "code": "INVALID_QUERY" }
```

- `error` is a short description that is safe to show to a user. It is text,
  never a machine token such as `invalid_request` or `AUTH_POLICY_CONFLICT`. It
  never carries an upstream body, a URL with a key or a stack trace. Clients
  read the text from `error` only and never branch on it.
- `code` is optional: a stable, machine-readable reason in UPPER_SNAKE
  (`SNAPSHOT_EXPIRED`, `IN_FLIGHT`) for clients that branch on it. A family with
  closed codes documents them, as the air-quality, OpenStreetMap contribution,
  saved-places and garage contracts do.
- A family may add fields beside these, such as `retryAfter`, `details`, an
  `errors` list of validation messages or a `hint`.
- An error body carries no `ok` flag: the HTTP status says that the request
  failed.

A handler throws `httpError(status, text)` or sends
`reply.status(status).send({ error, code })`. The host's error handler answers
`{ error }` for a thrown error and a fixed `{ "error": "Internal Server Error" }`
for any status of 500 or above. The schema is `apiErrorSchema` in
`@openmapx/core/api-contracts`; contract families extend it.

`apps/api/src/__tests__/error-envelope.test.ts` scans the API, the built-in
integrations, the integration framework and data-manager and refuses an error
reply whose literal body has no `error` or has an `ok` field, including a body
wrapped in `satisfies` or `as`. It also refuses a token-like `error` literal and
a `code` literal in another casing, in error replies, in any object literal with
both `error` and `code`, in a literal passed as the code of an error class whose
code a route sends (the test lists them), and in the contract schemas under
`packages/core/src/api/contracts`, data-manager's contracts and the air quality
package. It judges literals only: a code computed at run time, a helper's
argument or a constant body sent by name is not seen. On contract routes the
shared error schema types `code` as UPPER_SNAKE, so the serializer refuses
another casing at run time.
Data-manager error replies that the API passes through use the same envelope:
offline package preparation names its reason in `code` (with
`retryAfterSeconds` when it limits the caller), and a refused transit source
change names `IN_FLIGHT` or `DUPLICATE_IDEMPOTENCY_KEY` in `code` beside
`existingJobId`.

Two exceptions keep the shapes their client libraries read; OpenMapX does not
rewrite them:

- Better Auth's handler under `/api/auth/*` answers `{ code, message }`.
- An OAuth 2.0 error response (RFC 6749, with `error_description`) keeps its
  lower-case `error` token, such as `invalid_request`.

## What gets collected, and how

The document has two halves, gathered two different ways.

### Core routes

`registerCoreRoutes` (`apps/api/src/routes/index.ts`) is the single source of
truth for every route not contributed by an integration. The generator mounts it
on a bare Fastify instance, waits for `ready()`, and reads the route table back
through `@fastify/swagger`. Nothing listens on a port; the database and cache
clients are lazy and never connect.

**If you add a core route, register it through `registerCoreRoutes`.** A route
declared directly on the server instance in `app.ts` would be served but
absent from the document. This is why `/health`, `/api/id-schemes` and
`/api/transit/registry` live in `routes/meta.ts` rather than inline.

The public integrations plugin also registers `GET /api/integrations/health`
and `GET /api/integrations/{id}/preview`. These core operations read the
cached health snapshot and the enabled integration's preview at request time.

Whatever Fastify JSON schema a route declares (`querystring`, `params`, `body`,
`response`) flows through into the document. Inventory-only operations can describe only the path, method and auth level.
Adopted contract families also define payloads, statuses and headers. Check the
operation itself before treating it as a complete wire contract.

### Integration routes

Integration routes are not Fastify routes. `ctx.registerRoute(...)` appends to a
private table (`apps/api/src/integration-routes.ts`) that is dispatched from two
wildcard routes, so Fastify's own introspection sees `/api/integrations/:id` and
nothing else.

They are therefore read **statically**, by parsing the `registerRoute` call
sites with the TypeScript compiler API across the built-in integration tree.
Running every integration's `setup()` against a stub context executes arbitrary
integration code, including registry loads, inside a gate. Static collection
avoids those side effects. The static collector describes declarations without proving that an enabled
integration reaches each registration at runtime. Focused setup and route tests
verify that behavior.

Installed integrations use the same wildcard dispatcher, but their routes are
outside the built-in static collection and absent from the committed document.
Their verified browser bundles, assets and messages are served under
`/api/integration-files/<id>/<digest>/<path>`; the digest covers the whole
servable file set.

The consequence is a constraint: **`registerRoute` must be called with literal
method and path strings.** A computed path fails the scan with an explanatory
error rather than silently vanishing from the document.

### Shared route factories

A helper in `packages/integration-framework` can register routes on behalf of
the integrations that call it: `createTidesIntegration` does, contributing
`GET /tides` to four integrations. Those are declared in `SHARED_ROUTE_FACTORIES`
in `collect-integration-routes.ts`.

If you add another such helper, add it to that list. You will not forget
silently: the scanner fails when a framework module registers routes without
being declared.

## Declaring how a route authenticates

Every operation carries `x-openmapx-auth`. For integration routes it is read
from `registerRoute`'s `requireAuth` option. Omitted options or a literal options
object without `requireAuth` mean public; an explicit `requireAuth` must be a
literal `true` or `false`. The scanner rejects options identifiers, spreads,
computed property names, prototype assignments, duplicate auth declarations and
nonliteral auth values with the source file and route in its diagnostic. Keep
these declarations literal rather than executing integration code during
generation. Core routes need authentication stated,
because guards run inside handlers or in a plugin `onRequest` hook and nothing
about them is introspectable.

`declareRouteAuth` records metadata only. State the classification once per
plugin, next to the guard it describes:

```ts
export const savedRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "session");

  // Every /saved route is per-user; authenticate once here so no handler can
  // forget the check.
  fastify.addHook("onRequest", requireAuthHook);

  fastify.get("/saved/lists", async (req) => {
    /* ... */
  });
};
```

A single route can override the plugin-wide level:

```ts
fastify.post("/mobile-auth/issue", { config: { auth: "session" } }, handler);
```

| Level         | Meaning                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------- |
| `public`      | No credentials required.                                                                            |
| `session`     | A signed-in user session.                                                                           |
| `admin`       | An administrator session.                                                                           |
| `service`     | An administrator session **or** a service-to-service token (`/api/data-manager`).                   |
| `internal`    | No application check: reachability is expected to be restricted by the network (`/api/internal/*`). |
| `unspecified` | Nobody has classified it. Fails the freshness test.                                                 |

`unspecified` is deliberately distinct from `public`: an unclassified route must
never be documented as open.

### Expected session user

Clients can send `X-OpenMapX-Expected-User` on routes guarded by `requireAuth`
or `requireAuthHook`, including saved places, account garage and owner share
operations. Use the user ID associated with the query key or write. If the
authenticated session belongs to another user, the API returns HTTP 401
(`Session changed`) before the handler runs. The header is optional and
never grants access. Omitting it preserves the usual session check.

### Authentication and request bodies

Authenticate in an `onRequest` hook. Fastify reads and parses a request body
before `preValidation` and `preHandler` run, so a guard placed there lets a
caller who has no credentials make the server buffer a body first. An `onRequest`
guard answers 401 or 403 without reading it. Register it after the plugin's
`Cache-Control` hook so the rejection carries the same headers, and after the
host's CSRF and rate-limit hooks, which run first for every route. Keep a guard
in `preHandler` only when it needs the parsed body.

The API accepts request bodies of at most 1 MiB. A route that needs more
declares its own limit, and the declaration should state why: the saved-places
import accepts 8 MiB, and an integration route sets `bodyLimit` in its
`registerRoute` options (the review photo upload accepts 7 MiB). The host holds
an integration route to 1 MiB unless it declares more, and never allows more
than 8 MiB.

A request whose body has still not fully arrived 60 seconds after it began has
its connection closed, including one the server already answered without reading
its body, such as a rejected credential. A request with no body, or whose body
arrived in time, is never cut however long its response takes, so event streams,
log streams and job waits are unaffected. Admin artifact transfers, which stream
for as long as the transfer takes, are exempt. Do not use Fastify's
`requestTimeout` for this: it bounds the whole request and would cut a long,
healthy upload or stream.

### Status and mobile-auth request boundaries

`GET /api/status` is the cookie-independent, redacted status representation.
It may be shared-cacheable and never includes dependency URLs, probe errors, or
refresh error classes. `GET /api/admin/status` requires an administrator session
and returns operational detail with `Cache-Control: private, no-store`. Both
representations report `snapshotAgeMs` and `stale`; stale data is bounded to five
minutes.

The two mobile session-handoff operations accept JSON bodies of at most 4096
bytes. Fastify enforces that parser limit for fixed-length and chunked requests
before either handler runs. Their schemas reject unknown keys and use these
field bounds:

| Operation                        | Field           | Accepted value or length                     |
| -------------------------------- | --------------- | -------------------------------------------- |
| `POST /api/mobile-auth/issue`    | `purpose`       | `sign-in`, `link-provider`, or `add-passkey` |
|                                  | `codeChallenge` | 43 to 128 base64url characters               |
|                                  | `state`         | 16 to 128 base64url characters               |
| `POST /api/mobile-auth/exchange` | `callbackCode`  | 16 to 256 base64url characters               |
|                                  | `codeVerifier`  | 43 to 128 base64url characters               |
|                                  | `state`         | 16 to 128 base64url characters               |

### Cookie mutation and CSRF boundary

Every application `POST`, `PUT`, `PATCH`, or `DELETE` request that carries a
`Cookie` header must also carry exactly one syntactically valid HTTP(S)
`Origin`. Its normalized scheme, hostname, and effective port must exactly
match an origin configured in `CORS_ORIGIN`. Wildcards, sibling or suffix
matches, credentials, paths, queries, fragments, custom schemes, `null`, and a
missing or repeated Origin are rejected with a generic 403 before body parsing
or route handling. There is deliberately no application-level `Referer`
fallback.

The only path exemption is exactly `/api/auth` and its `/api/auth/` subtree,
whose unsafe requests remain protected by Better Auth's own global origin
middleware. Cookie-free bearer, service-token and anonymous requests continue
to their existing route authentication; that is an authentication-mode branch,
not a route exemption. The host CLI's admin requests carry a session cookie and
the API origin as `Origin`, so this guard applies to them like any browser
request. `GET`, `HEAD`, and `OPTIONS` are unaffected.

`CORS_ORIGIN` is also the normalized web-origin source for CORS, Better Auth,
and auth UI redirects. CORS responses vary on `Origin` and never reflect an
untrusted origin. CORS is a browser response policy, not authorization, and it
does not replace the mutation guard.

### Mobile protocol boundary

The installed app's native requests carry `X-OpenMapX-Mobile-Protocol`, naming
the protocol it speaks. `makeMobileProtocolHook` in
`apps/api/src/server-wiring.ts` runs on every request and answers a header
outside `[MOBILE_PROTOCOL_MIN, MOBILE_PROTOCOL_MAX]` (or a malformed or repeated
one) with `426 { error, code: "MOBILE_PROTOCOL_UNSUPPORTED" }` before any route
runs. Requests without the header, as the web app sends them, are not affected.
The routes the app calls this way are versioned by that number and declared as
`nativeClientOperations` in `@openmapx/core/api-contracts`; see
[Mobile architecture](mobile-architecture.md#the-native-client-contract).

## What this document is not

The inventory is an internal application surface, not a promise of a stable
versioned public API. The one exception is the native client family above, which
installed apps keep calling and which changes only with the mobile protocol. Better Auth is mounted as one wildcard handler and appears
as `/api/auth/{wildcard}`; its individual endpoints remain Better Auth's contract.
OpenMapX's auth policy hook adds refusals on Better Auth's credential-changing
endpoints (`401 FRESH_SIGN_IN_REQUIRED`, `403 IMPERSONATION_NOT_ALLOWED`); the
route list lives in `apps/api/src/account/credential-change-policy.ts`.

Adding schemas changes runtime behavior as well as documentation:

- A Fastify `response` schema controls serialization through `fast-json-stringify`
  and can silently drop undeclared fields. Verify the actual response and
  client before adopting one.
- `querystring` and `body` schemas validate before the handler and can change
  HTTP 400 behavior. Adopt them per route with tests.
- Generated clients cover only explicitly adopted families. An inventory entry
  alone provides no payload validator or SDK method.

## When the gate fails

```
✗ apps/api/openapi.json is out of date — the API surface changed.
  Run `pnpm openapi:generate` and commit the result alongside your route change.
```

Regenerate and read the diff before committing it. Investigate unexpected routes, missing fields or weaker auth declarations
before accepting the diff. Do not refresh the document merely to hide an
unexplained change.

## Generated runtime metadata SDK

The application SDK generator selects each adopted family separately:

| Family                          | Canonical source under `packages/core/src/` | Consumer entry point              |
| ------------------------------- | ------------------------------------------- | --------------------------------- |
| Runtime metadata                | `api/contracts/runtime-metadata.ts`         | `@openmapx/core/api-sdk`          |
| Data-manager administration     | `api/contracts/data-manager-admin/`         | `@openmapx/core/api-admin-sdk`    |
| Activity administration         | `api/contracts/activity-admin.ts`           | `@openmapx/core/api-admin-sdk`    |
| Integration administration      | `api/contracts/integration-admin/`          | `@openmapx/core/api-admin-sdk`    |
| Service/workflow administration | `api/contracts/service-admin/`              | `@openmapx/core/api-admin-sdk`    |
| Extension administration        | `api/contracts/extension-admin/`            | `@openmapx/core/api-admin-sdk`    |
| Internal data-manager           | `services/data-manager/contracts/`          | `@openmapx/core/data-manager-sdk` |

The internal data-manager client has separate generation commands and service
credentials. The browser administration client uses application API
authentication. Do not substitute one transport for the other.

`GET /api/capabilities` and `GET /api/integrations` have shared Zod response
contracts in `@openmapx/core/api-contracts`. Their real Fastify response schemas
feed named OpenAPI components. Other inventory-only endpoints are adopted in
separate families when their actual wire contracts have been specified.

After changing these contracts, run `pnpm openapi:generate`, then
`pnpm sdk:generate`. Commit both the OpenAPI diff and generated SDK diff.
`pnpm check-api-sdk` checks the complete generated file set without rewriting it
and runs in the policy gate. Generation uses the committed OpenAPI document,
selects the `runtime-metadata` family before validation, and performs no provider
or database acquisition. Unrelated inventory entries are not SDK input.
`getIntegrationFile` carries the `runtime-metadata` tag but is left out of the
generated SDK (`RUNTIME_METADATA_NATIVE_OPERATIONS`) because it answers file
bytes that the browser loads natively.

Import operations from `@openmapx/core/api-sdk`. Pass an isolated `ApiClient`
through the operation's options for server/native or independently configured
browser acquisition. The generated integration operation also accepts typed
conditional request headers as its first argument. Its result distinguishes
`200` with metadata from bodyless `304`. The transport owns credentials,
cancellation through body consumption, deadlines and bounded redacted HTTP
errors; the generated validator owns the response shape. Contract errors do
not expose validation inputs. Legal pages use one `cache: "no-store"` snapshot.

The pinned Orval configuration enables reusable recursive Zod schemas and
selects generated **output** types for validated custom-client responses using
its supported output transformer. Both are required to preserve recursive
catalog types. Do not remove them without running SDK type/behavior tests.
Public integration health metadata contains `type`, optional `name` and
optional `category`; operational URLs, headers and configuration keys stay
inside the host. Source licensing uses the portable structured output schema.

## Success-body ceilings of plain client reads

The plain `ApiClient` methods (`get`, `getOptional`, `post`, `put`, `patch`,
`delete`) read a success body whole and refuse one above 8 MiB. A read whose
reply can legitimately be larger passes `maxBytes` with a ceiling derived from
what the server can send:

- Route plans (`/directions`, `/directions/optimize`, `/directions/ev` and
  `/directions/schedule`): 64 MiB. BRouter answers with two reads of at most
  32 MiB each; a Valhalla or OSRM reply is one read under the host's 8 MiB JSON
  ceiling whose encoded shape decodes to a few times its size.
- Road-condition situations (`/road-conditions/events`): the route sends at most
  3,000 situations, keeping the most severe in their original order, and marks a
  reply it shortened with `truncated: true` beside `features`. The ceiling is
  derived from that count at typical provider paging density: 1,000 to a page
  under the host's 8 MiB ceiling, so 3,000 come to 24 MiB, plus one
  routing-evidence read under the same ceiling. The reply restates each
  situation with its contributors, so the client allows twice that, 64 MiB. A
  larger reply reads as a failed refresh. A single provider's display read stops
  after 2,000 situations, so the cap binds only when further providers add to
  it.
- Personal timeline days: 128 MiB, see
  [Personal timeline response validation](#personal-timeline-response-validation).

## Generic weather forecasts

`GET /api/integrations/weather/forecast` returns independent `hourly` and `daily`
`WeatherForecastResponse` envelopes. Each envelope contains `points`, the exact
selected `source`, and captured `contributors` projected from its returned
points. Hourly and daily fallback can select different suppliers. A successful
empty forecast keeps its selected source with empty points and receipts; when
no provider succeeds, the source is `null` and both arrays are empty.

Hourly points require `time`, `temperature` and `weatherCode`; precipitation
probability/amount, wind speed/direction, cloud cover and pressure are optional.
Daily points require `date`, `weatherCode`, `temperatureMax` and `temperatureMin`;
precipitation sum and maximum wind speed are optional. Absent readings are omitted,
not null or zero. In-tree providers omit steps missing required values and decline
with `no-data` when none remain. An absent OpenWeatherMap rain/snow object means
no such precipitation in that forecast period, so its dry amounts are zero.

A daily point's `date` is a calendar date at the forecast location, not a UTC
date, and `timeZone` names its IANA zone when the provider states it. Providers
that report UTC instants group them by the zone resolved from the coordinates;
a day on which daylight saving time starts or ends has 23 or 25 hours, and the
day's symbol is the reading nearest local noon.

Each forecast point retains its own canonical `contributors`, including
authoritative `[]`, so clients can project credits after filtering or selecting
points. The orchestrator captures the lookup catalogue before each provider
acquisition and resolves only the response's explicit source or supplied
receipts. Cached responses keep that acquisition metadata; they never rebuild
credits from the current integration catalogue. The versioned forecast cache
namespace excludes older bare-array payloads.

The cache identity also includes the current disallowed-source set so a policy
change reacquires an eligible fallback. If an adapter identifies its selected
feed only in the response, the orchestrator rejects a disallowed returned
source before exposing it. Such adapters still enforce acquisition policy
internally. The host response filter remains the final authority: a policy
change after handler resolution can replace a source-tagged envelope with
`null`, as for other source-tagged API results.

## Canonical air-quality routes

The built-in `air-quality` integration owns three public, expensive-tier routes.
They return `Cache-Control: private, max-age=0`; provider and distributed caches
reduce upstream work without turning location-specific responses into shared
browser-cache entries.

| Route                                        | Required query                   | Optional query                                         | Bounds                                                                                              |
| -------------------------------------------- | -------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `GET /api/integrations/air-quality/current`  | `lat`, `lng`                     | `countryCode`, `subdivisionCode`, `comparisonStandard` | WGS84 coordinates; uppercase ISO hints                                                              |
| `GET /api/integrations/air-quality/forecast` | `lat`, `lng`                     | current options plus `hours`                           | `hours` defaults to 48 and is 1 to 120                                                              |
| `GET /api/integrations/air-quality/stations` | `south`, `west`, `north`, `east` | `zoom`, `pollutant`, `limit`, `cursor`                 | viewport at most 20° latitude × 30° longitude; antimeridian supported; zoom 0 to 22; limit 1 to 500 |

Every scalar key may occur once. Invalid/repeated values return HTTP 400 with
`{ error, code: "INVALID_QUERY", details? }`. A valid request with no evidence
is HTTP 200 with `status: "unavailable"`, never 204. `partial` means useful
evidence was returned while a provider, comparison, freshness, policy, or size
condition degraded the result.

Current responses name `primaryEvidenceId` independently from
`primaryIndexId`. Raw fallback deliberately sets the evidence ID and leaves the
index ID null. A requested comparison standard is secondary and cannot replace
the standard resolved from the location. Forecasts return a bounded evidence
table, stable provider series, and validity-start frames; categories are never
interpolated. Stations are GeoJSON Points, thinned deterministically to one
winner per zoom-derived Web Mercator cell.

Station cursors are signed, purpose- and query-bound references into an
immutable five-minute snapshot. They do not contain station data. Tampered or
cross-query cursors are HTTP 400; an expired snapshot/cursor or changed source
policy is HTTP 409 `CURSOR_EXPIRED`. Non-2xx canonical responses use only the
closed codes `INVALID_QUERY`, `DOMAIN_DISABLED`, `CURSOR_EXPIRED`,
`FRAME_UNAVAILABLE`, `UPSTREAM_INVALID_RESPONSE`, and
`NORMALIZED_RESPONSE_TOO_LARGE`.

## Internal data-manager service

`services/data-manager/openapi.json` describes all explicit internal operations,
including binary downloads and HEAD responses. It is collected
from the actual `registerApi` route registrations without starting jobs or
connecting to a database. Optional offline-package routes are included using an
inert collaborator. Automatic HEAD routes are excluded; explicit HEAD operations
remain part of the contract.

The canonical Zod operation table lives in
`packages/core/src/services/data-manager/contracts`. It owns method, path,
authentication, request validation, response statuses, wire schemas and required
headers. Register producer handlers through `registerDataManagerRoute` so runtime
validation and documentation use that same definition. JSON bodies are checked
again after serialization, so string and buffer replies cannot bypass validation.

```bash
pnpm data-manager:openapi:generate
pnpm data-manager:sdk:generate
pnpm check-data-manager-openapi
pnpm check-data-manager-sdk
```

The last two commands run in `check:policy`. Commit both the document and generated
SDK when changing a contract. Orval generates request serialization and plain wire
types; operation-bound transport closures select the canonical runtime validators.
Do not edit generated files or introduce a separate handwritten endpoint map.

Server consumers import `@openmapx/core/data-manager-sdk`, explicitly construct a
transport with their service URL and credentials, and call its generated functions.
The transport enforces destination policy, deadlines, response sizes, declared
statuses, media types, headers and payloads. No operation streams progress:
long-running data work is admitted as a durable execution, and callers poll its
retained status with `observeDataExecution`. Binary operations return an
unconsumed `Response`; callers own streaming and release. This internal SDK must
never receive browser credentials or replace the browser-facing API client.

## Browser-facing data-manager administration

The application API has a separate `data-manager-admin` contract family covering
all 20 `/api/data-manager` operations, six `/api/admin/ambient-places`
operations and nine `/api/admin/transit` credential and pin operations. Its
portable schemas live under
`packages/core/src/api/contracts/data-manager-admin`; API-owned database, Redis,
operations-agent and merged-catalog projections are defined there rather than
pretending they are internal data-manager responses.

Register these handlers through `registerDataManagerAdminRoute` and keep their
actual authentication guards beside the corresponding declarations. Authentication
metadata does not grant or enforce access. The collector checks all 35 actual
registrations, their stable operation IDs, status schemas and authentication
classifications. Shared schema emission supports Fastify's draft-7 runtime and the
OpenAPI 3.1 document without maintaining parallel handwritten schemas.

```bash
pnpm openapi:generate
pnpm sdk:generate
pnpm check-openapi
pnpm check-api-sdk
```

Browser callers import `@openmapx/core/api-admin-sdk`. Generated named operations
use `ApiClient` for the configured API origin, cookies, cancellation and deadlines.
Their bound transport validates each declared status and its canonical JSON schema
within response-size limits. `unwrapAdminResponse` returns successful data or a
structured, redacted `ApiClientError`. Handle an expected absence such as an index
status `404` before unwrapping; it is distinct from a malformed response or a
successful published index. Query keys, polling and invalidation remain owned by
the browser feature.

The metadata and administration clients are generated together, with independent
schema selection and one exact artifact-set check. Mechanical file emission and
operation binding are shared with the internal SDK. Neither browser client uses
internal service credentials or data-manager destinations.

## Activity administration

The `activity-admin` family adopts exactly six core operations: list jobs, inspect
one source-qualified job, cancel an application job, retry the recovery of an
extension job pending recovery (`retryAdminActivityJobRecovery`,
`POST /api/admin/jobs/:id/retry-recovery`, answering 404 for an unknown job and
409 for one that is not pending recovery or is being run), read stream metrics
and open an application-job SSE connection. A job pending recovery is not
cancelable: list and detail report `cancelable: false`, and its cancel is
answered `409 { code: "JOB_RECOVERY_PENDING" }`. `activityAdminOperations` in
`@openmapx/core/api-contracts` supplies their request/response schemas. Routes use
the shared administration registrar after their inherited admin guard; the older
data-manager family retains its existing validation phase and hooks.

The list query defaults to `limit=50` and `offset=0`; optional pagination accepts
only bounded safe decimal integers. Optional `type` matches an exact type with
grammar `^[a-z0-9][a-z0-9._:-]{0,127}$`, including
`<integrationId>:<taskName>` for integration tasks. Optional `source` is
`application`, `data-manager` or `integration-task` and limits both rows and
`total` to that source. An unknown source returns 400; an unknown type that
satisfies the grammar returns an empty result. Application rows include
`initiator: "watchdog" | null`; actorless watchdog jobs have `actorLabel: "Watchdog"`.
Detail and cancellation distinguish
`application` and `data-manager` sources. Complete wire jobs include ISO dates,
recursive JSON payload/result values, actors in list rows, logs and data-manager
stages. Invalid output is rejected before Fastify can silently drop fields.

Import the generated operations from `@openmapx/core/api-admin-sdk`. Finite
operations return status-qualified validated responses. `streamAdminActivityJobEvents`
returns an `AdminEventStreamTarget` with `url` and `withCredentials`; construct
native `EventSource` in the browser and retain ownership of its lifetime. It does
not fetch or parse SSE as JSON. The optional query cursor resumes an initial
connection; native reconnections use `Last-Event-ID`, which takes precedence.
Validate each received frame with `adminJobStreamEventSchemas` before applying it.

The raw producer validates snapshots and every event before writing. Both the
snapshot priming backlog and unflushed writes are bounded to 200 per viewer;
overflow emits a qualified control event and closes. Invalid post-hijack state
closes without exposing producer content, unsubscribes and clears heartbeat timers.
Regenerate both `pnpm openapi:generate` and `pnpm sdk:generate` after a contract
change, then run `pnpm check-openapi` and `pnpm check-api-sdk`.

## Integration administration

`integrationAdminOperations` owns all 20 integration, binding, credential and
`/api/admin/overview` operations. Import the generated functions and canonical
wire types from `@openmapx/core/api-admin-sdk`. The focused producer plugins inherit
the administrator guard before contract parsing. Binding POST retains its earlier
body-validation-before-handler-auth ordering. JSON parsing, global CSRF and rate
limits retain their existing lifecycle positions. An omitted optional mutation
body stays absent; explicit JSON null is invalid.

Manifest/config-schema JSON remains lossless. Credential status uses the actual
resolved winning layer, with stored-vault audit fields reported separately and
without values. Health-history hours default to 24 and accept one integer from
1 through 168. SQL timestamp-without-time-zone hour values are interpreted as UTC
and emitted as ISO timestamps. Reload enqueue responses are HTTP 200 `{ok, jobId}`;
they do not establish terminal job success.

Ordinary browser mutation completion effects capture the executing client and
integration/credential owner. Replacement origins, identities and unmounted views
cannot receive old callbacks, input clearing or feedback. Successful work can
refresh its originating caches. Disposing the view does not cancel accepted host
work; reload acceptance remains separate from Activity terminal completion.

## Service and workflow administration

`serviceAdminOperations` owns service inventory/detail, configuration,
credentials, actions, logs, selection, backups, deployment/Compose, operation
catalogue, shared-mobility source decisions and Dawarich provisioning/rotation contracts.
Producers use `registerServiceAdminRoute` after the runtime administrator guard.
Import generated operations and canonical wire types from
`@openmapx/core/api-admin-sdk`.

Some statuses carry operational meaning that callers must preserve. Compose down
returns an intentional 503 failure instead of a successful shutdown contract;
managed platform credentials can return 409; queued actions return job acceptance
without proving terminal completion. Handle expected status variants before
unwrapping a response. Do not convert an unknown host outcome into a successful
retry or rollback.

The family also owns system settings and the test email, the application log
buffer, the audit log and its export, system maintenance status and admission,
and the coverage report: `getAdminSettings`, `updateAdminSettings`,
`sendAdminTestEmail`, `listAdminLogs`, `listAdminAuditLog`, `exportAdminAuditLog`,
`getAdminSystemStatus`, `checkAdminSystemUpdates`, `applyAdminSystemUpdate`,
`runAdminSystemDiagnostics`, `listAdminCoverageRegions`, `getAdminCoverageReport`
and `getAdminCoverageSource`. It also owns the API's own upstream provider health
under `/api/admin/providers`: `listAdminProviderHealth`, `getAdminProviderHealth`
and `resetAdminProviderHealth`. Their reply schemas are strict: a field the
producer adds must be declared in the contract before it reaches the browser.
Configured secret settings always read as `***`. The audit export is a
`text-download` whose `format` query selects CSV or JSON; the browser downloads
it by navigating to the generated URL. Coverage failures carry their stable code,
such as `SNAPSHOT_EXPIRED`, in `code`. Maintenance admission answers 409 either
with the active job's ID or with the deployment state when host maintenance is
unavailable.

`streamAdminServiceLogs` uses a bounded text-stream transport rather than JSON
validation. The caller owns cancellation, consumption and release. The separate
Activity observer owns accepted-job terminal effects; log closure alone cannot
prove a service action completed. The generated operation table, transport and
focused producer tests are the authority for each status and lifetime.

With `download=true`, the caller must send `follow=false`; otherwise the route
answers 400 `{"error":"Download needs follow=false"}`. A successful snapshot sets
`Content-Disposition: attachment; filename="<id>-<UTC yyyymmddThhmmssZ>.log"`;
this header is not part of the declared response or OpenAPI document. A failed
snapshot answers 503 without an attachment header. Downloads alone are limited
to 12 requests per minute per administrator; inline reads are unaffected.

Regenerate OpenAPI before the SDK and run both freshness checks after changing
this family. Host configuration revision ownership is documented in
[Service manifest](./service-manifest.md#configuration-generation-ownership-and-outcomes).

## Extension administration

`extensionAdminOperations` owns the catalog, installed-extension, preview,
install/update/remove, enable/disable, purge, retained-data, pre-release, settings
(`GET` and `PUT /api/admin/extensions/:id/settings`), source and refresh
operations. Producers use the shared
administration registrar after the inherited admin guard. The independent
extension preview limiter and the shared install/update store limiter run before
structural validation; global CSRF, public rate limits
and JSON parsing retain their lifecycle positions.

The committed document includes `GET /api/admin/extensions/catalog` and
`/catalog/:id`, `GET /installed` and `/retained`, `POST /install-preview`,
`/install` and `/refresh-catalog`, `GET`/`POST`/`DELETE /sources`,
`POST /:id/update`, `/:id/enable`, `/:id/disable`, `/:id/purge`,
`DELETE /:id`, `PUT /:id/prereleases`, and `GET`/`PUT /:id/settings`, all
under `/api/admin/extensions`. Safe-mode state and exit use
`GET /api/admin/safe-mode` and `POST /api/admin/safe-mode/leave`; provider ordering
is read at `GET /api/admin/provider-order` and written through
`PATCH /api/admin/integrations/:id/config`. The operator CLI submits the reviewed
fingerprint with `--confirmation`.

Import the generated functions and canonical wire types from
`@openmapx/core/api-admin-sdk`. Catalog list and detail are distinct projections;
unfamiliar nested JSON remains inert and lossless, and unknown versions remain
absent. Installed rows expose ISO timestamps and optional registry enrichment.
Installed `hasUpdate` is `boolean | null`: `true` means the catalog version is
higher by semantic-version order, `false` means the same or a lower version, and
`null` means comparison is unavailable (catalog failure, absent entry, missing
version or a version that is not a semantic version). `latestVersion`
is null when unavailable; `installedVersion` remains authoritative local data.
Catalog-list `hasUpdate` remains boolean. Optional catalog failures do not hide
local inventory; database and response-validation failures still fail the read.
The browser retains current-origin cached inventory after a failed refetch with
a stale warning and removal controls, but disables update using stale evidence.
Preview responses retain all effective ports, the inspected repository commit,
full security rating and confirmation fingerprint. Install, update, remove,
enable, disable and purge return HTTP 202 `{jobId}` acceptance; Activity
observation owns terminal outcomes. Mutations are never retried automatically.
While a job of an extension is queued or running, each of them answers
`409 { code: "EXTENSION_JOB_ACTIVE", error }` for that extension. The lifecycle
routes refuse with a `code` and a readable `error`: `EXTENSION_NOT_INSTALLED`
(404), `EXTENSION_NOT_RETAINED` (404, purge of an id without kept data),
`EXTENSION_ALREADY_ENABLED`, `EXTENSION_ALREADY_DISABLED`,
`EXTENSION_PLATFORM_UNSUPPORTED`, `EXTENSION_RECOVERY_PENDING`,
`EXTENSION_REVOCATION_UNVERIFIED` and
`EXTENSION_INSTALLED` (409). Enable under a critical advisory of the revocation
feed answers `409 { code: "EXTENSION_ADVISORY_UNACKNOWLEDGED", error, advisory: { key, reason, maxVersion } }`; send the
`key` back as `acknowledgeAdvisory` to enable despite it. `reason` is display
text, at most 500 characters. Remove with `data: "keep"` while erasures are owed
answers `409 { code: "EXTENSION_ERASURES_PENDING", error, pendingErasures }`.
When no catalogue source can be read, `GET /api/admin/extensions/catalog`
answers `400 { code: "EXTENSION_CATALOG_UNAVAILABLE", error }`.

Requests reject unknown keys, wrong types and explicit JSON null. Update may
omit its body; remove requires `{ "data": "keep" | "remove" }`; enable, disable,
purge and refresh accept absence or an empty object. Selectors
retain ID precedence when both are supplied. Source strings retain exact identity;
URL, trust, provenance, revocation, persistence and host authorization remain domain
responsibilities. Regenerate OpenAPI then SDK and run both freshness checks after
contract changes.

Direct manifest URLs use the real safe-fetch path and full portable manifest
validation, then apply revocation and platform policy to the validated identity.
They always resolve at community trust. Catalog resolution retains ID, declared
version and digest checks; an entry is verified when it comes from the default
catalog and pins its manifest by hash, whatever address that catalog is read
from, and a verified manifest must pin every service to a 40-character commit.
The catalog list answers `catalogSource: { mode, read }`, where `read` is
`unavailable` when the default catalog could not be read. A critical entry
blocks preview/install/update and worker execution of every version up to its
semantic-version `maxVersion` (every version without one) until cleared; the
`critical` field of a catalog response is present only when the advisory covers
the offered version. Removal stays available. Existing stale-feed
reporting and cached denial semantics are preserved.

Preview has its own one-token/30-second network-key bucket. Install and update
retain their shared bucket at the same limit; other store callers are unchanged.
The guard still runs before the limiter and canonical structural validation.
The HTTP preview and install/update endpoints have independent buckets, so an
authenticated UI can submit a reviewed fingerprint directly to install/update.
The operator CLI obtains another preview and therefore must also respect the
preview bucket. Neither path automatically retries mutations.

Extension-store validation errors select fixed public categories. Unknown
provider, JSON, staging and source-persistence failures use fixed operation
messages; route diagnostics contain only the operation message and safe error
class. Never return or log arbitrary dependency messages, URLs, schema values or
filesystem paths. Detail resolution failure retains its 200/empty-component
fallback with safe diagnostics. The canonical wire schemas and generated SDK
signatures are unchanged by these domain corrections.

The preview's review carries per-service `grants` (with their `risk`),
`databaseRoles`, `missingHostPaths`, `providedCapabilities` (each capability
the services provide, with the services of other installed extensions that
already provide it; each such provider also adds a `warnings` entry),
`integrations`, `code`, `settings` (with their `targets`), `changes` for an
update, `warnings`, `problems` and a `confirmation` that is null while there
are problems. Install and update
check the request against a fresh review. A refusal the platform raises
deliberately before or in that review is answered `400 { code, error }`, where
`error` is the platform's reason, written for the administrator these routes
serve: the extension id, the names another extension owns, a service
repository's or integration archive's validation problems, the catalogue's
verdict. That is the one deliberate exception to the fixed messages above;
any other failure keeps the generic operation message. The codes are
`EXTENSION_ID_RESERVED`, `EXTENSION_PLATFORM_UNSUPPORTED`, `EXTENSION_REVOKED`,
`EXTENSION_REVOCATION_UNVERIFIED` (the revocation list could not be checked; retry later),
`EXTENSION_MANIFEST_INVALID`, `EXTENSION_NAME_OWNED`,
`EXTENSION_REPOSITORY_REJECTED`, `EXTENSION_INTEGRATION_REJECTED` and
`EXTENSION_REFUSED`, and for install and update also
`EXTENSION_REVIEW_PROBLEMS` and `EXTENSION_REVIEW_STALE`. Install, update and
the settings `PUT` refuse a value that a field it reaches refuses with
`400 INVALID_EXTENSION_SETTING` and `Setting "<key>": <reason>`, never the
value, before anything is queued or stored.

The settings `PUT` needs an `Idempotency-Key` header: a retry with the same key
and values finds the first attempt's jobs, and the same key with other values
answers `409 IDEMPOTENCY_KEY_REUSED`. A component key an extension setting
manages is refused by the service and integration configuration and credential
routes with `409 { code: "MANAGED_BY_EXTENSION_SETTING", extensionId, key }`,
and a role's connection key with `409 MANAGED_BY_PLATFORM`. Admin service
summaries and details carry `health`, and a resolved configuration value can
have the source `extension`.

The browser extension consumer uses the generated family and canonical inferred
contracts, including separate catalog list/detail projections and inert unknown
JSON metadata. Its keys retain the raw configured API identity, including an empty
same-origin value or trailing slash; only transport URL construction resolves the
empty value against the document origin. Configured API bases must be HTTP(S)
origins, without path prefixes, query strings or fragments. No global client is
reconfigured. Queries consume cancellation through response bodies with a 30-second
deadline; preview, mutation resolution and force refresh use 180 seconds and never
retry automatically. Native EventSource observation has an independent lifetime.

`AdminJobEffectsProvider` in the administration layout owns the shared accepted-job
observer. Service and extension adapters capture client, raw API identity, job ID
and feature terminal effects inside the executing mutation. View disposal suppresses
UI callbacks without losing accepted work. Provider/origin replacement retires old
registrations, including A-to-B-to-A replacement. Terminal extension effects cancel
one union of affected origin-scoped extension, service, integration/configuration,
credential inventory, runtime and overview reads before invalidating them; inactive queries remain stale
and unrelated API origins are untouched. Synchronous source edits and refresh also
invalidate catalog/detail/installed snapshots and installed badges.

The private operator CLI uses these same generated operations with one isolated
`ApiClient` per action, authenticated like `update apply`: it reads the
operator's Better Auth session cookie from `--session-file` once per action and
sends it, with the origin as `Origin`, only to the HTTPS API origin
(`https://DOMAIN` or `--api-origin`), with browser credentials omitted and
redirects refused. It does not configure the global client, discover browser
cookies or create a session.

`ext preview <idOrUrl>` displays the complete validated review and its
`Confirmation: <fingerprint>` line. `ext install` requires
`--confirmation <fingerprint>` and previews again with its invocation client and
selector before writing; `ext update` does so when it is given one, and without
one the job refuses an update that asks for anything the installed version was
not approved for. A mismatch requires new deliberate inspection. Generated functions own encoding exactly
once, and omitted optional update/remove bodies stay absent. Reads use 30 seconds;
preview and writes use finite 180-second deadlines through body consumption.
Status/media/body/byte limits remain in the bound SDK transport. CLI failures use
fixed safe messages and nonzero exits; validated 429 retains Retry-After without
retrying. Timeouts are ambiguous and never cancel host jobs or trigger retries.
The CLI prints queued 202 job IDs without adding an Activity watcher. Since
install/update acquire another preview, a preceding explicit `ext preview` does
not bypass the one-preview-per-30-seconds bucket; 429 ends that command without
writing or automatically retrying.

## Administration byte transfers

Declare opaque byte bodies with `AdminOperation.requestBody` and successful byte
responses with `adminBytes`. They are mutually exclusive with a JSON request
schema. The registrar emits `format: binary`, validates success media/headers and
requires the shared byte-send adapter; application handlers must not JSON-encode
or buffer a large stream. Authentication and cookie Origin checks run before the
scoped octet-stream parser exposes upload bytes.

The generated service-admin clients accept an unchanged `Blob` for uploads and a
required `onByteChunk(chunk, signal)` callback for downloads. Each callback must
finish its sink cleanup when aborted. The client waits for that cleanup and EOF;
a returned response never transfers ownership of a raw response body. Error JSON
is bounded separately to 64 KiB.

A generated native download target constructs a browser-owned navigation only
for the actual same origin, compatible cookie credentials and no configured
header interceptor. It performs no download and cannot provide custom headers,
progress or cancellation. Other configured clients keep using the callback-based
byte client with a supported file sink; do not silently change their credentials
or buffer a large response into a Blob.

### Prepared-artifact jobs and purpose observations

Artifact capabilities and export/import controls use the service-admin registry.
Exports, archive validation and imports are retained administrative jobs; acceptance
is not their terminal outcome. Stage ownership is scoped to the authenticated
administrator and purpose. The API forwards byte streams to typed agent transport
without gaining Docker or arbitrary filesystem authority.

The agent's private publication journal distinguishes file commit from stage
transfer and frozen-generation hardlink completion. A reconstructed agent may
restore an interrupted transaction or observe its original committed result, but
cannot redispatch an attempted child. A historical canonical failure remains
immutable. The fixed `artifactTransfer.inspectClaim` observer can additionally
return `publication` only after the original signed journal, child containment,
known effect and physically released whole target tree are verified. The API
durably copies that separate purpose observation into its owned SQL checkpoint
before acknowledging the original canonical tuple. Stage metadata cannot retire
that receipt before delivery. An HTTP status, expired deadline, consumed stage or absent
PID alone cannot authorize that transition.

MOTIS's generated credential-bearing files are a private projection from a nominal
offline destination materialization handle. The public archive schema continues to
reject those files. Capacity is reserved before materialization, and publication
binds both the immutable portable fingerprint and generated local fingerprint.
The CLI and agent share that same publisher and fixed destination adapter.

Linux byte uploads, downloads and private archive validation hold an inherited
descriptor lock. Shutdown drains byte streams; it does not cancel host jobs.
After actual process death, startup can reclaim authenticated private partial
bytes when the kernel lock is free. Unknown managed-file publication remains
fenced and is never inferred from a timeout or process identifier.

## Saved places application SDK

The `saved-places` family covers all 14 session-authenticated `/api/saved`
operations: list and place CRUD, labels, membership, import and export. Portable
Zod contracts live under `packages/core/src/api/contracts/saved`; producer
registration uses the shared HTTP contract registrar with session guards retained
on the plugin. Authentication runs before application payload validation.

Import generated functions from `@openmapx/core/saved-places-sdk` and unwrap their
validated status envelopes with `unwrapSavedResponse`. Creation and update replies
are receipts, not full read records. Saved read types are inferred from the
canonical schemas. Keep React Query keys, session gating and invalidation in the
feature hooks, and pass query cancellation signals to acquisition.

Exports return consumed `Blob` values. The transport validates the media type
against the requested GPX/GeoJSON/KML selector and requires attachment metadata.
It consumes the UTF-8 response inside the application's cancellation/deadline
lifetime, with a 40 MiB default download budget adjustable through request
options. The web download adapter supplies a 60-second default deadline. Never
return an unread response after releasing that lifetime or parse an XML download
as JSON. Captured field attribution, licence bindings and import/export semantics
remain part of the contract.

Run `pnpm openapi:generate`, `pnpm sdk:generate`, `pnpm check-openapi` and
`pnpm check-api-sdk` for contract changes. Existing metadata and administration
artifacts are generated independently and should not change when this family is
updated. Use actual serialized Fastify responses through the generated SDK in
addition to hook tests; the migrated PostgreSQL saved suite qualifies persisted
read shapes, import concurrency/rollback, receipt invalidation and ownership.

## Personal garage SDK

The eight `/api/vehicles` and `/api/parking` operations share canonical contracts
and named functions from `@openmapx/core/garage-sdk`. Vehicle creation has a
separate receipt without persisted timestamps; read records and parking upserts
have validated ISO timestamps. Public record projection excludes owning account
IDs. Successful SDK replies require `Cache-Control: no-store`.

Structural request validation runs after session authentication. Existing garage
normalizers retain trimming, defaults, electric/fuel rules and the write-only
parking-expiry horizon. Partial updates preserve omitted fields. Account locks,
ownership checks, default promotion, caps and database constraints stay in the
producer. Core hooks retain identity-scoped local/remote query behavior;
`GarageSyncBridge` consumes validated replies before clearing local rows and
retires acquisition when its identity changes.

Run `pnpm openapi:generate` and `pnpm sdk:generate` after contract changes, and
commit both outputs. The exact-artifact gate protects previous generated families.

## Sharing SDK

The five `/api/shares` operations use canonical contracts and named functions
from `@openmapx/core/sharing-sdk`. Creation returns `201` with its one-time token
and owner projection. Owner reads never include token hashes or snapshots.
Success validation requires the public `no-store` or owner
`private, no-store`/`Pragma: no-cache`/`Vary: Cookie` headers. CORS explicitly
exposes `Vary` so credentialed browser clients can validate this contract when
the web application and API have different origins.

The public page uses a request-local, cookie-free ApiClient with `cache: no-store`,
independent of browser singleton configuration. Invalid public replies become
unavailable before metadata or client rendering. Public lists retain captured
attribution and the existing 1,000-place limit; this operation alone has a
128 MiB JSON decoding ceiling, derived from bounded saved text and at most
64 KiB captured attribution per place. Owner operations keep the default limit.

Authentication precedes owner request validation. Account locking, ownership,
expiry, token hashing, rate limits and route normalization stay in the producer.
Regenerate OpenAPI and the SDK together. Tests cover serialized Fastify replies,
anonymous SSR isolation, malformed successes, large attribution-bearing lists,
and real migrated PostgreSQL ownership and share-cap concurrency.

## Personal timeline response validation

The five timeline calls keep the existing centralized client in
`packages/core/src/api/personalTimeline.ts`. Successful connection metadata,
disconnect receipts and normalized day replies are parsed with the shared Zod
schemas in `packages/core/src/schemas/personalTimeline.ts`; their response types
are inferred from those schemas. These application-wire schemas are separate
from the Dawarich upstream validators. The OpenAPI entries remain inventory-only;
this is not an adopted generated SDK family or Fastify serialization change.

Parsing projects declared fields, including identifier-only map properties,
before data enters timeline query/UI state. Invalid successful replies raise a
payload-free `PersonalTimelineApiError` with `TIMELINE_RESPONSE_INVALID`. No raw
response, schema issues or private history are attached to errors or persisted.
Existing HTTP failure sanitization, owner isolation and partial-track warnings
are preserved. Valid track positions can include elevation dimensions. Day
replies may exceed the client's 8 MiB success-body default, so they declare a
128 MiB ceiling derived from the 20 upstream track pages of 5 MiB each.

## Retrying service and backup mutations

Single-service actions, bulk actions and backup create/restore/delete/copy/verify require an
`Idempotency-Key` header: one caller-retained16–128-character intent identifier.
An exact retry by the same administrator returns the original job, even when
capabilities or backup inventory have changed since admission. Reusing the key
for another payload or action returns409. Bulk presets resolve once at admission;
replay keeps the original expanded service set. Only bulk builds accept
`continueOnError`. Sending it with start, stop, restart or update returns HTTP
400 even when the value is false. A deliberately new operation
needs a new key. The panel retains the pending key after transport failure and
rotates it after acceptance; this does not change backend cancellation ownership.
