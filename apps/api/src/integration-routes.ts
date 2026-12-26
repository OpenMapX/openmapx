import { createHmac, randomBytes } from "node:crypto";
import { Readable, Transform } from "node:stream";
import {
  httpError,
  type LoadedIntegration,
  type RouteHandler,
  type RouteOptions,
  type RouteParams,
  storedRouteHandler,
} from "@openmapx/integration-framework";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RateLimitTiers } from "./server-wiring";
import { policyChanged, providerPolicyInstalled } from "./services/provider-access";
import { browserMayCache } from "./services/provider-policy";
import { requestNetworkKey } from "./utils/rate-limit";
import { requireAuth } from "./utils/require-auth";

// Keyed with the server secret so the key is the same on every replica and
// across restarts, yet cannot be reversed to the address by enumerating the
// IPv4 space. A server without the secret (tests, scripts) uses a key that
// lives as long as the process.
let processClientKeySecret: string | undefined;

function clientKeySecret(): string {
  const configured = process.env.BETTER_AUTH_SECRET;
  if (configured) return configured;
  processClientKeySecret ??= randomBytes(32).toString("hex");
  return processClientKeySecret;
}

/** The opaque per-network key integration routes see as `req.clientKey`. */
export function integrationClientKey(request: FastifyRequest): string {
  return createHmac("sha256", clientKeySecret())
    .update(`integration-client-key:${requestNetworkKey(request)}`)
    .digest("hex")
    .slice(0, 32);
}

/** The session's user, or undefined for a caller without a valid one. */
async function optionalUserId(request: FastifyRequest): Promise<string | undefined> {
  // Only a request carrying credentials can have a session, so an anonymous
  // caller never costs a session lookup.
  if (!request.headers.cookie && !request.headers.authorization) return undefined;
  try {
    return await requireAuth(request);
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 401) return undefined;
    throw error;
  }
}

/** The request body an integration route accepts unless it declares a larger limit. */
const INTEGRATION_ROUTE_BODY_LIMIT = 1024 * 1024;
/** No integration route may accept a larger body, whatever it declares. */
const INTEGRATION_ROUTE_BODY_CEILING = 8 * 1024 * 1024;

function bodyLimitOf(route: RegisteredIntegrationRoute | undefined): number {
  const declared = route?.options?.bodyLimit;
  return typeof declared === "number" && Number.isFinite(declared) && declared > 0
    ? Math.min(declared, INTEGRATION_ROUTE_BODY_CEILING)
    : INTEGRATION_ROUTE_BODY_LIMIT;
}

/**
 * Fails a body stream with 413 once more than `limit` bytes have passed through
 * it. The request is drained, not destroyed, as Fastify's own limit does:
 * dropping the connection would lose the 413 on its way to the client.
 */
function limitedBody(payload: NodeJS.ReadableStream, limit: number): NodeJS.ReadableStream {
  let received = 0;
  const limited = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      done(received > limit ? httpError(413, "Request body too large") : null, chunk);
    },
  });
  payload.once("error", (error) => limited.destroy(error));
  limited.once("error", () => {
    payload.unpipe(limited);
    payload.resume();
  });
  payload.pipe(limited);
  return limited;
}

export type RegisteredIntegrationRoute = {
  integrationId: string;
  method: string;
  path: string;
  handler: RouteHandler;
  options?: RouteOptions;
  score: number;
};

type CompiledSegment =
  | { kind: "wildcard" }
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  | { kind: "regex"; re: RegExp; names: string[] };

interface CompiledRoute {
  route: RegisteredIntegrationRoute;
  order: number;
  isStatic: boolean;
  /** Index of the first `*` segment, or -1 if the route has no wildcard. */
  wildcardIndex: number;
  segments: CompiledSegment[];
}

interface RouteBucket {
  /** Highest-priority static route per normalized path. */
  exact: Map<string, CompiledRoute>;
  /** Parameterized and wildcard routes sorted by score desc, then registration order asc. */
  dynamic: CompiledRoute[];
  /** Highest score among `dynamic` routes, or -Infinity when empty. */
  maxDynamicScore: number;
}

interface RouteTable {
  byIntegration: Map<string, Map<string, RouteBucket>>;
  nextOrder: number;
}

