import type { ResolvedPlatformEndpoint } from "@openmapx/core";
import type { Disclosure } from "@openmapx/core/api-contracts";
import type { PlatformEndpointId } from "@openmapx/extension-contracts";
import type { CacheClient } from "@openmapx/mobility-core/cache";
import type { AirQualityProvider } from "./contracts/air-quality-provider.js";
import type { BorderCrossingProvider } from "./contracts/border-crossing-provider.js";
import type { CameraProvider } from "./contracts/camera-provider.js";
import type { ChargingSiteProvider } from "./contracts/charging-site-provider.js";
import type { FuelStationProvider } from "./contracts/fuel-station-provider.js";
import type { GeocodingProvider } from "./contracts/geocoding-provider.js";
import type { GtfsCatalogProvider } from "./contracts/gtfs-catalog-provider.js";
import type { HazardsProvider } from "./contracts/hazards-provider.js";
import type { KnowledgeProvider } from "./contracts/knowledge-provider.js";
import type { LandmarkModelProvider } from "./contracts/landmark-model-provider.js";
import type { MessageSignProvider } from "./contracts/message-sign-provider.js";
import type { MobilityDataSourceProvider } from "./contracts/mobility-data-source-provider.js";
import type { ParkingSiteProvider } from "./contracts/parking-site-provider.js";
import type { PhotoProvider } from "./contracts/photo-provider.js";
import type { PoiSearchProvider } from "./contracts/poi-search-provider.js";
import type { RealtimeProvider } from "./contracts/realtime-provider.js";
import type { ReviewProvider } from "./contracts/review-provider.js";
import type { RideProvider } from "./contracts/ride-provider.js";
import type { RoadConditionsProvider } from "./contracts/road-conditions-provider.js";
import type { RoadWeatherProvider } from "./contracts/road-weather-provider.js";
import type { RoutingProvider } from "./contracts/routing-provider.js";
import type { SearchSuggestionProvider } from "./contracts/search-suggestion-provider.js";
import type { ServiceVehicleProvider } from "./contracts/service-vehicle-provider.js";
import type { StreetLevelProvider } from "./contracts/street-level-imagery-provider.js";
import type { TidesProvider } from "./contracts/tides-provider.js";
import type { TransitProvider } from "./contracts/transit-provider.js";
import type { WeatherProvider } from "./contracts/weather-provider.js";
import type { OpaqueCursorCodec } from "./cursor";
import type { LoadedIntegration } from "./loader";
import type { IntegrationDataSource, IntegrationManifest } from "./manifest";
import type { RouteQuery } from "./query";
import type { UpstreamRuntime } from "./upstream-runtime";

export interface HttpClientOptions {
  /** Recheck a serving generation after host admission waits. May only veto the request. */
  beforeDispatch?: (signal: AbortSignal) => Promise<void>;
  params?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  /** Request/provider cancellation; combined with the client's own timeout. */
  signal?: AbortSignal;
  cache?: { ttl: number };
  /**
   * Abort the request after this many milliseconds. Defaults to the
   * host's shared upstream timeout (10 000 ms). Raise it explicitly for
   * legitimately slow upstreams (bulk downloads, LLM generation).
   */
  timeoutMs?: number;
  /** Maximum successful JSON response bytes. Bulk operations must opt in explicitly. */
  maxResponseBytes?: number;
}

export interface HttpResponse<T> {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: T;
}

export interface BinaryHttpResponse extends Omit<HttpResponse<never>, "body"> {
  bytes: Uint8Array;
}

export interface StreamHttpResponse extends Omit<HttpResponse<never>, "body"> {
  /** Consume or cancel this stream. Its byte ceiling and request deadline remain active. */
  stream: ReadableStream<Uint8Array>;
}

export interface ResponseOptions extends HttpClientOptions {
  /** Hard ceiling applied before and while reading the response body. */
  maxBytes: number;
  /** Exact, case-insensitive media types accepted after parameters are removed. */
  contentTypes: readonly string[];
  /**
   * getText/postText/getStream only: statuses subject to contentTypes (default: all 2xx).
   * Must be a nonempty list of integer 2xx statuses. Other statuses still return bounded
   * bodies for caller classification. JSON and byte methods ignore this option.
   */
  successStatuses?: readonly number[];
  /**
   * getText/postText/getStream only: cancel unsuccessful bodies without reading
   * them and expose status/selected headers with an empty body. Opt in when
   * errors are classified from metadata (for example Retry-After on HTTP 429).
   * Success bodies retain media-type, byte, cancellation and deadline checks.
   */
  discardErrorBody?: boolean;
  /** Media type assumed only when the upstream omits Content-Type. Must be in contentTypes. */
  fallbackContentType?: string;
  /** Response headers to expose. Names are matched case-insensitively and returned lowercase. */
  responseHeaders?: readonly string[];
  /**
   * Reject redirects, or follow only the explicitly allowlisted target hosts.
   * Left unset, redirects are followed unless a caller header other than
   * User-Agent and the representation headers may carry a credential.
   */
  redirect?:
    | "error"
    | { allowedHosts: readonly string[]; follow203?: boolean; maxRedirects?: number };
}

