import { BlockList, isIP, type Socket } from "node:net";
import {
  isSupportedMobileProtocol,
  MOBILE_PROTOCOL_HEADER,
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_MIN,
  MOBILE_PROTOCOL_UNSUPPORTED,
} from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import { TWO_FACTOR_REQUIRED } from "@openmapx/core/server-api";
import type {
  FastifyBaseLogger,
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import { LogController } from "fastify";
import { configuredTrustedWebOrigins } from "./utils/csrf.js";
import { extensionsNetworkPeer } from "./utils/extensions-network.js";
import type { RateLimiter } from "./utils/rate-limit.js";
import { safeErrorClass } from "./utils/safe-log-fields.js";

export function controlledRequestLoggingOptions(loggerInstance: FastifyBaseLogger): {
  loggerInstance: FastifyBaseLogger;
  logController: LogController;
} {
  return {
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
  };
}

function controlledRequestId(request: FastifyRequest): string {
  const requestId = String(request.id);
  return /^[A-Za-z0-9_-]{1,128}$/.test(requestId) ? requestId : "unknown";
}

function controlledMethod(request: FastifyRequest): string {
  return /^[A-Z]{1,16}$/.test(request.method) ? request.method : "OTHER";
}

function matchedRoutePattern(request: FastifyRequest): string {
  const route = request.routeOptions?.url;
  if (
    typeof route !== "string" ||
    !route.startsWith("/") ||
    route.length > 512 ||
    /[?#\p{Cc}]/u.test(route)
  ) {
    return "unmatched";
  }
  return route;
}

export function registerControlledRequestLogging(
  server: FastifyInstance,
  options: { now?: () => number } = {},
): void {
  const now = options.now ?? (() => performance.now());
  const starts = new WeakMap<FastifyRequest, number>();
  const duration = (request: FastifyRequest): number => {
    const startedAt = starts.get(request) ?? now();
    return Math.max(0, Math.round((now() - startedAt) * 1_000) / 1_000);
  };

  server.addHook("onRequest", (request, _reply, done) => {
    starts.set(request, now());
    request.log.info(
      {
        event: "request.start",
        requestId: controlledRequestId(request),
        method: controlledMethod(request),
      },
      "Request started",
    );
    done();
  });

  server.addHook("onError", (request, reply, error, done) => {
    // A client that hung up (a map cancelling tiles, a search superseded by
    // the next keystroke) aborts the handler, which then throws. Nothing is
    // sent, so it is not a server failure.
    if (reply.raw.destroyed) {
      request.log.info(
        {
          event: "request.aborted",
          requestId: controlledRequestId(request),
          method: controlledMethod(request),
          route: matchedRoutePattern(request),
          durationMs: duration(request),
          errorClass: safeErrorClass(error),
        },
        "Client closed the request",
      );
      starts.delete(request);
      done();
      return;
    }
    const statusCode =
      typeof error.statusCode === "number" && error.statusCode >= 400
        ? error.statusCode
        : Math.max(500, reply.statusCode);
    const fields = {
      requestId: controlledRequestId(request),
      method: controlledMethod(request),
      route: matchedRoutePattern(request),
      statusCode,
      durationMs: duration(request),
      errorClass: safeErrorClass(error),
    };
    // A refused request (no session, bad input, missing resource) is the
    // client's outcome, not a server fault. Logging it at `info` keeps it out
    // of the persisted error log, which anyone could otherwise fill with one
    // row per anonymous request.
    if (statusCode < 500) {
      request.log.info({ event: "request.rejected", ...fields }, "Request rejected");
    } else {
      request.log.error({ event: "request.error", ...fields }, "Request failed");
    }
    done();
  });

  server.addHook("onResponse", (request, reply, done) => {
    request.log.info(
      {
        event: "request.complete",
        requestId: controlledRequestId(request),
        method: controlledMethod(request),
        route: matchedRoutePattern(request),
        statusCode: reply.statusCode,
        durationMs: duration(request),
      },
      "Request completed",
    );
    starts.delete(request);
    done();
  });
}

/**
 * Closes the connection of a request whose body has still not fully arrived
 * `ms` after the request began, so a client that trickles bytes cannot hold a
 * socket and the memory buffered for its body. That covers a request the server
 * has already answered without reading its body, such as a rejected credential:
 * the rest of the body is discarded, but only the deadline ends a sender that
 * never finishes it.
 *
 * A request with no body, or whose body has arrived, is never cut, however long
 * its response takes: an event stream or a job wait outlasts the deadline.
 *
 * This is deliberately not Fastify's `requestTimeout`: that bounds the whole
 * request and would cut a long, healthy upload or stream.
 */
export function registerBodyReadDeadline(server: FastifyInstance, options: { ms: number }): void {
  // No deadline outlives the server, whatever state its request was left in.
  const armed = new Set<ReturnType<typeof setTimeout>>();
  server.addHook("onClose", (_instance, done) => {
    for (const timer of armed) clearTimeout(timer);
    armed.clear();
    done();
  });

  server.addHook("onRequest", (request, reply, done) => {
    const raw = request.raw;
    // Node dispatches the request once the headers are in, so whether a body is
    // still outstanding can only be known when the deadline expires.
    const timer = setTimeout(() => {
      if (raw.complete) return;
      request.log.warn(
        {
          event: "request.body-deadline",
          requestId: controlledRequestId(request),
          method: controlledMethod(request),
          route: matchedRoutePattern(request),
          deadlineMs: options.ms,
        },
        "Closed a request whose body did not arrive in time",
      );
      raw.destroy();
    }, options.ms);
    timer.unref();
    armed.add(timer);
    let watchedSocket: Socket | undefined;
    const stop = () => {
      clearTimeout(timer);
      armed.delete(timer);
      watchedSocket?.off("close", stop);
    };
    // The body finished, or the request was destroyed with its socket.
    raw.once("end", stop);
    raw.once("close", stop);
    // Once a response has gone out, Node stops tracking its request, so the
    // request is no longer destroyed with the socket and emits neither event
    // when the client leaves. A response sent while the body is still arriving
    // (a rejected credential, a 413) therefore does not stop the clock, but the
    // socket closing does. The listener comes off again in `stop`, so a
    // keep-alive socket does not collect one per request.
    reply.raw.once("close", () => {
      if (raw.complete) {
        stop();
        return;
      }
      const socket = raw.socket;
      if (socket.destroyed) {
        stop();
        return;
      }
      watchedSocket = socket;
      socket.once("close", stop);
    });
    done();
  });
}

export interface ShutdownServerOptions {
  /** How long open connections, such as event streams, may keep the listener from closing. */
  graceMs: number;
  /** How much longer to wait for the close to finish once the remaining connections are cut. */
  forceMs: number;
  log: Pick<FastifyBaseLogger, "warn" | "error">;
  /** Runs once the listener has closed, or once waiting for it has been given up. */
  afterClose: () => Promise<void>;
}

/**
 * Stops the server before anything it serves is torn down: the listener closes
 * first and `afterClose` runs only then, so no request reaches a removed
 * integration. Connections still open after `graceMs` (an event stream never
 * ends by itself) are cut, and if the close still has not finished `forceMs`
 * later, shutdown goes on regardless instead of waiting forever.
 */
export async function shutdownServer(
  server: FastifyInstance,
  options: ShutdownServerOptions,
): Promise<void> {
  const closing = server.close().catch((err) => {
    options.log.error({ errorClass: safeErrorClass(err) }, "Closing the server failed");
  });
  const timers: ReturnType<typeof setTimeout>[] = [];
  const settled = Symbol("settled");
  const gaveUp = new Promise<typeof settled>((resolve) => {
    timers.push(
      setTimeout(() => {
        options.log.warn(
          { graceMs: options.graceMs },
          "Connections still open at the shutdown deadline; closing them",
        );
        server.server.closeAllConnections();
        timers.push(setTimeout(() => resolve(settled), options.forceMs));
      }, options.graceMs),
    );
  });

  try {
    const result = await Promise.race([closing, gaveUp]);
    if (result === settled) {
      options.log.warn(
        { graceMs: options.graceMs, forceMs: options.forceMs },
        "Server close hooks were still running after open connections were cut; releasing integrations anyway",
      );
    }
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
  await options.afterClose();
}

/**
 * Cancels the database migrations start-up is running, the platform's and
 * the extensions', and settles once each has ended or failed to. A killed
 * process would leave their statements running in PostgreSQL.
 */
export async function cancelStartupMigrations(
  platform: { cancel(): Promise<void> } | undefined,
  cancelExtensionMigrations: () => Promise<void>,
  log: Pick<FastifyBaseLogger, "warn">,
): Promise<void> {
  await Promise.all(
    [() => platform?.cancel(), cancelExtensionMigrations].map((cancel) =>
      Promise.resolve()
        .then(cancel)
        .catch((err) => log.warn(err, "Could not stop the running database migration")),
    ),
  );
}

type AddressFamily = "ipv4" | "ipv6";

// The ranges proxy-addr, which Fastify uses for a list, gives these aliases.
const TRUST_PROXY_ALIASES: Readonly<
  Record<string, ReadonlyArray<[string, number, AddressFamily]>>
> = {
  loopback: [
    ["127.0.0.0", 8, "ipv4"],
    ["::1", 128, "ipv6"],
  ],
  linklocal: [
    ["169.254.0.0", 16, "ipv4"],
    ["fe80::", 10, "ipv6"],
  ],
  uniquelocal: [
    ["10.0.0.0", 8, "ipv4"],
    ["172.16.0.0", 12, "ipv4"],
    ["192.168.0.0", 16, "ipv4"],
    ["fc00::", 7, "ipv6"],
  ],
};

function validateProxyRange(value: string): void {
  if (Object.hasOwn(TRUST_PROXY_ALIASES, value)) return;
  const parts = value.split("/");
  const address = parts[0] ?? "";
  const family = isIP(address);
  if (family === 0 || parts.length > 2) {
    throw new Error(`TRUST_PROXY_RANGES contains an invalid IP or CIDR: "${value}"`);
  }
  if (parts.length === 1) return;
  const prefixText = parts[1] ?? "";
  const prefix = Number(prefixText);
  const maximum = family === 4 ? 32 : 128;
  if (!/^\d+$/.test(prefixText) || !Number.isInteger(prefix) || prefix > maximum) {
    throw new Error(`TRUST_PROXY_RANGES contains an invalid CIDR prefix: "${value}"`);
  }
  if (prefix === 0) {
    throw new Error(`TRUST_PROXY_RANGES must not trust every address: "${value}"`);
  }
}

/** The validated entries of `TRUST_PROXY_RANGES`, or false when it is unset. */
export function trustProxyRanges(env: NodeJS.ProcessEnv = process.env): false | string[] {
  const raw = env.TRUST_PROXY_RANGES?.trim();
  if (raw === undefined || raw === "") return false;
  const ranges = raw.split(",").map((value) => value.trim());
  if (ranges.some((value) => value.length === 0)) {
    throw new Error("TRUST_PROXY_RANGES must be a comma-separated list without empty entries");
  }
  for (const range of ranges) validateProxyRange(range);
  return ranges;
}

function addRange(list: BlockList, range: string): void {
  const alias = TRUST_PROXY_ALIASES[range];
  if (alias) {
    for (const [address, prefix, family] of alias) list.addSubnet(address, prefix, family);
    return;
  }
  const [address = "", prefixText] = range.split("/");
  const family: AddressFamily = isIP(address) === 6 ? "ipv6" : "ipv4";
  const prefix = prefixText === undefined ? (family === "ipv4" ? 32 : 128) : Number(prefixText);
  list.addSubnet(address, prefix, family);
}

// Forwarding headers are ignored unless the immediate socket peer belongs to
// an explicitly trusted IP/CIDR range. The default container deployment sets
// `uniquelocal`, which covers Docker's private IPv4 and ULA IPv6 networks; a
// directly run development server leaves the variable unset and trusts none.
// Address-based trust is essential: hop counts cannot distinguish the real
// reverse proxy from a client that reaches the origin directly.
//
// The extensions network is never trusted, whatever the ranges say: community
// containers reach the API there, and one that could set `X-Forwarded-For`
// would choose the address that rate limits and the audit log see. The render
// that gives the network its subnet writes the same value into this service's
// environment, over the operator's `.env`, so the two never differ.
export function trustProxyConfig(
  env: NodeJS.ProcessEnv = process.env,
): false | ((address: string, hop: number) => boolean) {
  const ranges = trustProxyRanges(env);
  if (ranges === false) return false;
  const subnetText = coreServices.readExtensionsSubnet(env);
  const subnet = coreServices.parseIpv4Cidr(subnetText) as coreServices.Ipv4Cidr;
  for (const range of ranges) {
    const entry = coreServices.parseIpv4Cidr(range);
    if (entry && coreServices.ipv4CidrWithin(entry, subnet)) {
      throw new Error(
        `TRUST_PROXY_RANGES entry "${range}" lies inside the extensions network ${subnetText} (${coreServices.EXTENSIONS_SUBNET_ENV}), whose forwarding headers are never trusted; move one of them`,
      );
    }
  }
  const trusted = new BlockList();
  for (const range of ranges) addRange(trusted, range);
  const fromExtensions = extensionsNetworkPeer(env);
  return (address: string) => {
    const family = isIP(address);
    if (family === 0) return false;
    const type: AddressFamily = family === 6 ? "ipv6" : "ipv4";
    return trusted.check(address, type) && !fromExtensions(address);
  };
}

// Uniform error body. Throwing handlers/guards (requireAuth/requireAdmin throw
// httpError, route validation throws with statusCode) would otherwise serialize
// via Fastify's default to `{ statusCode, error: "<HTTP phrase>", message }`,
// but every client reads `body.error` for the human-readable text, so a thrown
// 401 would show "Unauthorized" instead of "Authentication required". Restore
// the API's `{ error: <message> }` shape for 4xx (matching routes that send it
// directly), and never leak an internal 5xx message.
export function uniformErrorHandler(
  error: FastifyError,
  _request: FastifyRequest,
  reply: FastifyReply,
) {
  // An integration's route may throw any value; reading it must not throw.
  const declared = readField(error, "statusCode");
  const statusCode = typeof declared === "number" ? declared : 500;
  if (statusCode >= 500) {
    // A stream can fail after Fastify copied its success headers to the raw
    // response but before the first byte was committed. Clear those headers
    // so the fixed error body is valid JSON and cannot inherit public caching.
    reply.removeHeader("Content-Type");
    reply.removeHeader("Content-Length");
    reply.removeHeader("Cache-Control");
    return reply
      .header("Cache-Control", "no-store")
      .type("application/json")
      .status(statusCode)
      .send({ error: "Internal Server Error" });
  }
  const message = readField(error, "message");
  const code = readField(error, "code");
  return reply.status(statusCode).send({
    error: typeof message === "string" ? message : "Request failed",
    // The web app acts on this code. Others, such as Fastify's own, are not part of the API.
    ...(code === TWO_FACTOR_REQUIRED ? { code } : {}),
  });
}

/** `error[key]`, or undefined when reading it throws. */
function readField(error: unknown, key: "statusCode" | "message" | "code"): unknown {
  try {
    return (error as Record<string, unknown> | null)?.[key];
  } catch {
    return undefined;
  }
}

export function corsOptions(trustedWebOrigins: readonly string[] = configuredTrustedWebOrigins()) {
  return {
    origin: [...trustedWebOrigins],
    credentials: true,
    // Explicitly cover the API mutation verbs; the CORS plugin defaults to
    // GET/HEAD/POST, which blocks credential saves and other cross-origin edits.
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    // Browser clients need these response headers when the web app and API are
    // on different origins (the default local-development topology).
    exposedHeaders: [
      "X-OpenMapX-Current-Configuration",
      "Content-Length",
      "Content-Disposition",
      "X-Artifact-Sha256",
      "Vary",
      "X-Tile-Source",
      "Accept-Ranges",
      "Content-Range",
      "ETag",
      "Retry-After",
      // The contracts of the administration's downloads check these two.
      "X-Content-Type-Options",
      "Referrer-Policy",
      "X-OpenMapX-Fetched-At",
      "X-OpenMapX-Stale",
      "X-OpenMapX-Truncated",
      "X-OpenMapX-Sources",
      // Not CORS-safelisted. The client measures the server clock from it, so
      // server-clock deadlines (opening-hours verdicts) are judged correctly.
      "Date",
    ],
  };
}

/**
 * True when a matched route template is the prefix itself or sits below it.
 * Classifiers read the template Fastify matched, never the raw URL: the router
 * decodes escapes such as `/%61pi/...` before matching, so a raw-URL check can
 * be steered around by spelling the same path differently.
 */
function routeUnder(route: string, prefix: string): boolean {
  return route === prefix || route.startsWith(`${prefix}/`);
}

function matchedRoute(request: FastifyRequest): string | undefined {
  const route = request.routeOptions?.url;
  return typeof route === "string" ? route : undefined;
}

// Tile-ish routes get their own tier because a single viewport change can
// fan out 30-60 requests; sharing a bucket with the rest of the API would
// let map panning starve unrelated traffic (autocomplete, place lookups).
export const TILE_ROUTE_PREFIXES = [
  "/api/maptiler",
  "/api/tiles",
  "/api/traffic",
  "/api/offline/packages/glyphs",
  "/api/integration-files",
] as const;

export const EXPENSIVE_ROUTE_PREFIXES = [
  "/api/isochrone",
  "/api/elevation",
  "/api/neighborhoods",
  "/api/places",
  "/api/image-proxy",
  "/api/winter-sports",
  "/api/tides",
  "/api/offline/packages/prepare",
  "/api/privacy/export",
] as const;

export function isTimelineApiRequest(request: FastifyRequest): boolean {
  const route = matchedRoute(request);
  return route !== undefined && routeUnder(route, "/api/timeline");
}

function isExpensiveTimelineRequest(request: FastifyRequest, route: string): boolean {
  return (
    (request.method === "PUT" && route === "/api/timeline/connection") ||
    (request.method === "POST" && route === "/api/timeline/connection/test") ||
    (request.method === "DELETE" && route === "/api/timeline/connection")
  );
}

function addVaryHeader(reply: FastifyReply, value: string): void {
  const existing = reply.getHeader("Vary");
  const values = (Array.isArray(existing) ? existing : [existing])
    .flatMap((entry) => String(entry ?? "").split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!values.some((entry) => entry.toLowerCase() === value.toLowerCase())) values.push(value);
  reply.header("Vary", values.join(", "));
}

export function applyMobileTokenPrivacyHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
  reply.header("Pragma", "no-cache");
  reply.header("Referrer-Policy", "no-referrer");
}

export function applyPublicStatusCacheHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "public, max-age=15, stale-while-revalidate=45");
}

export function applyAdminStatusPrivacyHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "private, no-store");
  reply.header("Pragma", "no-cache");
  addVaryHeader(reply, "Cookie");
}

/**
 * Refuses a native request whose mobile protocol this release no longer
 * serves, before any route runs. Installed apps name their protocol in every
 * request; the web app sends no header and is never affected.
 */
export function makeMobileProtocolHook() {
  const header = MOBILE_PROTOCOL_HEADER.toLowerCase();
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const value = request.headers[header];
    if (value === undefined) return;
    if (typeof value === "string" && isSupportedMobileProtocol(value)) return;
    const version =
      typeof value === "string" && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : null;
    const advice =
      version === null
        ? "Update the app or server before connecting."
        : version < MOBILE_PROTOCOL_MIN
          ? "Update the OpenMapX app."
          : "This server needs an update. Contact its operator.";
    await reply.code(426).send({
      error: `This server supports mobile protocol ${MOBILE_PROTOCOL_MAX}. ${advice}`,
      code: MOBILE_PROTOCOL_UNSUPPORTED,
    });
  };
}

/**
 * Installs endpoint-specific response policy before the global rate limiter.
 * Exact matching prevents privacy headers from becoming an accidental route
 * classifier for status-like or mobile-auth-like paths.
 */
export function makeSecurityResponseHeaderHook() {
  return (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const path = matchedRoute(request);
    if (
      request.method === "POST" &&
      (path === "/api/mobile-auth/issue" || path === "/api/mobile-auth/exchange")
    ) {
      applyMobileTokenPrivacyHeaders(reply);
    } else if (request.method === "GET" && path === "/api/status") {
      applyPublicStatusCacheHeaders(reply);
    } else if (request.method === "GET" && path === "/api/admin/status") {
      applyAdminStatusPrivacyHeaders(reply);
    }
    return Promise.resolve();
  };
}