function createRouteTable(): RouteTable {
  return { byIntegration: new Map(), nextOrder: 0 };
}

let liveRouteTable: RouteTable = createRouteTable();
let stagedRouteTable: RouteTable | null = null;
export const ROUTE_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"] as const;
// biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
let _routeDispatcherFastify: FastifyInstance<any, any, any, any> | null = null;
type IntegrationRouteTiers = Pick<
  RateLimitTiers,
  | "public"
  | "expensive"
  | "routing"
  | "typeahead"
  | "tile"
  | "contribution"
  | "enrollment"
  | "unmatched"
>;

let routeRateLimits: IntegrationRouteTiers | null = null;

export function setIntegrationRouteRateLimits(limits: IntegrationRouteTiers | null): void {
  routeRateLimits = limits;
}

function normalizeRoutePath(path: string): string {
  const withSlash = path.startsWith("/") ? path : `/${path}`;
  return withSlash.length > 1 && withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

function routeScore(path: string): number {
  if (path === "/") return 0;
  return path
    .slice(1)
    .split("/")
    .reduce((score, segment) => {
      if (segment === "*") return score;
      if (!segment.includes(":")) return score + 10;
      return score + (segment.replace(/:[A-Za-z_$][\w$]*/g, "").length > 0 ? 6 : 4);
    }, path.length);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileRoute(route: RegisteredIntegrationRoute, order: number): CompiledRoute {
  const rawSegments = route.path === "/" ? [] : route.path.slice(1).split("/");
  const segments: CompiledSegment[] = [];
  let isStatic = true;
  let wildcardIndex = -1;

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i] ?? "";
    if (seg === "*") {
      isStatic = false;
      wildcardIndex = i;
      segments.push({ kind: "wildcard" });
      break;
    }

    const singleParam = /^:([A-Za-z_$][\w$]*)$/.exec(seg);
    if (singleParam?.[1]) {
      isStatic = false;
      segments.push({ kind: "param", name: singleParam[1] });
      continue;
    }

    if (seg.includes(":")) {
      const names: string[] = [];
      const regexSource = escapeRegex(seg).replace(
        /:([A-Za-z_$][\w$]*)/g,
        (_full, name: string) => {
          names.push(name);
          return "([^/]+)";
        },
      );
      if (names.length > 0) {
        isStatic = false;
        segments.push({ kind: "regex", re: new RegExp(`^${regexSource}$`), names });
        continue;
      }
    }

    segments.push({ kind: "static", value: seg });
  }

  return { route, order, isStatic, wildcardIndex, segments };
}

export function registerIntegrationRoute<Path extends string>(
  integrationId: string,
  method: string,
  path: Path,
  handler: RouteHandler<RouteParams<Path>>,
  options?: RouteOptions,
): void {
  const table = stagedRouteTable ?? liveRouteTable;
  const normalizedMethod = method.toUpperCase();
  const normalizedPath = normalizeRoutePath(path);
  const route: RegisteredIntegrationRoute = {
    integrationId,
    method: normalizedMethod,
    path: normalizedPath,
    handler: storedRouteHandler(handler),
    options,
    score: routeScore(path),
  };
  const compiled = compileRoute(route, table.nextOrder++);

  let byMethod = table.byIntegration.get(integrationId);
  if (!byMethod) {
    byMethod = new Map();
    table.byIntegration.set(integrationId, byMethod);
  }
  let bucket = byMethod.get(normalizedMethod);
  if (!bucket) {
    bucket = { exact: new Map(), dynamic: [], maxDynamicScore: Number.NEGATIVE_INFINITY };
    byMethod.set(normalizedMethod, bucket);
  }

  if (compiled.isStatic) {
    const existing = bucket.exact.get(normalizedPath);
    if (!existing || route.score > existing.route.score) {
      bucket.exact.set(normalizedPath, compiled);
    }
    return;
  }

  // Keep dynamic routes sorted by score desc, registration order asc (stable).
  let insertAt = bucket.dynamic.length;
  while (insertAt > 0 && (bucket.dynamic[insertAt - 1]?.route.score ?? 0) < route.score) {
    insertAt--;
  }
  bucket.dynamic.splice(insertAt, 0, compiled);
  bucket.maxDynamicScore = bucket.dynamic[0]?.route.score ?? Number.NEGATIVE_INFINITY;
}