export interface HttpClient {
  /**
   * GET bounded JSON. A non-2xx answer rejects with `FetchJsonHttpError` from
   * `@openmapx/core`, carrying `status` and the `Retry-After` delay but never the
   * URL. A caller header other than User-Agent and the representation headers
   * (Accept, Accept-Language, Content-Type, conditional request headers) may
   * carry a credential, so such a request refuses every redirect.
   */
  get<T = unknown>(url: string, options?: HttpClientOptions): Promise<T>;
  /** POST a JSON body with `params` in the query string. Errors and redirects as for `get`. */
  post<T = unknown>(url: string, body?: unknown, options?: HttpClientOptions): Promise<T>;
  getResponse<T = unknown>(url: string, options: ResponseOptions): Promise<HttpResponse<T>>;
  /** POST a JSON body and return any status with its bounded JSON body; `post` throws on non-2xx. */
  postResponse<T = unknown>(
    url: string,
    body: unknown,
    options: ResponseOptions,
  ): Promise<HttpResponse<T>>;
  getBytes(url: string, options: ResponseOptions): Promise<BinaryHttpResponse>;
  /** Return any status as bounded UTF-8 text; successful responses enforce contentTypes. */
  getText(url: string, options: ResponseOptions): Promise<HttpResponse<string>>;
  /** POST the supplied text without JSON encoding. Set its request Content-Type explicitly. */
  postText(url: string, body: string, options: ResponseOptions): Promise<HttpResponse<string>>;
  /** Return any status as a bounded stream; successful responses enforce contentTypes. */
  getStream(url: string, options: ResponseOptions): Promise<StreamHttpResponse>;
}

export type { CacheClient } from "@openmapx/mobility-core/cache";

export interface Logger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
}

/** The statements of one `DatabaseClient.transaction` callback. */
export interface DatabaseTransaction {
  execute<T = unknown>(query: string, params?: unknown[]): Promise<T>;
}

/**
 * `ctx.db`: present when the manifest requires the `postgis` service or
 * declares `database.migrations: true`. An integration that ships migrations
 * owns the schema named in `schema`; in both methods its search path is
 * that schema, then `extensions`, where PostGIS lives. `public` is not on
 * it: name platform tables with their schema.
 */