export function applyTimelinePrivacyHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "private, no-store");
  reply.header("Pragma", "no-cache");
  addVaryHeader(reply, "Cookie");
}

export function sendTimelineRateLimitResponse(reply: FastifyReply, retryAfterSeconds: number) {
  const boundedRetryAfter = Math.min(
    86_400,
    Math.max(0, Number.isFinite(retryAfterSeconds) ? Math.ceil(retryAfterSeconds) : 86_400),
  );
  applyTimelinePrivacyHeaders(reply);
  return reply.header("Retry-After", String(boundedRetryAfter)).status(429).send({
    error: "Timeline source is rate limited",
    code: "TIMELINE_RATE_LIMITED",
    retryAfterSeconds: boundedRetryAfter,
  });
}

export const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

type Limit = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export function makeTimelineAwareRateLimit(limiter: Pick<RateLimiter, "preHandler">): Limit {
  const defaultLimit = limiter.preHandler();
  const timelineLimit = limiter.preHandler({
    onLimit: (_request, reply, retryAfterSeconds) =>
      sendTimelineRateLimitResponse(reply, retryAfterSeconds),
  });
  return async (request, reply) =>
    isTimelineApiRequest(request) ? timelineLimit(request, reply) : defaultLimit(request, reply);
}

export function makeStatusAwareRateLimit(limiter: Pick<RateLimiter, "preHandler">): Limit {
  return limiter.preHandler({
    onLimit: (_request, reply, retryAfterSeconds) => {
      reply.header("Cache-Control", "private, no-store");
      reply.header("Pragma", "no-cache");
      return reply
        .header("Retry-After", String(retryAfterSeconds))
        .status(429)
        .send({ error: "Too many requests", retryAfter: retryAfterSeconds });
    },
  });
}

