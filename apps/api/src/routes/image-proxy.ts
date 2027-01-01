import { fetchWithRedirects, USER_AGENT } from "@openmapx/core";
import {
  createPinnedFetchTransport,
  resolvePublicConnectionAddresses,
} from "@openmapx/core/http/safe-download";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import {
  policyChanged,
  providerPolicyInstalled,
  revalidateProviderAccess,
} from "../services/provider-access";
import { configuredTrustedWebOrigins } from "../utils/csrf.js";
import { requestNetworkKey } from "../utils/rate-limit.js";
import { declareRouteAuth } from "../utils/route-auth.js";
import { safeErrorClass, summarizeExternalUrl } from "../utils/safe-log-fields.js";
import {
  cameraRedirectAllowed,
  currentCameraStill,
  isAllowedHost,
  isCameraHost,
  panoramaxRedirectPolicy,
} from "./image-hosts.js";
import { createImageProxyBudgetFromEnv } from "./image-proxy-budget.js";

/**
 * Digitraffic asks clients to name their application in `Digitraffic-User`
 * and raises its per-address image limit for those that do; every proxied
 * still shares the server's one address. No other host receives the header.
 */
function publisherHeaders(url: URL): Record<string, string> {
  const host = url.hostname.toLowerCase();
  return host === "digitraffic.fi" || host.endsWith(".digitraffic.fi")
    ? { "Digitraffic-User": USER_AGENT }
    : {};
}

/**
 * Wraps the per-hop fetch so each hop carries only the headers its own host
 * asks for; a redirect to another host never inherits them.
 */
export function withPublisherHeaders<A>(
  fetchImpl: (input: string | URL, addresses: A, init: RequestInit) => Promise<Response>,
): (input: string | URL, addresses: A, init: RequestInit) => Promise<Response> {
  return (input, addresses, init) => {
    const extra = publisherHeaders(new URL(input));
    if (Object.keys(extra).length === 0) return fetchImpl(input, addresses, init);
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    return fetchImpl(input, addresses, { ...init, headers });
  };
}

/** A day for photos; camera stills change every few minutes and are never cached. */
const PHOTO_CACHE_CONTROL = "public, max-age=86400, s-maxage=86400";
const CAMERA_CACHE_CONTROL = "no-store";

function isCameraStill(requested: string, final: string): boolean {
  if (isCameraHost(new URL(requested))) return true;
  return URL.canParse(final) && isCameraHost(new URL(final));
}

class MediaPolicyChanged extends Error {}

const MAX_SIZE = 15 * 1024 * 1024; // 15 MB

/** A registered `image/*` media type: one `type/subtype` pair of RFC 9110 token characters. */
const IMAGE_MEDIA_TYPE = /^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * The media type a response may be served as, from its Content-Type header: the
 * lowercase `image/*` essence without parameters. Anything else is refused: a
 * list of types, a type that is not an image, and SVG, which can carry script.
 */
function servableImageType(header: string | null): string | null {
  const essence = (header ?? "").replace(/;.*/s, "").trim().toLowerCase();
  if (!IMAGE_MEDIA_TYPE.test(essence) || essence === "image/svg+xml") return null;
  return essence;
}