export interface DatabaseClient {
  /** One statement on the request-path pool, which ends it after five seconds. */
  execute<T = unknown>(
    query: string,
    params?: unknown[],
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  /**
   * Runs `fn` in one transaction that commits when `fn` resolves and rolls
   * back when it rejects. `timeoutMs` (default 30 000, at least 1 000, at most
   * 900 000) bounds the wait for a connection, `fn`, each statement and each
   * pause between statements; when one of them outlasts it, the transaction
   * is rolled back and the call rejects with `ProviderTimeoutError`. Once `fn`
   * has resolved, the COMMIT decides: the call settles with its outcome, even
   * past `timeoutMs`, and the COMMIT itself may last up to `timeoutMs` again.
   * So a `ProviderTimeoutError` always means nothing was committed.
   *
   * An integration's transactions run one at a time, in the order they were
   * called; `execute` calls are not queued behind them. A `transaction` called
   * inside `fn` is refused at once; use the `tx` passed to `fn`.
   */
  transaction<T>(
    fn: (tx: DatabaseTransaction) => Promise<T>,
    options?: { timeoutMs?: number },
  ): Promise<T>;
  /** The schema the integration owns; absent when it ships no migrations. */
  readonly schema?: string;
}

/**
 * When a task registered with `ctx.schedule` runs: exactly one of `cron` (five
 * fields, minute precision, evaluated in UTC) and `everyMs` (at least 60 000).
 * `deadlineMs` (1 000 to 21 600 000) bounds each run.
 */
export interface ScheduleOptions {
  cron?: string;
  everyMs?: number;
  deadlineMs: number;
}

/**
 * What an integration that stores personal data does for one person, named
 * by `subjectId`, the platform's account id. `erase` removes everything the
 * integration holds about the person. It runs after the account is deleted,
 * so rows that cascade from `"user"` are already gone; it may also run again
 * for the same person. It must succeed when it finds nothing. After `erase`,
 * the integration must not store data about that account again, for example
 * from a scheduled task or a provider request that was already under way.
 * The host gives each call 30 seconds.
 */
export interface SubjectDataHandler {
  /**
   * Returns what the integration holds about the person `subjectId`, and
   * only about that person, for the person's data export: plain
   * JSON-serialisable values (objects, arrays, strings, numbers, booleans,
   * `null`), at most 8 MiB once written as JSON. An answer that is larger,
   * cannot be written as JSON or takes longer than 30 seconds is left out of
   * the export, which then names the integration. `toJSON` methods and
   * getters of the returned value run synchronously in the API process while
   * the host writes it, and nothing can interrupt them there; a loop in one
   * stops the whole API.
   */
  export(subjectId: string): Promise<unknown>;
  erase(subjectId: string): Promise<void>;
}

/** A `:name` segment's param name, without a `.png`-style or `-` suffix after it. */
type RouteParamName<Segment extends string> = Segment extends `${infer Name}.${string}`
  ? RouteParamName<Name>
  : Segment extends `${infer Name}-${string}`
    ? RouteParamName<Name>
    : Segment;

/** Each `:name` segment of a literal path and `*` for a trailing wildcard; `unknown` when there are none. */
type DeclaredRouteParams<Path extends string> =
  (Path extends `${string}:${infer Segment}/${infer Rest}`
    ? { [Name in RouteParamName<Segment>]: string } & DeclaredRouteParams<Rest>
    : Path extends `${string}:${infer Segment}`
      ? { [Name in RouteParamName<Segment>]: string }
      : unknown) &
    (Path extends `${string}*` ? { "*": string } : unknown);

/** One object type with the properties of every member of an intersection. */
type Flatten<T> = { [Key in keyof T]: T[Key] };

/**
 * The params a literal route path declares: each `:name` segment, and `*` for a
 * trailing wildcard. A literal path without any declares none, and a path only
 * known as `string` declares any param.
 */
export type RouteParams<Path extends string> = string extends Path
  ? Record<string, string>
  : unknown extends DeclaredRouteParams<Path>
    ? Record<string, never>
    : Flatten<DeclaredRouteParams<Path>>;

/** A request to a route whose literal path declares no params, such as `/stops/search`. */
export type ParamlessRouteRequest = RouteRequest<RouteParams<"/">>;

/**
 * A route handler. Its request is compared contravariantly, so `registerRoute`
 * refuses a handler that reads a param its literal path does not declare, while
 * a handler typed with the default params fits any path.
 */
export type RouteHandler<Params = Record<string, string>> = (
  req: RouteRequest<Params>,
  reply: RouteReply,
) => Promise<void> | void;

export interface RouteRequest<Params = Record<string, string>> {
  query: RouteQuery;
  /**
   * Path params, already decoded exactly once by the host (an encoded `/`
   * stays inside its param). Handlers must not decode them again. A handler
   * passed to `registerRoute` sees exactly the params its path declares.
   */
  params: Params;
  body: unknown;
  /**
   * Authenticated user id. Populated when the route was registered with
   * `{ requireAuth: true }`, where the host rejects unauthenticated callers
   * with 401 before invoking the handler, so this field is non-null inside
   * auth-required handlers. A route registered with `{ optionalAuth: true }`
   * sees it only when the caller presented a valid session.
   */
  userId?: string;
  /**
   * Opaque key for the caller's network, derived by the host from the same
   * trusted address its own rate limits use (an IPv4 address or an IPv6 /64,
   * read through configured proxies only). It is stable across requests and
   * replicas, cannot be chosen by the caller and cannot be turned back into
   * the address. Use it for per-client quotas, never as an identity: several
   * people can share one network.
   */
  clientKey: string;
  /**
   * The incoming request's HTTP headers, forwarded as-is from Fastify.
   * Node lowercases every header name when parsing the request, so read
   * `if-none-match`, not `If-None-Match`.
   */
  headers: Record<string, string | string[] | undefined>;
  /** Aborts when the caller disconnects. */
  signal?: AbortSignal;
}

export interface RouteReply {
  send: (data: unknown) => void;
  status: (code: number) => { send: (data: unknown) => void };
  header: (name: string, value: string) => void;
  type: (contentType: string) => void;
}

export interface RouteOptions {
  /** Require a valid session; respond 401 before invoking the handler otherwise. */
  requireAuth?: boolean;
  /**
   * Resolve the caller's session when one is presented and pass its user id
   * as `req.userId`; callers without a valid session still reach the handler.
   * Ignored when `requireAuth` is set.
   */
  optionalAuth?: boolean;
  /**
   * Host-owned limiter bucket. Every integration route uses exactly one tier:
   * `public` (the default), `expensive` for routes that fan out to a costly
   * upstream, `routing` for turn-by-turn directions, `typeahead` for routes a
   * client calls while the user types, `tile` for map-tile fan-out, and
   * `contribution` and `enrollment` for user contributions and reporter-key
   * enrollment relayed under a relay credential, which the upstream no longer
   * limits per client address.
   */
  rateLimitTier?:
    | "public"
    | "expensive"
    | "routing"
    | "typeahead"
    | "tile"
    | "contribution"
    | "enrollment";
  /**
   * Largest request body the route accepts, in bytes. The host answers 413 to
   * anything larger, and also caps this value at 8 MiB. Routes that do not
   * declare it accept up to 1 MiB.
   */
  bodyLimit?: number;
  /**
   * Let browsers keep the answer for as long as its `Cache-Control` header
   * says. Only for packaged data and for files addressed by their hash, whose
   * address does not show what a visitor looked at, or that the web app
   * requests with `cache: "no-store"`. Every other answer is sent as
   * `private, no-store`, so that switching an integration off takes effect at
   * once and no trace of a visitor's map stays in the browser.
   */
  browserCache?: boolean;
}

export interface HealthCheckResult {
  status: "up" | "down" | "unconfigured";
  responseTime?: number;
  error?: string;
}

export type CustomHealthCheckFn = () => Promise<HealthCheckResult>;

export type {
  AiSearchDisclosure,
  Disclosure,
  EmailDisclosure,
  EmailProvider,
  TransferSafeguard,
} from "@openmapx/core/api-contracts";

export interface SecretsClient {
  /** Retrieve a decrypted secret from the vault, or null if not stored. */
  get(key: string): Promise<string | null>;
}

/**
 * Minimal ProviderHealthHandle shape: the actual implementation lives in
 * `apps/api/src/services/provider-health/`. Declared here as a structural
 * interface so the integration framework doesn't depend on apps/api at
 * compile time.
 *
 * Orchestrators consult the handle before dispatching a provider call and
 * record success/failure (with timing) afterwards. Persistence + sliding
 * window failure rate live in the host implementation.
 */
export type ProviderHealthCountedOutcome =
  "timeout" | "connection" | "upstream_5xx" | "auth" | "invalid_payload";

export type ProviderHealthNonCountedOutcome =
  "valid_empty" | "policy" | "input" | "quota" | "caller_cancelled";

export type ProviderHealthFailureOutcome =
  ProviderHealthCountedOutcome | ProviderHealthNonCountedOutcome;

export interface ProviderHealthSnapshot {
  state: "healthy" | "degraded" | "open" | "half-open";
  successCount: number;
  failureCount: number;
  countedFailureCount: number;
  consecutiveSuccesses: number;
  consecutiveFailures: number;
  windowFailureRate: number | null;
  emaLatencyMs: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureOutcome: ProviderHealthFailureOutcome | null;
  lastOperatorMessage: string | null;
  retryAt: string | null;
  ownsHalfOpenProbe: boolean;
  diagnostic?: "store_unavailable" | "invalid_record";
}

export interface ProviderHealthHandle {
  /** Returns false when the provider is currently in cooldown. */
  isHealthy(providerId: string): Promise<boolean>;
  /** Record a successful call with its measured latency. */
  recordSuccess(providerId: string, latencyMs: number): Promise<void>;
  /**
   * Record a failed call. `reason` is truncated to 200 chars on the host.
   * Never record `caller_cancelled`: a cancellation goes to metrics only, and
   * the host ignores it so it cannot change counts, the last error or latency.
   * `latencyMs` is the wall-clock time elapsed before the failure surfaced
   * (so timeouts still contribute to the EMA).
   */
  recordFailure(
    providerId: string,
    latencyMs: number,
    outcome: ProviderHealthFailureOutcome,
    operatorMessage?: string,
    /** Serial fallback chains can skip the usual sampling period for a transport outage. */
    openImmediately?: boolean,
  ): Promise<void>;
  /** Read the deterministic state and atomically claim an eligible half-open probe. */
  getSnapshot(providerId: string): Promise<ProviderHealthSnapshot>;
  /**
   * The owner token of a half-open lease this host instance currently holds
   * for the provider. Read it when a call starts; a call that started without
   * one is not the probe.
   */
  heldProbe?(providerId: string): string | undefined;
  /**
   * Release a half-open lease without recording any outcome, when the probe
   * call was cancelled. Deletes the lease only while it still holds the token.
   */
  releaseProbe?(providerId: string, probeToken: string): Promise<void>;
}

/**
 * Minimal MetricsRecorder shape: the actual implementation lives in
 * `apps/api/src/services/metrics/`. Declared here as a structural interface
 * so the integration framework doesn't depend on apps/api at compile time.
 *
 * Outcome labels follow a closed enum: `"ok"` (call returned a value),
 * `"empty"` (call succeeded but returned null / empty list), `"error"` (call
 * threw / rejected), `"timeout"` and `"cancelled"` (deadline and caller
 * cancellation respectively), or `"skipped"` (orchestrator pre-flight
 * skipped the call before invoking the provider).
 */
export type ProviderCallOutcome = "ok" | "empty" | "error" | "skipped" | "timeout" | "cancelled";

export interface AirQualityMetrics {
  method: "current" | "forecast" | "stations" | "pollutants" | "raster-times" | "raster-tile";
  outcome: "ok" | "partial" | "empty" | "unavailable" | "rejected" | "error";
  cacheResult: "fresh" | "stale" | "stale-if-error" | "miss" | "bypass";
  headlineClass: "official" | "computed-ground" | "raw-ground" | "hybrid" | "model" | "none";
  rejectionCode:
    | "none"
    | "wrong-standard"
    | "unverified-method"
    | "invalid-schema"
    | "invalid-time"
    | "incomplete-window"
    | "incoherent-evidence"
    | "policy"
    | "quota";
  quotaTruncated: boolean;
  evidenceCount: number;
  latencyMs: number;
}

export interface AirQualityProviderCallMetrics {
  providerId: string;
  method: "current" | "forecast" | "stations" | "raster-times" | "raster-tile";
  outcome: ProviderCallOutcome;
  cacheResult:
    | "fresh"
    | "stale"
    | "stale-if-error"
    | "miss"
    | "bypass"
    | "provider-managed"
    | "unknown";
  suppression: "none" | "health" | "policy";
  latencyMs: number;
}

export interface AirQualityRasterMetrics {
  state: "current" | "stale" | "unavailable";
  ageSeconds: number;
}

export type TransitDecisionOperation = "plan" | "routes" | "refresh" | "realtime";
export type TransitDecisionReason =
  | "selected"
  | "authoritative_empty"
  | "transport_failure"
  | "unsupported"
  | "refresh_success"
  | "refresh_fallback"
  | "realtime_complete";

export interface TransitReachabilityMetrics {
  operation: "capabilities" | "surface" | "exact" | "isochrone";
  source: "self-hosted-motis" | "transitous" | "none";
  capabilityState:
    | "available"
    | "operator-disabled"
    | "hosted-source"
    | "street-routing-disabled"
    | "endpoint-unverified"
    | "runtime-unhealthy"
    // Exportable polygons are gated separately from exact checks.
    | "polygons-disabled";
  outcome: "ok" | "unavailable" | "error" | "timeout" | "cancelled";
  cacheOutcome: "hit" | "miss" | "none";
  errorKind:
    | "none"
    | "unavailable"
    | "timeout"
    | "invalid-response"
    | "unsupported"
    | "upstream"
    // Rejected by the isochrone single-flight limit rather than by MOTIS.
    | "busy";
  latencyMs: number;
  rawSeedCount?: number;
  seedCount?: number;
  gridMetres?: number;
  destinationCount?: number;
  batchCount?: number;
}

export interface MetricsRecorder {
  recordProviderCall(
    labels: { providerId: string; method: string; outcome: ProviderCallOutcome },
    latencyMs: number,
  ): void;
  recordTransitDecision?(
    labels: {
      operation: TransitDecisionOperation;
      providerId: string;
      role: "baseline" | "fallback" | "enrichment" | "regional" | "none";
      reason: TransitDecisionReason;
    },
    value?: number,
  ): void;
  recordTransitReachability?(metrics: TransitReachabilityMetrics): void;
  /**
   * Record the end-to-end result of a routing request. The host implementation
   * keeps these labels bounded to provider/mode/operation and uses the values
   * for route-count, latency, and traffic-baseline observability.
   */
  recordRoutingRequest?(metrics: {
    providerId: string;
    mode: string;
    operation: "directions" | "optimize";
    outcome: "ok" | "error";
    liveTraffic: boolean;
    closureAvoidance: boolean;
    latencyMs: number;
    routeCount?: number;
    alternateCount?: number;
    trafficDelaySeconds?: number;
    baselineAvailable: boolean;
  }): void;
  recordAirQuality?(metrics: AirQualityMetrics): void;
  recordAirQualityProviderCall?(metrics: AirQualityProviderCallMetrics): void;
  recordAirQualityRasterAge?(metrics: AirQualityRasterMetrics): void;
}

/**
 * Minimal AttributionIndex shape: the actual implementation lives in
 * `apps/api/src/services/attribution/`. Declared here as a structural
 * interface so the integration framework doesn't depend on apps/api at
 * compile time.
 *
 * @hostImplemented
 */
export interface AttributionIndexHandle {
  /** Capture named source metadata before an acquisition; never display the whole catalogue. */
  list?(): import("@openmapx/mobility-core/attribution").Attribution[];
  getById(sourceId: string): import("@openmapx/mobility-core/attribution").Attribution | undefined;
  getForMotisFile(
    filename: string,
  ): import("@openmapx/mobility-core/attribution").Attribution | undefined;
  dedupAndOrder(
    attrs: import("@openmapx/mobility-core/attribution").Attribution[],
  ): import("@openmapx/mobility-core/attribution").Attribution[];
  /** Enumerate every loaded MOTIS feed tag. */
  listMotisFeedTags(): string[];
}

/**
 * What the host gives an integration's `setup`: the public contract of
 * `@openmapx/integration-sdk`. An installed integration receives a frozen
 * object with exactly these members; that is the contract it compiles
 * against, not an isolation boundary, since installed code runs with full
 * access to the process. Once the host has unloaded an installed
 * integration (left it out, or retired its generation on a reload), the
 * registering methods do nothing and log one warning per method, so late work
 * the integration scheduled cannot reach the next generation.
 *
 * @hostImplemented
 */
export interface IntegrationContext {
  readonly id: string;
  readonly manifest: IntegrationManifest;
  readonly config: Record<string, unknown>;