export interface RateLimitTiers {
  auth: Limit;
  tile: Limit;
  expensive: Limit;
  routing: Limit;
  typeahead: Limit;
  contribution: Limit;
  enrollment: Limit;
  integrationIngress: Limit;
  status: Limit;
  public: Limit;
  unmatched: Limit;
}

const INTEGRATION_DISPATCHER_ROUTES = new Set(["/api/integrations/:id", "/api/integrations/:id/*"]);
const BODY_CAPABLE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Global rate limiting for the public surface. Every request is classified by
// the route template Fastify matched, so an encoded spelling of a path lands
// in the same tier as the plain one.
//
// Skips:
//   - `/health`: used by Docker/Traefik healthchecks at high frequency.
//   - Loopback socket peers: processes inside the API's own container; admin
//     endpoints layer their own per-action limiters on top (see `admin.ts`,
//     `admin-store.ts`, `admin-services.ts`, `admin-settings.ts`). We read
//     `socket.remoteAddress` here, not `request.ip`, so a public client
//     cannot forge XFF to bypass the limit.
//
// Tiers, applied in order:
//   - no matched route           → small dedicated bucket (scanners, typos)
//   - integration dispatcher     → body admission only; the dispatcher charges
//                                  the matched integration route's own tier
//   - `/api/auth/*`              → strict except GET session and OIDC metadata reads
//   - exactly `GET /api/status`  → 60/minute (dependency snapshot refresh)
//   - tile / map asset routes    → generous (bursty, cacheable, CDN-friendly)
//   - expensive public routes    → tight (Valhalla, Overpass, place and image fan-out,
//                                  offline package preparation, the personal data export)
//   - every other matched route  → broad floor, including timeline day reads,
//                                  which add a per-user bucket after sign-in
export function makeRateLimitTierHook(limits: RateLimitTiers) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const route = matchedRoute(request);
    if (isTimelineApiRequest(request)) applyTimelinePrivacyHeaders(reply);
    if (route === "/health") return;

    // Trust only the actual TCP peer here, never XFF.
    const peer = request.socket?.remoteAddress;
    if (peer && LOOPBACK.has(peer)) return;

    if (route === undefined) {
      await limits.unmatched(request, reply);
      return;
    }

    // Fastify parses these methods' bodies before the dispatcher can select
    // the matched route's declared tier. Charge a separate admission bucket
    // first; GET/HEAD keep their deliberate late tier.
    if (INTEGRATION_DISPATCHER_ROUTES.has(route)) {
      if (BODY_CAPABLE_METHODS.has(request.method)) {
        await limits.integrationIngress(request, reply);
      }
      return;
    }

    if (routeUnder(route, "/api/auth")) {
      // Better Auth shares one wildcard route, so distinguish its reads by the actual path.
      const path = request.url.replace(/\?.*$/s, "");
      if (
        request.method === "GET" &&
        (path === "/api/auth/get-session" ||
          path.startsWith("/api/auth/.well-known/") ||
          path === "/api/auth/jwks" ||
          path === "/api/auth/oauth2/userinfo")
      )
        await limits.public(request, reply);
      else await limits.auth(request, reply);
      return;
    }
    if (request.method === "GET" && route === "/api/status") {
      await limits.status(request, reply);
      return;
    }
    if (TILE_ROUTE_PREFIXES.some((prefix) => routeUnder(route, prefix))) {
      await limits.tile(request, reply);
      return;
    }
    if (
      isExpensiveTimelineRequest(request, route) ||
      EXPENSIVE_ROUTE_PREFIXES.some((prefix) => routeUnder(route, prefix))
    ) {
      await limits.expensive(request, reply);
      return;
    }
    await limits.public(request, reply);
  };
}