function parseContentLength(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

function waitForDrain(reply: FastifyReply, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      reply.raw.removeListener("drain", onDrain);
      signal.removeEventListener("abort", onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason instanceof Error ? signal.reason : new Error("Client disconnected"));
    };
    reply.raw.once("drain", onDrain);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function sendBudgetExceeded(reply: FastifyReply, retryAfterSeconds = 1): FastifyReply {
  reply.header("Cache-Control", "private, no-store");
  reply.header("Pragma", "no-cache");
  reply.header("Retry-After", String(retryAfterSeconds));
  return reply.status(429).send({ error: "Image proxy capacity exceeded" });
}

export const imageProxyRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");
  const budget = createImageProxyBudgetFromEnv();
  // Every socket opens on addresses that were checked to be public, so neither an
  // allowlisted host nor a declared camera host can point the proxy at a private,
  // loopback or link-local address. The images of a page mostly come from one
  // host, so they share its connections instead of each opening its own.
  const transport = createPinnedFetchTransport({
    resolveConnectionAddresses: resolvePublicConnectionAddresses,
  });
  fastify.addHook("onClose", () => transport.dispose({ force: true }));

  fastify.get<{ Querystring: { url: string } }>("/image-proxy", {
    schema: {
      querystring: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", minLength: 10 },
        },
      },
    },
    handler: async (req, reply) => {
      // Referrer guard: require a Referer or Origin whose *origin* matches one
      // of our frontend origins exactly. Browsers send Referer on <img>
      // loads; third-party sites are rejected. A missing Referer/Origin
      // (non-browser clients, stripped-referrer policies) is also rejected:
      // the proxy exists for the web UI, not as a generic open relay.
      //
      // SECURITY: must compare parsed URL origins. A naive
      // `referer.startsWith("https://openmapx.example")` accepts
      // `https://openmapx.example.attacker.com/...` because string prefixes
      // ignore the origin boundary, letting anyone controlling a subdomain
      // turn the proxy into an unmetered image-fetch relay for allowlisted
      // upstreams.
      const refererHeader = req.headers.referer ?? req.headers.origin;
      const origins = configuredTrustedWebOrigins();
      let refererOrigin: string | null = null;
      if (refererHeader) {
        try {
          refererOrigin = new URL(refererHeader).origin;
        } catch {
          // malformed Referer/Origin → treat as missing
        }
      }
      if (!refererOrigin || !origins.includes(refererOrigin)) {
        return reply.status(403).send({ error: "Forbidden" });
      }

      const { url } = req.query;

      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return reply.status(400).send({ error: "Invalid URL" });
      }

      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return reply.status(400).send({ error: "Only HTTP(S) URLs allowed" });
      }

      if (parsed.hash.startsWith("#camera=")) reply.header("Cache-Control", "private, no-store");
      if (!isAllowedHost(parsed)) {
        return reply.status(403).send({ error: "Domain not allowed" });
      }

      const lease = budget.tryAcquire(requestNetworkKey(req));
      if (!lease) return sendBudgetExceeded(reply);
      const clientAbort = new AbortController();
      const abortClientRequest = () => {
        if (!clientAbort.signal.aborted) {
          clientAbort.abort(new Error("Image proxy client disconnected"));
        }
      };
      const abortClosedResponse = () => {
        if (!reply.raw.writableEnded) abortClientRequest();
      };
      req.raw.once("aborted", abortClientRequest);
      reply.raw.once("close", abortClosedResponse);

      try {
        const imageUrl = providerPolicyInstalled()
          ? (parsed.href.split("#")[0] ?? parsed.href)
          : url;
        const camera = providerPolicyInstalled() && isCameraHost(parsed);
        const panoramaxRedirect = panoramaxRedirectPolicy(parsed);
        let admittedImage = imageUrl;
        try {
          // The open card can renew its display without fetching another publisher image.
          if (camera && req.method === "HEAD") {
            if (!(await currentCameraStill(parsed))) throw new MediaPolicyChanged();
            return reply.status(204).send();
          }
          // Manual redirect handling: each Location target is re-checked against
          // the allowlist, so an allowed host cannot redirect out to an arbitrary
          // third-party origin.
          const upstream = await fetchWithRedirects(imageUrl, {
            timeoutMs: 10_000,
            signal: clientAbort.signal,
            // Undici's fetch otherwise offers gzip/deflate and decodes the body
            // while keeping the encoded Content-Length.
            headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "identity" },
            maxRedirects: 5,
            validateRedirectUrl: (next, previous) => {
              if (policyChanged()) return false;
              if (providerPolicyInstalled()) {
                if (
                  previous?.href !== admittedImage ||
                  !(panoramaxRedirect?.(next, previous) ?? cameraRedirectAllowed(parsed, next))
                )
                  return false;
                admittedImage = next.href;
                return true;
              }
              // Asked on every redirect, so it counts the whole chain.
              const federated = panoramaxRedirect?.(next, previous) ?? false;
              return (
                ((next.protocol === "https:" || next.protocol === "http:") &&
                  isAllowedHost(next)) ||
                federated
              );
            },
            resolveConnectionAddresses: resolvePublicConnectionAddresses,
            pinnedFetchImplementation: withPublisherHeaders(async (input, addresses, init) => {
              if (camera && !(await currentCameraStill(parsed))) throw new MediaPolicyChanged();
              await revalidateProviderAccess();
              init.signal?.throwIfAborted();
              if (
                providerPolicyInstalled() &&
                (!isAllowedHost(parsed) ||
                  new URL(input).href !== admittedImage ||
                  (admittedImage !== imageUrl &&
                    !panoramaxRedirect &&
                    !cameraRedirectAllowed(parsed, new URL(input))))
              ) {
                throw new MediaPolicyChanged();
              }
              return transport.fetch(input, addresses, init);
            }),
            releaseResponse: transport.releaseResponse,
          });

          if (
            (camera && upstream.ok && !(await currentCameraStill(parsed))) ||
            policyChanged() ||
            !isAllowedHost(parsed)
          ) {
            await cancelResponseBody(upstream);
            return reply.status(403).send({ error: "Media policy changed" });
          }
          if (!upstream.ok) {
            await cancelResponseBody(upstream);
            return reply.status(upstream.status).send({ error: "Upstream error" });
          }

          const contentType = servableImageType(upstream.headers.get("content-type"));
          if (!contentType) {
            await cancelResponseBody(upstream);
            return reply.status(415).send({ error: "Not an image" });
          }

          const contentLength = upstream.headers.get("content-length");
          const declaredBytes = parseContentLength(contentLength);
          if (declaredBytes !== null && declaredBytes > MAX_SIZE) {
            await cancelResponseBody(upstream);
            return reply.status(413).send({ error: "Image too large" });
          }

          if (!upstream.body) {
            return reply.status(502).send({ error: "Empty upstream body" });
          }

          let chargedBytes = 0;
          if (declaredBytes !== null && Number.isFinite(declaredBytes) && declaredBytes >= 0) {
            const quota = lease.consume(declaredBytes);
            if (!quota.allowed) {
              await upstream.body.cancel().catch(() => {});
              return sendBudgetExceeded(reply, quota.retryAfterSeconds);
            }
            chargedBytes = declaredBytes;
          }

          // Stream the upstream body chunk-by-chunk to the client with a hard
          // byte counter, so a missing or misleading Content-Length cannot
          // force unbounded buffering on the proxy. Headers are flushed before
          // the first chunk; on overflow we destroy the socket because the
          // status line has already been sent.
          //
          // Set headers via `reply.raw.setHeader` rather than `reply.header`:
          // Fastify only flushes its internal header store when `reply.send`
          // runs, and we bypass that here by writing to `reply.raw` directly.
          // We also have to override the helmet defaults (Cross-Origin-
          // Resource-Policy: same-origin would block cross-origin <img> loads,
          // and the missing Content-Type combined with X-Content-Type-Options:
          // nosniff would refuse to render the bytes as an image).
          // Fetch decodes gzip/deflate/br bodies but keeps the encoded length,
          // which would then understate the bytes written below.
          const contentEncoding = upstream.headers.get("content-encoding")?.trim().toLowerCase();
          const lengthDescribesBody = !contentEncoding || contentEncoding === "identity";
          reply.hijack();
          reply.raw.setHeader(
            "Cache-Control",
            providerPolicyInstalled()
              ? "private, no-store"
              : isCameraStill(imageUrl, upstream.url)
                ? CAMERA_CACHE_CONTROL
                : PHOTO_CACHE_CONTROL,
          );
          reply.raw.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
          reply.raw.setHeader("Access-Control-Allow-Origin", refererOrigin);
          // ACAO is set per request to the matched frontend origin, so a CDN must
          // key its cache by Origin to avoid serving an entry stamped for origin-A
          // to a CORS read from origin-B (which would then fail the browser check).
          reply.raw.setHeader("Vary", "Origin");
          reply.raw.setHeader("Content-Type", contentType);
          if (lengthDescribesBody && declaredBytes !== null && declaredBytes <= MAX_SIZE) {
            reply.raw.setHeader("Content-Length", contentLength as string);
          }
          reply.raw.flushHeaders?.();

          const reader = upstream.body.getReader();
          let total = 0;
          const cancelActiveBody = () => {
            void reader.cancel(clientAbort.signal.reason).catch(() => {});
          };
          clientAbort.signal.addEventListener("abort", cancelActiveBody, { once: true });
          if (clientAbort.signal.aborted) cancelActiveBody();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (providerPolicyInstalled() && !isAllowedHost(parsed)) {
                await reader.cancel().catch(() => {});
                reply.raw.destroy(new Error("Media policy changed"));
                return reply;
              }
              total += value.byteLength;
              if (total > MAX_SIZE) {
                await reader.cancel().catch(() => {});
                reply.raw.destroy(new Error("Image too large"));
                return reply;
              }
              const unchargedBytes = Math.max(0, total - chargedBytes);
              if (unchargedBytes > 0) {
                const quota = lease.consume(unchargedBytes);
                if (!quota.allowed) {
                  await reader.cancel().catch(() => {});
                  reply.raw.destroy(new Error("Image proxy byte budget exceeded"));
                  return reply;
                }
                chargedBytes = total;
              }
              // Backpressure: pause reading when the socket buffer is full.
              const ok = reply.raw.write(Buffer.from(value));
              if (!ok) {
                await waitForDrain(reply, clientAbort.signal);
              }
            }
            if (!reply.raw.destroyed) reply.raw.end();
          } finally {
            // Content-Length is only a reservation. Charge the bytes that were
            // actually read so an overstated upstream length cannot consume a
            // client's budget for data that was never transferred.
            lease.refund(Math.max(0, chargedBytes - total));
            clientAbort.signal.removeEventListener("abort", cancelActiveBody);
            // An unread body would keep its shared connection busy.
            await reader.cancel().catch(() => {});
            reader.releaseLock?.();
          }
          return reply;
        } catch (err) {
          if (err instanceof MediaPolicyChanged) {
            return reply.status(403).send({ error: "Media policy changed" });
          }
          req.log.warn(
            { imageSource: summarizeExternalUrl(url), errorClass: safeErrorClass(err) },
            "Image proxy fetch failed",
          );
          // If the stream failed AFTER headers were flushed (line above), a 502
          // send would be a double-send (ERR_HTTP_HEADERS_SENT). Abort the socket
          // so the client sees a truncated response instead, matching the
          // too-large path above.
          if (reply.raw.headersSent) {
            reply.raw.destroy(err instanceof Error ? err : new Error("Image proxy stream failed"));
            return reply;
          }
          return reply.status(502).send({ error: "Failed to fetch image" });
        }
      } finally {
        req.raw.removeListener("aborted", abortClientRequest);
        reply.raw.removeListener("close", abortClosedResponse);
        lease.release();
      }
    },
  });
};