  readonly http: HttpClient;
  readonly cache: CacheClient;
  readonly db?: DatabaseClient;
  readonly log: Logger;
  readonly secrets: SecretsClient;

  /** Distributed cache/lease/quota runtime. Absent when no production store is configured. */
  readonly upstreamRuntime?: UpstreamRuntime;

  /**
   * Typed registrar for transit providers: enforces the canonical
   * `TransitProvider` shape at compile time. Registered providers are stored
   * under the `transit` domain key.
   */
  registerTransitProvider(provider: TransitProvider): void;
  /**
   * Typed registrar for realtime (live-transit) providers: vehicle
   * positions, alerts, trip updates. Stored under the `live-transit` key.
   */
  registerRealtimeProvider(provider: RealtimeProvider): void;
  /**
   * Typed registrar for mobility data-source providers (bike-sharing,
   * car-sharing, scooter-sharing, parking, fuel, EV charging, webcams).
   * Stored under the `data-source` key.
   */
  registerMobilityDataSource(provider: MobilityDataSourceProvider): void;
  /** Typed registrar for weather providers. Stored under the `weather` key. */
  registerWeatherProvider(provider: WeatherProvider): void;
  /** Typed registrar for air-quality evidence providers. Stored under the `air-quality` key. */
  registerAirQualityProvider(provider: AirQualityProvider): void;
  /** Typed registrar for geocoding providers. Stored under the `geocoding` key. */
  registerGeocodingProvider(provider: GeocodingProvider): void;
  /** Typed registrar for routing providers. Stored under the `routing` key. */
  registerRoutingProvider(provider: RoutingProvider): void;
  /**
   * Typed registrar for ride-hailing providers. Stored under the
   * `ride-hailing` key; the `ride-hailing` orchestrator collects them.
   */
  registerRideProvider(provider: RideProvider): void;
  /**
   * Typed registrar for road-conditions providers (live incidents, roadworks,
   * closures, hazards). Stored under the `road-conditions` key; the
   * `road-conditions` orchestrator merges all registered providers.
   */
  registerRoadConditionsProvider(provider: RoadConditionsProvider): void;
  /**
   * Typed registrar for fuel-station providers (stations, products, prices).
   * Stored under the `fuel-stations` key; the `fuel` orchestrator merges all
   * registered providers.
   */
  registerFuelStationProvider(provider: FuelStationProvider): void;
  /**
   * Typed registrar for parking-site providers (sites, areas, counts, rates).
   * Stored under the `parking-sites` key; the `parking` orchestrator merges
   * all registered providers.
   */
  registerParkingSiteProvider(provider: ParkingSiteProvider): void;
  /**
   * Typed registrar for charging-site providers (sites, EVSEs, connectors,
   * live status, tariffs). Stored under the `charging-sites` key; the
   * `ev-charging` orchestrator merges all registered providers.
   */
  registerChargingSiteProvider(provider: ChargingSiteProvider): void;
  /**
   * Typed registrar for camera providers (cameras, views, current stills).
   * Stored under the `cameras` key; the `webcam` orchestrator merges all
   * registered providers.
   */
  registerCameraProvider(provider: CameraProvider): void;
  /**
   * Typed registrar for message-sign providers (dynamic message signs and
   * what each shows). Stored under the `message-signs` key; the
   * `message-signs` orchestrator merges all registered providers.
   */
  registerMessageSignProvider(provider: MessageSignProvider): void;
  /**
   * Register a 3D landmark model catalogue provider (`landmark-models`
   * domain). The host checks that its id is the integration's id and that
   * every source id is a manifest data source.
   */
  registerLandmarkModelProvider(provider: LandmarkModelProvider): void;
  /**
   * Typed registrar for road-weather providers (road weather stations and
   * what they measure). Stored under the `road-weather` key; the
   * `road-weather` orchestrator merges all registered providers.
   */
  registerRoadWeatherProvider(provider: RoadWeatherProvider): void;
  /**
   * Typed registrar for service-vehicle providers (where road service
   * vehicles are and what they do). Stored under the `service-vehicles` key;
   * the `road-maintenance` orchestrator merges all registered providers.
   */
  registerServiceVehicleProvider(provider: ServiceVehicleProvider): void;
  /**
   * Typed registrar for border-crossing providers (crossings and their
   * queues). Stored under the `border-crossings` key; the `border-crossings`
   * orchestrator merges all registered providers.
   */
  registerBorderCrossingProvider(provider: BorderCrossingProvider): void;
  /**
   * Typed registrar for hazards providers (alerts, natural hazards, fire
   * detections). Stored under the `hazards` key; the hazards orchestrator
   * merges all registered providers.
   */
  registerHazardsProvider(provider: HazardsProvider): void;
  /** Typed registrar for photo providers. Stored under the `photos` key. */
  registerPhotoProvider(provider: PhotoProvider): void;
  /** Typed registrar for street-level imagery providers. Stored under the `street-level-imagery` key. */
  registerStreetLevelProvider(provider: StreetLevelProvider): void;
  /** Typed registrar for review providers. Stored under the `reviews` key. */
  registerReviewProvider(provider: ReviewProvider): void;
  /** Typed registrar for POI search providers. Stored under the `poi-search` key. */
  registerPoiSearchProvider(provider: PoiSearchProvider): void;
  /** Typed registrar for unified search suggestion providers. Stored under `search-suggestions`. */
  registerSearchSuggestionProvider(provider: SearchSuggestionProvider): void;
  /** Typed registrar for knowledge providers. Stored under the `knowledge` key. */
  registerKnowledgeProvider(provider: KnowledgeProvider): void;
  /** Typed registrar for tide and water-level providers. Stored under the `tides` key. */
  registerTidesProvider(provider: TidesProvider): void;
  /** Typed registrar for GTFS catalog providers. Stored under the `gtfs-catalog` key. */
  registerGtfsCatalogProvider(provider: GtfsCatalogProvider): void;
  registerRoute<Path extends string>(
    method: string,
    path: Path,
    handler: RouteHandler<RouteParams<Path>>,
    options?: RouteOptions,
  ): void;
  registerHealthCheck(fn: CustomHealthCheckFn): void;
  /**
   * Replace this integration's data sources. Only for a manifest with
   * `runtimeDataSources: true`; throws otherwise. Each source is validated
   * like a static manifest entry (its `domain` must be one of the manifest
   * domains) and an invalid or duplicate one is dropped with a warning, as is
   * one whose sourceId another live integration already declares. Returns the
   * sources the host accepted: an integration serves only those, since a
   * dropped source is neither credited nor gated by the data-use policy. The
   * host then serves the list through `GET /api/integrations` (legal pages,
   * attribution), re-indexes attribution and re-evaluates the data-use policy.
   * A reload starts the new generation with an empty list, so call this again
   * from `setup()` or once the upstream list is known. A provider that reads
   * `ctx.manifest.dataSources` when it is registered (air-quality's contract
   * check does) sees only the list set by then, so register such providers
   * after the first call.
   */
  setDataSources(list: IntegrationDataSource[]): IntegrationDataSource[];