/**
 * Removes every route one integration registered from the table registrations
 * currently go to: the staged one while staging is active, the live one otherwise.
 */
export function dropIntegrationRoutes(integrationId: string): void {
  (stagedRouteTable ?? liveRouteTable).byIntegration.delete(integrationId);
}

export function resetIntegrationRoutes(): void {
  liveRouteTable = createRouteTable();
  stagedRouteTable = null;
}

/** Begin collecting a detached route table for an integration reload. */
export function beginIntegrationRouteStaging(): void {
  if (stagedRouteTable) throw new Error("integration route staging is already active");
  stagedRouteTable = createRouteTable();
}

/** Atomically make the fully built staged route table visible to dispatchers. */
export function commitIntegrationRouteStaging(): void {
  if (!stagedRouteTable) throw new Error("integration route staging is not active");
  liveRouteTable = stagedRouteTable;
  stagedRouteTable = null;
}

/** Discard a failed staged route table, leaving active dispatch unchanged. */
export function rollbackIntegrationRouteStaging(): void {
  stagedRouteTable = null;
}

/**
 * Matches a pre-compiled dynamic route against the raw, still percent-encoded
 * path segments, so an encoded `/` inside a param stays inside its segment.
 * Captures come back encoded; the dispatcher decodes each exactly once.
 */
function matchCompiledDynamic(
  candidate: CompiledRoute,
  pathSegments: string[],
): Record<string, string> | null {
  const { segments, wildcardIndex } = candidate;
  if (wildcardIndex === -1) {
    if (pathSegments.length !== segments.length) return null;
  } else if (pathSegments.length < wildcardIndex) {
    return null;
  }

  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) return null;
    if (seg.kind === "wildcard") {
      params["*"] = pathSegments.slice(i).join("/");
      return params;
    }

    const pathSegment = pathSegments[i];
    if (pathSegment === undefined) return null;

    if (seg.kind === "static") {
      if (pathSegment !== seg.value) return null;
    } else if (seg.kind === "param") {
      if (pathSegment.length === 0) return null;
      params[seg.name] = pathSegment;
    } else {
      const match = seg.re.exec(pathSegment);
      if (!match) return null;
      for (let j = 0; j < seg.names.length; j++) {
        const name = seg.names[j];
        const captured = match[j + 1];
        if (name !== undefined && captured !== undefined) params[name] = captured;
      }
    }
  }

  return params;
}

export function findIntegrationRoute(
  integrationId: string,
  method: string,
  path: string,
): { route: RegisteredIntegrationRoute; params: Record<string, string> } | null {
  const upperMethod = method.toUpperCase();
  const normalizedMethod = upperMethod === "HEAD" ? "GET" : upperMethod;
  const bucket = liveRouteTable.byIntegration.get(integrationId)?.get(normalizedMethod);
  if (!bucket) return null;

  const normalizedPath = normalizeRoutePath(path);
  const exact = bucket.exact.get(normalizedPath);
  const firstDynamic = bucket.dynamic[0];

  if (
    exact &&
    (!firstDynamic ||
      exact.route.score > bucket.maxDynamicScore ||
      (exact.route.score === bucket.maxDynamicScore && exact.order < firstDynamic.order))
  ) {
    return { route: exact.route, params: {} };
  }

  if (bucket.dynamic.length > 0) {
    const pathSegments = normalizedPath === "/" ? [] : normalizedPath.slice(1).split("/");
    for (const candidate of bucket.dynamic) {
      if (
        exact &&
        (candidate.route.score < exact.route.score ||
          (candidate.route.score === exact.route.score && candidate.order > exact.order))
      ) {
        return { route: exact.route, params: {} };
      }
      const params = matchCompiledDynamic(candidate, pathSegments);
      if (params !== null) return { route: candidate.route, params };
    }
  }

  return exact ? { route: exact.route, params: {} } : null;
}

/**
 * The part of the request path the integration's own routes match, taken from
 * the raw request URL rather than Fastify's `*` param. Fastify has already
 * decoded that param, which turns an encoded `%2F` inside an id into a real `/`
 * and splits it across segments. Everything up to the dispatcher's `*` is one
 * raw segment per route segment (`:id` never spans a `/`), so dropping that many
 * raw segments leaves the integration path exactly as the client encoded it.
 */