  /**
   * Publish a synchronous process-wide runtime mutation with this integration
   * generation. During a hot reload the host defers the callback until every
   * integration has staged successfully; during initial startup it runs now.
   * A rollback restores the prior state if the candidate generation is discarded.
   */
  onActivate(activate: () => void, rollback?: () => void): void;
  onShutdown(cleanup: () => Promise<void>): void;

  /**
   * Runs `handler` on a schedule once the integration's generation is live.
   * Call it from `setup()`: it throws there on a name that does not match
   * `^[a-z0-9][a-z0-9-]{0,63}$` or that the integration already scheduled,
   * and on invalid `options`; a call after `setup()` has returned is ignored
   * with a warning. An `everyMs` task first runs one interval after the
   * generation goes live; a tick missed while the API was down is not made up.
   * A run is skipped while the task's previous run has not settled. The run's
   * `signal` aborts at `deadlineMs`, when a reload replaces the integration and
   * when the API stops; a run still going at its deadline is recorded as
   * failed. Each run is listed in the administration's Activity.
   */
  schedule(
    name: string,
    options: ScheduleOptions,
    handler: (run: { signal: AbortSignal }) => Promise<void>,
  ): void;

  /**
   * Registers how the host erases and exports what this integration holds
   * about a person. Call it from `setup()`, at most once; a second call
   * throws. An account deletion is recorded for every integration that
   * registered a handler, also while the integration cannot run, and `erase`
   * is called until it succeeds.
   */
  registerSubjectDataHandler(handler: SubjectDataHandler): void;

  /**
   * Which of the integration's own source IDs (its `dataSources[].sourceId`s,
   * and its id where a source carries it) the operator's data-use policy
   * (non-commercial / grey-area) currently disallows; never another
   * integration's. An integration answers
   * a request for such a source with HTTP 451 or skips it, and makes no
   * upstream call for it. Read it per request; the policy can change at any
   * time. Empty when the policy permits everything; absent on hosts that do
   * not enforce a policy.
   */
  getDisallowedSourceIds?(): Promise<ReadonlySet<string>>;

  /**
   * Returns the resolved target for a `requires:` entry declared by this integration.
   *
   * @param key - Either a specific service slug ("valhalla") for `{ service: "valhalla" }`
   *   requirements, or a capability name ("routing-engine") for `{ capability: "routing-engine" }`
   *   requirements.
   * @returns `{ serviceId, url, enabled }` when the requirement is satisfied and the service
   *   is reachable, `null` otherwise.
   */
  getRequiredService(key: string): { serviceId: string; url: string; enabled: boolean } | null;

  /**
   * The instance of a platform backend this integration should query: its
   * enabled self-hosted requirement, then its own URL setting (manifest
   * `endpointConfigKeys`), then the operator's URL, then the public default.
   * A `${endpoint:<id>}` health check resolves the same instance. Null when
   * none is set and the backend has no public default (a self-hosted MOTIS).
   */
  resolvePlatformEndpoint(id: PlatformEndpointId): ResolvedPlatformEndpoint | null;
}

/**
 * The context the host builds for every integration. Built-in integrations
 * receive all of it; the members beyond `IntegrationContext` serve the
 * built-in orchestrators (provider order, health, metrics, policy and peer
 * discovery) and are not part of the public SDK, so the host does not hand
 * them to an installed integration.
 *
 * @hostImplemented
 */
export interface HostIntegrationContext extends IntegrationContext {
  /**
   * Optional handle to the host's AttributionIndex. When present, providers
   * and orchestrators can resolve sourceIds against the MOTIS license.json +
   * integration-manifest dataSources without re-reading those sources.
   * Undefined when the host has not initialised an index (e.g. tests, dev
   * scripts).
   */
  readonly attributionIndex?: AttributionIndexHandle;