function rawIntegrationPath(request: FastifyRequest): string {
  const wildcardAt = (request.routeOptions.url ?? "").split("/").indexOf("*");
  if (wildcardAt === -1) return "/";
  const rawUrl = request.raw.url ?? request.url;
  const pathEnd = rawUrl.search(/[?#]/);
  const rawPath = pathEnd === -1 ? rawUrl : rawUrl.slice(0, pathEnd);
  return `/${rawPath.split("/").slice(wildcardAt).join("/")}`;
}

/**
 * Decodes every captured param once. This cannot throw: the router rejects a
 * path holding a malformed escape with its own 400 before any handler runs,
 * and a capture is a `/`-bounded slice of that same path, so it never splits an
 * escape or a multi-byte sequence.
 */
function decodeParams(params: Record<string, string>): Record<string, string> {
  const decoded: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) decoded[name] = decodeURIComponent(value);
  return decoded;
}

/**
 * Router options that make the path the router matched differ from the raw
 * request path. `rawIntegrationPath` relies on the two agreeing segment for
 * segment, and no lossless way exists to rebuild one from the other: the
 * router's only output for the remainder is the fully decoded `*` param, which
 * has already lost the difference between `/` and `%2F`. Duplicate slashes
 * collapsed in the prefix shift every segment, a `;` delimiter moves part of
 * the path into the query string, and a trimmed trailing slash changes the
 * remainder. So the dispatcher refuses to run under any of them rather than
 * hand integrations a silently wrong path. `rewriteUrl` needs no guard: Fastify
 * writes the rewritten URL back to the raw request before routing, so the
 * router and `request.raw.url` see the same string. `caseSensitive: false` is
 * not guarded: the raw path is split by segment count, so a differently cased
 * prefix and the id's own case both pass through untouched (see the route
 * params test).
 */
const PATH_NORMALISING_ROUTER_OPTIONS = [
  "ignoreDuplicateSlashes",
  "useSemicolonDelimiter",
  "ignoreTrailingSlash",
] as const;

// biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
function assertRawPathMatchesRouter(fastify: FastifyInstance<any, any, any, any>): void {
  const config = fastify.initialConfig as Record<string, unknown> & {
    routerOptions?: Record<string, unknown>;
  };
  for (const option of PATH_NORMALISING_ROUTER_OPTIONS) {
    if (config[option] === true || config.routerOptions?.[option] === true) {
      throw new Error(
        `The integration route dispatcher matches the raw request path, so it cannot run with the router option "${option}" enabled: the router would match a normalised path that the raw path no longer lines up with. Turn "${option}" off.`,
      );
    }
  }
}

export function registerIntegrationRouteDispatcher(
  // biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
  fastify: FastifyInstance<any, any, any, any>,
  integrations: ReadonlyMap<string, LoadedIntegration>,
): void {
  if (_routeDispatcherFastify === fastify) return;
  assertRawPathMatchesRouter(fastify);
  _routeDispatcherFastify = fastify;

  // What the request was admitted as, before its body is read. A request that
  // matched no enabled integration route has no entry and is answered 404.
  const admissions = new WeakMap<
    FastifyRequest,
    {
      integrationId: string;
      route: RegisteredIntegrationRoute;
      params: Record<string, string>;
      routePath: string;
      userId: string | undefined;
    }
  >();

  // Admission runs ahead of body parsing: the route's rate-limit tier, then
  // authentication, so an anonymous caller never has a body read for them.
  const admit = async (request: FastifyRequest, reply: FastifyReply) => {
    const id = (request.params as { id?: string }).id;
    const routePath = rawIntegrationPath(request);
    const matched =
      id && integrations.get(id)?.enabled
        ? findIntegrationRoute(id, request.method, routePath)
        : undefined;
    // The global hook leaves dispatcher requests to the matched route's tier.
    // A request that matches no enabled integration route has no tier of its
    // own, so it is charged to the unmatched-route bucket before its 404.
    if (!id || !matched) {
      await routeRateLimits?.unmatched(request, reply);
      return reply.sent ? reply : undefined;
    }

    const rateLimitTier = matched.route.options?.rateLimitTier ?? "public";
    const limiter = routeRateLimits?.[rateLimitTier];
    if (limiter) {
      await limiter(request, reply);
      if (reply.sent) return reply;
    }

    let userId: string | undefined;
    if (matched.route.options?.requireAuth === true) {
      userId = await requireAuth(request);
    } else if (matched.route.options?.optionalAuth === true) {
      userId = await optionalUserId(request);
    }
    admissions.set(request, {
      integrationId: id,
      route: matched.route,
      params: matched.params,
      routePath,
      userId,
    });
  };

  // The Fastify routes below accept the largest body any integration route may
  // declare; each route is held to its own limit here, as the body streams in.
  const limitBody = async (
    request: FastifyRequest,
    _reply: FastifyReply,
    payload: NodeJS.ReadableStream,
  ) => {
    const limit = bodyLimitOf(admissions.get(request)?.route);
    if (Number(request.headers["content-length"]) > limit) {
      throw httpError(413, "Request body too large");
    }
    return limitedBody(payload, limit);
  };

  const dispatch = async (request: FastifyRequest, reply: FastifyReply) => {
    const admission = admissions.get(request);
    if (!admission) return reply.status(404).send({ error: "Not found" });
    const { integrationId: id, route, routePath, userId } = admission;
    const routeParams = decodeParams(admission.params);
    const owner = integrations.get(id);
    const cacheable = owner !== undefined && browserMayCache(owner, route.path);

    let didSend = false;
    function send(data: unknown, code?: number) {
      didSend = true;
      // Buffers and streams skip Fastify preSerialization.
      const stale = policyChanged();
      if (providerPolicyInstalled() && (stale || !cacheable || !reply.hasHeader("Cache-Control")))
        reply.header("Cache-Control", "private, no-store");
      if (stale) {
        if (data instanceof Readable) data.destroy();
        for (const header of [
          "content-length",
          "content-encoding",
          "content-range",
          "etag",
          "last-modified",
        ])
          reply.removeHeader(header);
        reply
          .status(503)
          .type("application/json")
          .send({ error: "Provider settings changed. Retry the request." });
        return;
      }
      if (code !== undefined) reply.status(code);
      reply.send(data);
    }
    const requestController = new AbortController();
    const abortRequest = () => requestController.abort();
    const abortDisconnectedReply = () => {
      if (!reply.raw.writableEnded) abortRequest();
    };
    request.raw.once("aborted", abortRequest);
    reply.raw.once("close", abortDisconnectedReply);
    try {
      await route.handler(
        {
          query: request.query as Record<string, string | string[] | undefined>,
          params: routeParams,
          body: request.body,
          userId,
          clientKey: integrationClientKey(request),
          headers: request.headers,
          signal: requestController.signal,
        },
        {
          send,
          status: (code) => ({ send: (data) => send(data, code) }),
          header: (name, value) => {
            reply.header(name, value);
          },
          type: (contentType) => {
            reply.type(contentType);
          },
        },
      );
    } finally {
      request.raw.off("aborted", abortRequest);
      reply.raw.off("close", abortDisconnectedReply);
    }

    // A handler that returns without sending would leave the reply unsent;
    // `return reply` then hands Fastify an unfulfilled reply and the request
    // hangs until the socket times out. Fail it loudly instead so a broken
    // handler surfaces as a 500, not a stuck connection.
    if (!didSend) {
      request.log.error(
        { integrationId: id, path: routePath },
        "integration handler returned without sending a response",
      );
      return reply.status(500).send({ error: "Integration handler produced no response" });
    }

    // The integration handler sent its response through the shim above and
    // resolves to undefined; returning the reply hands control back to Fastify
    // as "already handled". Without it, the resolved-undefined handler races a
    // second send against the async preSerialization hook → ERR_HTTP_HEADERS_SENT
    // (see [[project-fastify-return-reply-contract]]).
    return reply;
  };

  const routeOptions = {
    method: [...ROUTE_METHODS],
    bodyLimit: INTEGRATION_ROUTE_BODY_CEILING,
    onRequest: admit,
    preParsing: limitBody,
    handler: dispatch,
  };
  fastify.route({ ...routeOptions, url: "/api/integrations/:id" });
  fastify.route({ ...routeOptions, url: "/api/integrations/:id/*" });
}