  /**
   * Optional handle to the host's persistent ProviderHealth tracker. When
   * present, orchestrators record latency + outcome per call so the host can
   * compute sliding-window failure rates and auto-disable misbehaving
   * providers across process restarts. Undefined in tests / dev scripts; the
   * orchestrator treats the absence as "all providers healthy".
   */
  readonly providerHealth?: ProviderHealthHandle;

  /**
   * Optional handle to the host's OpenTelemetry metrics recorder. When
   * present, orchestrators bump a per-call counter + histogram alongside the
   * provider-health write: same `(providerId, method, outcome)` labels both
   * places. Undefined when the host has not wired OTEL (tests, CLI scripts).
   */
  readonly metricsRecorder?: MetricsRecorder;

  /** Host-signed, purpose-scoped cursor codec. Absent when no server signing secret is configured. */
  readonly cursorCodec?: OpaqueCursorCodec;

  registerDisclosure(disclosure: Disclosure): void;

  /** Query all enabled integrations registered under a domain. */
  getIntegrationsByDomain(domain: string): LoadedIntegration[];

  /**
   * The operator's provider order for a domain: integration ids from the
   * `providerOrder` setting of the domain's orchestrator integration, read
   * whether or not that integration is enabled. An id may name an integration
   * that is not loaded. Empty for a domain without an orchestrator.
   * `collectOrderedProviders` applies it.
   */
  getProviderOrder(domain: string): readonly string[];

  /**
   * First 16 hex characters of the SHA-256 of the providers that serve a
   * domain, in the order `collectOrderedProviders` serves them: listed
   * integrations in list order, then unlisted ones in the domain's fallback
   * order (provider `priority` and the like), each provider named by its
   * integration id and its own id. Unlisted providers count only where the
   * domain appends them. It changes whenever that order changes, whether
   * through the operator's list, a priority or a provider joining or leaving,
   * so a cache key that includes it stops serving answers built from another
   * order of providers.
   */
  getProviderOrderFingerprint(domain: string): string;

  /**
   * Every source ID (`dataSources[].sourceId` of any integration) currently
   * disallowed by the operator's data-use policy, where the public member
   * lists only the integration's own. Orchestrators skip providers whose
   * source is in this set and fall back to the next.
   */
  getDisallowedSourceIds?(): Promise<Set<string>>;

  /** Authoritative, leased policy identity for matching traffic application receipts. */
  getRoadConditionsPolicySnapshot?(): Promise<{
    authoritative: boolean;
    revision: string;
    validUntil: string | null;
    disallowedSourceIds: string[];
    /** Host-only data rights for already acquired observations, independent of outbound grants. */
    disallowedDataSourceIds?: string[];
    /** Host cache identity including current recipient choices and publisher catalogue. */
    displayRevision?: string;
    /** Whether a source whose rights are unclear (a permission `unknown`) may be used. */
    allowGreyArea?: boolean;
    /** Whether a source whose licence forbids commercial use may be used. */
    allowNonCommercial?: boolean;
  }>;

  /**
   * Integration ids whose data sources are entirely disallowed by the operator's
   * data-use policy. Orchestrators that key on the integration/provider rather
   * than a per-item `source` field (transit, knowledge) skip providers belonging
   * to these integrations and fall back to the next. Empty when the policy permits
   * everything; absent on hosts that don't enforce a policy.
   */
  getDisallowedIntegrationIds?(): Promise<Set<string>>;
}
