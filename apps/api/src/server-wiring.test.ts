import { get as httpGet } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { Writable } from "node:stream";
import cors from "@fastify/cors";
import { ApiClientError, createApiClient } from "@openmapx/core";
import {
  exportPrivacyAdminCase,
  getApiDataManagerTransitState,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import {
  MOBILE_PROTOCOL_HEADER,
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_MIN,
} from "@openmapx/core/api-contracts";
import { exportSavedList, unwrapSavedResponse } from "@openmapx/core/saved-places-sdk";
import { services as coreServices } from "@openmapx/core/server";
import { httpError } from "@openmapx/integration-framework";
import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { exportResponseHeaders } from "./privacy/export-response.js";
import { metaRoute } from "./routes/meta";
import { registerSavedRoute } from "./routes/saved-contract";
import {
  controlledRequestLoggingOptions,
  corsOptions,
  makeMobileProtocolHook,
  makeRateLimitTierHook,
  makeSecurityResponseHeaderHook,
  makeStatusAwareRateLimit,
  makeTimelineAwareRateLimit,
  type RateLimitTiers,
  registerBodyReadDeadline,
  registerControlledRequestLogging,
  trustProxyConfig,
  trustProxyRanges,
  uniformErrorHandler,
} from "./server-wiring.js";
import { AppLogger } from "./services/app-logger.js";
import { RateLimiter } from "./utils/rate-limit.js";
import { createSafePinoOptions } from "./utils/safe-log-fields.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("trustProxyConfig", () => {
  it("trusts no forwarding headers when proxy ranges are unset", () => {
    vi.stubEnv("TRUST_PROXY_RANGES", "");
    expect(trustProxyConfig()).toBe(false);
  });

  it("parses explicit IP, CIDR, and private-network aliases", () => {
    vi.stubEnv("TRUST_PROXY_RANGES", " loopback, 172.16.0.0/12, fd4d:5058::/64, uniquelocal ");
    expect(trustProxyRanges()).toEqual([
      "loopback",
      "172.16.0.0/12",
      "fd4d:5058::/64",
      "uniquelocal",
    ]);
  });

  it("trusts the configured ranges as proxy-addr reads them", () => {
    vi.stubEnv("TRUST_PROXY_RANGES", "loopback,172.20.0.0/16,fd4d:5058::/64,203.0.113.7");
    const trust = trustProxyConfig();
    assert(trust !== false);
    expect(trust("127.0.0.1", 0)).toBe(true);
    expect(trust("::1", 0)).toBe(true);
    expect(trust("172.20.3.4", 0)).toBe(true);
    expect(trust("::ffff:172.20.3.4", 0)).toBe(true);
    expect(trust("fd4d:5058::9", 0)).toBe(true);
    expect(trust("203.0.113.7", 0)).toBe(true);
    expect(trust("203.0.113.8", 0)).toBe(false);
    expect(trust("172.21.0.1", 0)).toBe(false);
    expect(trust("not-an-address", 0)).toBe(false);
  });

  describe("on the extensions network", () => {
    async function clientAddress(remoteAddress: string, env: Record<string, string> = {}) {
      vi.stubEnv("TRUST_PROXY_RANGES", "uniquelocal");
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const app = Fastify({ trustProxy: trustProxyConfig() });
      app.get("/ip", async (request) => ({ ip: request.ip }));
      await app.ready();
      try {
        const response = await app.inject({
          method: "GET",
          url: "/ip",
          remoteAddress,
          headers: { "x-forwarded-for": "198.51.100.23" },
        });
        return (response.json() as { ip: string }).ip;
      } finally {
        await app.close();
      }
    }

    it("ignores forwarding headers from a container on the extensions network", async () => {
      expect(await clientAddress("10.231.0.5")).toBe("10.231.0.5");
      expect(await clientAddress("::ffff:10.231.0.5")).toBe("::ffff:10.231.0.5");
    });

    it("still reads the forwarded client from the real proxy's network", async () => {
      expect(await clientAddress("172.18.0.4")).toBe("198.51.100.23");
      expect(await clientAddress("fd4d:5058::4")).toBe("198.51.100.23");
    });

    it("never trusts a forged hop that claims an extensions-network address", async () => {
      vi.stubEnv("TRUST_PROXY_RANGES", "uniquelocal");
      const app = Fastify({ trustProxy: trustProxyConfig() });
      app.get("/ip", async (request) => ({ ip: request.ip }));
      const response = await app.inject({
        method: "GET",
        url: "/ip",
        remoteAddress: "172.18.0.4",
        headers: { "x-forwarded-for": "198.51.100.23, 10.231.0.5" },
      });
      expect((response.json() as { ip: string }).ip).toBe("10.231.0.5");
      await app.close();
    });

    it("excludes the subnet the render gave the network, as the render wrote it into its environment", async () => {
      vi.stubEnv("OPENMAPX_EXTENSIONS_SUBNET", "10.77.0.0/24");
      const api: coreServices.LoadedService = {
        manifest: {
          id: "api",
          name: "api",
          version: "1.0.0",
          quality: "built-in",
          container: { image: "example/api", tag: "1" },
        },
        directory: "/trusted/services/api",
        isBuiltIn: true,
        enabled: true,
      };
      const { composeYaml } = coreServices.renderCompose([api], {
        domain: "example.com",
        externalProxyNetwork: null,
        existsSync: () => true,
        extensionsSubnet: "10.99.0.0/24",
      });
      // The extensions network is the IPv4-only one.
      const network = /enable_ipv6: false[\s\S]*?\bsubnet: (\S+)/.exec(composeYaml)?.[1];
      const rendered = /\bOPENMAPX_EXTENSIONS_SUBNET: (\S+)/.exec(composeYaml)?.[1];
      expect(network).toBe("10.99.0.0/24");
      expect(rendered).toBe(network);
      const env = { OPENMAPX_EXTENSIONS_SUBNET: rendered as string };
      expect(await clientAddress("10.99.0.5", env)).toBe("10.99.0.5");
      expect(await clientAddress("10.77.0.5", env)).toBe("198.51.100.23");
    });

    it("follows the operator's subnet", async () => {
      const env = { OPENMAPX_EXTENSIONS_SUBNET: "10.99.0.0/24" };
      expect(await clientAddress("10.99.0.5", env)).toBe("10.99.0.5");
      expect(await clientAddress("10.231.0.5", env)).toBe("198.51.100.23");
    });

    it.each(["10.231.0.1", "10.231.0.0/28"])(
      "refuses a trusted entry %s inside the extensions network",
      (entry) => {
        vi.stubEnv("TRUST_PROXY_RANGES", `loopback,${entry}`);
        expect(() => trustProxyConfig()).toThrow(
          /TRUST_PROXY_RANGES entry ".*" lies inside the extensions network 10\.231\.0\.0\/24/,
        );
      },
    );

    it("refuses an invalid extensions subnet", () => {
      vi.stubEnv("TRUST_PROXY_RANGES", "uniquelocal");
      vi.stubEnv("OPENMAPX_EXTENSIONS_SUBNET", "172.17.0.0/24");
      expect(() => trustProxyConfig()).toThrow(/OPENMAPX_EXTENSIONS_SUBNET overlaps/);
    });
  });

  it.each([
    "yes",
    "127.0.0.1,",
    "127.0.0.1/33",
    "fd4d:5058::/129",
    "10.0.0.1/nope",
    "10.0.0.1/1e1",
    "10.0.0.1/+8",
    "10.0.0.1/8.5",
  ])("rejects invalid proxy range %s", (value) => {
    vi.stubEnv("TRUST_PROXY_RANGES", value);
    expect(() => trustProxyConfig()).toThrow(/TRUST_PROXY_RANGES/);
  });

  it.each(["0.0.0.0/0", "::/0"])("rejects trust-all proxy range %s", (value) => {
    vi.stubEnv("TRUST_PROXY_RANGES", value);
    expect(() => trustProxyConfig()).toThrow(/trust every address/i);
  });
});

describe("uniformErrorHandler", () => {
  async function appThatThrows(error: Error): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    app.setErrorHandler(uniformErrorHandler);
    app.get("/boom", async () => {
      throw error;
    });
    await app.ready();
    return app;
  }

  it("preserves a 4xx status and message", async () => {
    const app = await appThatThrows(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Authentication required" });
    await app.close();
  });

  it("keeps the codes of the framework out of the answer", async () => {
    const app = await appThatThrows(
      Object.assign(new Error("Bad body"), { statusCode: 400, code: "FST_ERR_VALIDATION" }),
    );
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.json()).toEqual({ error: "Bad body" });
    await app.close();
  });

  it.each([
    ["an object without a prototype", () => Object.create(null)],
    [
      "a proxy that throws on every access",
      () =>
        new Proxy(Object.freeze({}), {
          get() {
            throw new Error("trap");
          },
          getPrototypeOf() {
            throw new Error("trap");
          },
        }),
    ],
    [
      "an Error whose message getter throws",
      () =>
        Object.defineProperty(new Error(), "message", {
          get() {
            throw new Error("getter");
          },
        }),
    ],
  ])("answers 500 when a route throws %s", async (_label, value) => {
    const app = Fastify({ logger: false });
    app.setErrorHandler(uniformErrorHandler);
    app.get("/boom", async () => {
      throw value();
    });
    await app.ready();

    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Internal Server Error" });
    await app.close();
  });

  it("answers a 4xx whose message cannot be read with a fixed text", async () => {
    const app = Fastify({ logger: false });
    app.setErrorHandler(uniformErrorHandler);
    app.get("/boom", async () => {
      throw Object.defineProperty({ statusCode: 400 }, "message", {
        get() {
          throw new Error("getter");
        },
      });
    });
    await app.ready();

    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Request failed" });
    await app.close();
  });

  it("masks 5xx internals and does not leak the message", async () => {
    const app = await appThatThrows(new Error("db password xyz leaked"));
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ error: "Internal Server Error" });
    expect(res.payload).not.toContain("leaked");
    await app.close();
  });

  it("replaces stale success headers before serializing a 5xx response", async () => {
    const app = Fastify({ logger: false });
    app.setErrorHandler(uniformErrorHandler);
    app.get("/boom", async (_request, reply) => {
      reply.header("Cache-Control", "public, max-age=604800");
      reply.type("image/png");
      throw Object.assign(new Error("upstream detail"), { statusCode: 502 });
    });
    await app.ready();

    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(502);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toEqual({ error: "Internal Server Error" });
    await app.close();
  });
});

describe("corsOptions", () => {
  it.each([
    ["gpx", "application/gpx+xml"],
    ["geojson", "application/geo+json"],
    ["kml", "application/vnd.google-earth.kml+xml"],
  ] as const)(
    "exposes attachment metadata for credentialed %s SDK downloads",
    async (format, media) => {
      const app = Fastify({ logger: false });
      await app.register(cors, corsOptions(["https://web.example"]));
      await app.register(
        async (routes) => {
          registerSavedRoute(routes, "exportSavedList", async (_request, reply) =>
            reply
              .header("Content-Type", media)
              .header("Content-Disposition", "attachment; filename=fixture")
              .send("synthetic export"),
          );
        },
        { prefix: "/api" },
      );
      vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
        expect(init.credentials).toBe("include");
        const response = await app.inject({
          method: "GET",
          url: `/api/saved/lists/0193e4a0-0000-7000-8000-000000000001/export?format=${format}`,
          headers: { origin: "https://web.example" },
        });
        expect(response.statusCode).toBe(200);
        expect(response.headers["access-control-allow-origin"]).toBe("https://web.example");
        expect(response.headers["access-control-allow-credentials"]).toBe("true");
        // Model Fetch's CORS view: Content-Type is safelisted, attachment metadata is not.
        const headers = new Headers({ "content-type": String(response.headers["content-type"]) });
        const exposed = String(response.headers["access-control-expose-headers"] ?? "")
          .toLowerCase()
          .split(/,\s*/);
        for (const name of exposed) {
          const value = response.headers[name];
          if (value !== undefined) headers.set(name, String(value));
        }
        return new Response(response.body, { status: response.statusCode, headers });
      });
      try {
        const result = unwrapSavedResponse(
          await exportSavedList(
            "0193e4a0-0000-7000-8000-000000000001",
            { format },
            {
              client: createApiClient({ baseUrl: "https://api.example", credentials: "include" }),
            },
          ),
        );
        expect(result.type.split(";", 1)[0]).toBe(media);
        expect(await result.text()).toBe("synthetic export");
      } finally {
        await app.close();
      }
    },
  );

  /** Fetch exposes only safelisted headers plus the server's explicit CORS list. */
  function asSeenCrossOrigin(response: Awaited<ReturnType<FastifyInstance["inject"]>>): Response {
    expect(response.headers["access-control-allow-origin"]).toBe("https://web.example");
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
    const visible = new Set([
      "cache-control",
      "content-language",
      "content-length",
      "content-type",
      "expires",
      "last-modified",
      "pragma",
      ...String(response.headers["access-control-expose-headers"] ?? "")
        .toLowerCase()
        .split(/,\s*/),
    ]);
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (visible.has(name) && value !== undefined) headers.set(name, String(value));
    }
    return new Response(response.body, { status: response.statusCode, headers });
  }

  it("lets a cross-origin generated client download the export of a privacy case", async () => {
    const app = Fastify({ logger: false });
    await app.register(cors, corsOptions(["https://web.example"]));
    app.post("/api/privacy/admin/requests/:id/export", async (_request, reply) =>
      reply.headers(exportResponseHeaders("openmapx-data-export.zip")).send(Buffer.from("PK")),
    );
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) =>
      asSeenCrossOrigin(
        await app.inject({
          method: "POST",
          url: "/api/privacy/admin/requests/0193e4a0-0000-7000-8000-000000000001/export",
          headers: { origin: "https://web.example", "content-type": "application/json" },
          payload: String(init.body),
        }),
      ),
    );
    const received: number[] = [];
    try {
      const response = await exportPrivacyAdminCase(
        "0193e4a0-0000-7000-8000-000000000001",
        {},
        { "x-admin-reauth-proof": "0193e4a0-0000-7000-8000-000000000002" },
        {
          client: createApiClient({ baseUrl: "https://api.example", credentials: "include" }),
          onByteChunk: (chunk) => void received.push(...chunk),
        },
      );
      expect(response.status).toBe(200);
      expect(Buffer.from(received).toString()).toBe("PK");
    } finally {
      await app.close();
    }
  });

  it("lets a cross-origin generated client retain rate-limit retry metadata", async () => {
    const app = Fastify({ logger: false });
    await app.register(cors, corsOptions(["https://web.example"]));
    app.get("/api/data-manager/transit/state", async (_request, reply) =>
      reply
        .code(429)
        .header("Retry-After", "7")
        .send({ error: "Too many requests", retryAfter: 7 }),
    );
    vi.stubGlobal("fetch", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/api/data-manager/transit/state",
        headers: { origin: "https://web.example" },
      });
      return asSeenCrossOrigin(response);
    });
    try {
      const response = await getApiDataManagerTransitState({
        client: createApiClient({ baseUrl: "https://api.example", credentials: "include" }),
      });
      expect(response.status).toBe(429);
      expect(() => unwrapAdminResponse(response)).toThrow(ApiClientError);
      try {
        unwrapAdminResponse(response);
      } catch (error) {
        expect(error).toMatchObject({ status: 429, retryAfterSeconds: 7 });
      }
    } finally {
      await app.close();
    }
  });

  async function corsApp(): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    await app.register(cors, corsOptions());
    app.get("/api/thing", async (_request, reply) => {
      return reply
        .header("ETag", `sha256-${"a".repeat(64)}`)
        .header("Content-Range", "bytes 4-7/8")
        .send({ ok: true });
    });
    await app.ready();
    return app;
  }

  it("reflects an allowed origin and enables credentials", async () => {
    vi.stubEnv("CORS_ORIGIN", "http://allowed.test, http://second.test");
    const app = await corsApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/thing",
      headers: { origin: "http://allowed.test" },
    });
    expect(res.headers["access-control-allow-origin"]).toBe("http://allowed.test");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(res.headers["access-control-expose-headers"]).toContain("ETag");
    expect(res.headers["access-control-expose-headers"]).toContain("Content-Range");
    expect(res.headers["access-control-expose-headers"]).toContain("X-OpenMapX-Fetched-At");
    expect(res.headers["access-control-expose-headers"]).toContain("Date");
    expect(res.headers["access-control-expose-headers"]).toContain("X-OpenMapX-Stale");
    expect(res.headers["access-control-expose-headers"]).toContain("X-OpenMapX-Truncated");
    expect(res.headers["access-control-expose-headers"]).toContain("X-OpenMapX-Sources");
    expect(res.headers.vary).toMatch(/(?:^|,\s*)Origin(?:,|$)/i);
    await app.close();
  });

  it("does not echo a disallowed origin", async () => {
    vi.stubEnv("CORS_ORIGIN", "http://allowed.test, http://second.test");
    const app = await corsApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/thing",
      headers: { origin: "http://evil.test" },
    });
    expect(res.headers["access-control-allow-origin"]).not.toBe("http://evil.test");
    expect(res.headers.vary).toMatch(/(?:^|,\s*)Origin(?:,|$)/i);
    await app.close();
  });

  it.each(["PUT", "PATCH", "DELETE"])("allows trusted browser preflight for %s", async (method) => {
    vi.stubEnv("CORS_ORIGIN", "http://allowed.test");
    const app = await corsApp();
    try {
      const res = await app.inject({
        method: "OPTIONS",
        url: "/api/thing",
        headers: { origin: "http://allowed.test", "access-control-request-method": method },
      });
      expect(res.statusCode).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe("http://allowed.test");
      expect(res.headers["access-control-allow-credentials"]).toBe("true");
      expect(String(res.headers["access-control-allow-methods"]).split(/,\s*/)).toContain(method);
    } finally {
      await app.close();
    }
  });

  it("does not admit an untrusted mutation preflight", async () => {
    vi.stubEnv("CORS_ORIGIN", "http://allowed.test");
    const app = await corsApp();
    try {
      const res = await app.inject({
        method: "OPTIONS",
        url: "/api/thing",
        headers: { origin: "http://evil.test", "access-control-request-method": "PUT" },
      });
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("uses normalized exact origins from the shared web-origin policy", async () => {
    vi.stubEnv("CORS_ORIGIN", "HTTPS://ALLOWED.TEST:443");
    const app = await corsApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/thing",
      headers: { origin: "https://allowed.test" },
    });
    expect(res.headers["access-control-allow-origin"]).toBe("https://allowed.test");
    await app.close();
  });
});

describe("makeMobileProtocolHook", () => {
  async function protocolApp() {
    const handler = vi.fn(async () => ({ ok: true }));
    const app = Fastify({ logger: false });
    app.addHook("onRequest", makeMobileProtocolHook());
    app.get("/api/integrations/routing/directions", handler);
    await app.ready();
    return { app, handler };
  }

  it("acknowledges only an accepted mobile protocol on the health route", async () => {
    const app = Fastify({ logger: false });
    app.addHook("onRequest", makeMobileProtocolHook());
    await app.register(metaRoute);
    try {
      const probe = (version: number) =>
        app.inject({
          url: "/health",
          headers: { [MOBILE_PROTOCOL_HEADER]: String(version) },
        });
      expect((await app.inject("/health")).json()).toEqual({ status: "ok" });
      const accepted = await probe(MOBILE_PROTOCOL_MAX);
      expect(accepted.statusCode).toBe(200);
      expect(accepted.headers["cache-control"]).toBe("no-store");
      expect(accepted.json()).toEqual({ status: "ok", mobileProtocol: MOBILE_PROTOCOL_MAX });
      const refused = await probe(MOBILE_PROTOCOL_MAX + 1);
      expect(refused.statusCode).toBe(426);
      expect(refused.json()).toEqual({
        error: expect.stringContaining("Contact its operator"),
        code: "MOBILE_PROTOCOL_UNSUPPORTED",
      });
    } finally {
      await app.close();
    }
  });

  it("leaves requests without the header, as the web app sends them, alone", async () => {
    const { app, handler } = await protocolApp();
    const response = await app.inject({
      method: "GET",
      url: "/api/integrations/routing/directions",
    });
    expect(response.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("serves a native request that names a supported protocol", async () => {
    const { app, handler } = await protocolApp();
    const response = await app.inject({
      method: "GET",
      url: "/api/integrations/routing/directions",
      headers: { [MOBILE_PROTOCOL_HEADER]: String(MOBILE_PROTOCOL_MAX) },
    });
    expect(response.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it.each([
    [String(MOBILE_PROTOCOL_MIN - 1), "Update the OpenMapX app"],
    [String(MOBILE_PROTOCOL_MAX + 1), "Contact its operator"],
    ["", "Update the app or server"],
    ["one", "Update the app or server"],
    [`${MOBILE_PROTOCOL_MAX}.5`, "Update the app or server"],
  ])("refuses protocol %j with 426 before the route runs", async (value, advice) => {
    const { app, handler } = await protocolApp();
    const response = await app.inject({
      method: "GET",
      url: "/api/integrations/routing/directions",
      headers: { [MOBILE_PROTOCOL_HEADER]: value },
    });
    expect(response.statusCode).toBe(426);
    expect(response.json()).toEqual({
      error: expect.stringContaining(advice),
      code: "MOBILE_PROTOCOL_UNSUPPORTED",
    });
    expect(handler).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses a repeated header", async () => {
    const { app, handler } = await protocolApp();
    const response = await app.inject({
      method: "GET",
      url: "/api/integrations/routing/directions",
      headers: {
        [MOBILE_PROTOCOL_HEADER]: [String(MOBILE_PROTOCOL_MAX), String(MOBILE_PROTOCOL_MAX)],
      },
    });
    expect(response.statusCode).toBe(426);
    expect(handler).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("makeRateLimitTierHook", () => {
  function stubTiers(): {
    hook: RateLimitTiers;
    stubs: Record<keyof RateLimitTiers, ReturnType<typeof vi.fn>>;
  } {
    const stubs = {
      auth: vi.fn(async () => {}),
      tile: vi.fn(async () => {}),
      expensive: vi.fn(async () => {}),
      integrationIngress: vi.fn(async () => {}),
      status: vi.fn(async () => {}),
      public: vi.fn(async () => {}),
      unmatched: vi.fn(async () => {}),
      typeahead: vi.fn(async () => {}),
      contribution: vi.fn(async () => {}),
      enrollment: vi.fn(async () => {}),
      routing: vi.fn(async () => {}),
    };
    return { hook: stubs as unknown as RateLimitTiers, stubs };
  }

  const ALL_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"] as const;

  // Real route templates, so classification sees what production's router
  // matches rather than a catch-all.
  async function tierApp(tiers: RateLimitTiers): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    app.addHook("onRequest", makeRateLimitTierHook(tiers));
    const ok = async () => ({ ok: true });
    for (const url of [
      "/api/integrations/:id",
      "/api/integrations/:id/*",
      "/api/auth/*",
      "/api/status",
      "/api/admin/status",
      "/api/integrations",
      "/api/saved",
      "/api/timeline/connection",
      "/api/timeline/connection/test",
    ]) {
      app.route({ method: [...ALL_METHODS], url, handler: ok });
    }
    app.get("/health", ok);
    app.get("/api/tiles/cyclosm/:z/:x/:y.png", ok);
    const { maptilerRoute } = await import("./routes/maptiler");
    await app.register(maptilerRoute, { prefix: "/api", budget: null });
    app.get("/api/offline/packages/glyphs/:version/:fontstack/:range.pbf", ok);
    app.get("/api/offline/packages/:packageId/archive", ok);
    app.post("/api/offline/packages/prepare", ok);
    app.post("/api/privacy/export", ok);
    app.get("/api/isochrone", ok);
    app.get("/api/places/:id", ok);
    app.get("/api/timeline/day/:date", ok);
    app.get("/auth/oidc/consent", ok);
    await app.ready();
    return app;
  }

  const cases: Array<{
    method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
    url: string;
    tier: keyof RateLimitTiers | null;
  }> = [
    { url: "/health", tier: null },
    { url: "/api/auth/sign-in", tier: "auth" },
    { url: "/api/auth/get-session?disableCookieCache=true", tier: "public" },
    { url: "/api/auth/.well-known/openid-configuration", tier: "public" },
    { url: "/api/auth/jwks", tier: "public" },
    { url: "/api/auth/oauth2/userinfo", tier: "public" },
    { method: "POST", url: "/api/auth/sign-in/email", tier: "auth" },
    { method: "POST", url: "/api/auth/get-session", tier: "auth" },
    { method: "POST", url: "/api/auth/oauth2/token", tier: "auth" },
    { url: "/api/auth/oauth2/token", tier: "auth" },
    { url: "/api/tiles/cyclosm/1/2/3.png", tier: "tile" },
    { url: "/api/maptiler/tiles/v3/1/2/3.pbf", tier: "tile" },
    { url: "/api/offline/packages/glyphs/glyphs-v1/Noto%20Sans/0-255.pbf", tier: "tile" },
    { url: `/api/offline/packages/omp2-${"a".repeat(64)}/archive`, tier: "public" },
    { method: "POST", url: "/api/offline/packages/prepare", tier: "expensive" },
    { method: "POST", url: "/api/privacy/export", tier: "expensive" },
    { url: "/api/isochrone?x=1", tier: "expensive" },
    { url: "/api/places/node%2F1", tier: "expensive" },
    {
      method: "POST",
      url: "/api/integrations/transit/reachability/surface",
      tier: "integrationIngress",
    },
    {
      method: "POST",
      url: "/api/integrations/transit/reachability/check",
      tier: "integrationIngress",
    },
    { method: "PUT", url: "/api/integrations/example/item", tier: "integrationIngress" },
    { method: "PATCH", url: "/api/integrations/example/item", tier: "integrationIngress" },
    { method: "DELETE", url: "/api/integrations/example/item", tier: "integrationIngress" },
    { url: "/api/integrations/food-delivery/resolve", tier: null },
    { method: "HEAD", url: "/api/integrations/food-delivery/resolve", tier: null },
    { url: "/api/integrations/food-delivery/ubereats/open", tier: null },
    { url: "/api/integrations/restaurants/menu?website=https://example.com", tier: null },
    { url: "/api/integrations/food-delivery/providers?country=de", tier: null },
    { url: "/api/integrations", tier: "public" },
    { method: "GET", url: "/api/status", tier: "status" },
    { method: "GET", url: "/api/status?probe=public", tier: "status" },
    { method: "POST", url: "/api/status", tier: "public" },
    { method: "GET", url: "/api/admin/status", tier: "public" },
    { method: "GET", url: "/api/timeline/connection", tier: "public" },
    { method: "GET", url: "/api/timeline/day/2026-08-09", tier: "public" },
    { method: "PUT", url: "/api/timeline/connection", tier: "expensive" },
    { method: "POST", url: "/api/timeline/connection/test", tier: "expensive" },
    { method: "DELETE", url: "/api/timeline/connection", tier: "expensive" },
    { url: "/api/saved", tier: "public" },
    { url: "/auth/oidc/consent", tier: "public" },
    // Encoded spellings reach the same route, so they reach the same tier.
    { url: "/%61pi/isochrone", tier: "expensive" },
    { url: "/api/%69sochrone", tier: "expensive" },
    { url: "/%61pi/tiles/cyclosm/1/2/3.png", tier: "tile" },
    { url: "/%61pi/auth/sign-in", tier: "auth" },
    { url: "/%61pi/saved", tier: "public" },
    { method: "POST", url: "/%61pi/integrations/example/item", tier: "integrationIngress" },
    // Nothing unrouted is unlimited, and none of it shares a real bucket.
    { url: "/api/status/", tier: "unmatched" },
    { url: "/api/motis/plan", tier: "unmatched" },
    { url: "/whatever", tier: "unmatched" },
    { url: "/%68ealth/missing", tier: "unmatched" },
  ];

  it("dispatches each request to exactly its expected rate limit tier", async () => {
    const { hook, stubs } = stubTiers();
    const app = await tierApp(hook);
    try {
      for (const { method = "GET", url, tier } of cases) {
        await app.inject({ method, url, remoteAddress: "198.51.100.7" });
        const called = Object.entries(stubs).flatMap(([name, stub]) =>
          stub.mock.calls.map(() => name),
        );
        expect.soft(called, `${method} ${url}`).toEqual(tier ? [tier] : []);
        for (const stub of Object.values(stubs)) stub.mockClear();
      }
    } finally {
      await app.close();
    }
  });

  it("rate limits the satellite handler before the settings lookup on plain and encoded paths", async () => {
    const { hook } = stubTiers();
    hook.tile = new RateLimiter({ max: 1, windowMs: 60_000 }).preHandler();
    const app = await tierApp(hook);
    const get = (prefix: string) =>
      app.inject({ url: `${prefix}/tiles/satellite-v2/0/0/0.jpg`, remoteAddress: "198.51.100.7" });
    try {
      expect((await get("/api/maptiler")).statusCode).toBe(503);
      expect((await get("/api/%6daptiler")).statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });

  it("limits an encoded path sent straight to the API like the plain path", async () => {
    const limiter = new RateLimiter({ max: 3, windowMs: 60_000 });
    const { hook } = stubTiers();
    hook.expensive = limiter.preHandler();
    const app = await tierApp(hook);
    const statuses: number[] = [];
    for (const url of [
      "/api/isochrone",
      "/%61pi/isochrone",
      "/api/%69sochrone",
      "/%61pi/isochrone",
    ]) {
      statuses.push((await app.inject({ url, remoteAddress: "198.51.100.7" })).statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    await app.close();
    limiter.destroy();
  });

  it("charges every address in one IPv6 /64 to the same bucket", async () => {
    const limiter = new RateLimiter({ max: 2, windowMs: 60_000 });
    const { hook } = stubTiers();
    hook.public = limiter.preHandler();
    const app = await tierApp(hook);
    const statuses: number[] = [];
    for (const remoteAddress of [
      "2001:db8:1:2::1",
      "2001:db8:1:2:ffff::9",
      "2001:0db8:0001:0002::abcd",
    ]) {
      statuses.push((await app.inject({ url: "/api/saved", remoteAddress })).statusCode);
    }
    const otherPrefix = await app.inject({ url: "/api/saved", remoteAddress: "2001:db8:1:3::1" });
    expect(statuses).toEqual([200, 200, 429]);
    expect(otherPrefix.statusCode).toBe(200);
    await app.close();
    limiter.destroy();
  });

  it("charges an anonymous timeline day read to the broad floor with the timeline 429 shape", async () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
    const { hook } = stubTiers();
    hook.public = makeTimelineAwareRateLimit(limiter);
    const app = await tierApp(hook);
    const request = {
      method: "GET" as const,
      url: "/api/timeline/day/2026-08-09",
      remoteAddress: "198.51.100.8",
    };
    const first = await app.inject(request);
    const exhausted = await app.inject(request);

    expect(first.statusCode).toBe(200);
    expect(exhausted.statusCode).toBe(429);
    expect(exhausted.json()).toMatchObject({ code: "TIMELINE_RATE_LIMITED" });
    expect(exhausted.headers["cache-control"]).toBe("private, no-store");
    expect(exhausted.headers.vary).toContain("Cookie");
    await app.close();
    limiter.destroy();
  });

  it("skips all tiers for a loopback socket peer", async () => {
    const { hook, stubs } = stubTiers();
    const app = await tierApp(hook);
    await app.inject({ method: "GET", url: "/api/saved", remoteAddress: "127.0.0.1" });
    await app.inject({
      method: "POST",
      url: "/api/integrations/routing/match",
      remoteAddress: "127.0.0.1",
      payload: { trace: [] },
    });
    for (const key of Object.keys(stubs) as Array<keyof RateLimitTiers>) {
      expect(stubs[key]).not.toHaveBeenCalled();
    }
    await app.close();
  });

  it("passes a real limiter's 429 through to the response", async () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
    const { hook } = stubTiers();
    hook.public = limiter.preHandler();
    const app = await tierApp(hook);
    const first = await app.inject({
      method: "GET",
      url: "/api/saved",
      remoteAddress: "198.51.100.7",
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: "GET",
      url: "/api/saved",
      remoteAddress: "198.51.100.7",
    });
    expect(second.statusCode).toBe(429);
    expect(second.payload).toContain("Too many requests");
    expect(second.headers["retry-after"]).toBeDefined();
    await app.close();
    limiter.destroy();
  });

  it.each(["/api/mobile-auth/issue", "/api/mobile-auth/exchange"])(
    "marks a global limiter 429 for %s private before its handler",
    async (url) => {
      const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
      const { hook } = stubTiers();
      hook.public = limiter.preHandler();
      const handler = vi.fn(async () => ({ ok: true }));
      const app = Fastify({ logger: false });
      app.addHook("onRequest", makeSecurityResponseHeaderHook());
      app.addHook("onRequest", makeRateLimitTierHook(hook));
      app.post(url, handler);
      await app.ready();

      const request = { method: "POST" as const, url, remoteAddress: "198.51.100.9" };
      const first = await app.inject(request);
      const exhausted = await app.inject(request);

      expect(first.statusCode).toBe(200);
      expect(exhausted.statusCode).toBe(429);
      for (const response of [first, exhausted]) {
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers.pragma).toBe("no-cache");
        expect(response.headers["referrer-policy"]).toBe("no-referrer");
      }
      expect(handler).toHaveBeenCalledTimes(1);
      await app.close();
      limiter.destroy();
    },
  );

  it("keeps an exact public-status limiter 429 out of shared caches", async () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
    const { hook } = stubTiers();
    hook.status = makeStatusAwareRateLimit(limiter);
    const handler = vi.fn(async () => ({ ok: true }));
    const app = Fastify({ logger: false });
    app.addHook("onRequest", makeSecurityResponseHeaderHook());
    app.addHook("onRequest", makeRateLimitTierHook(hook));
    app.get("/api/status", handler);
    await app.ready();

    const request = {
      method: "GET" as const,
      url: "/api/status",
      remoteAddress: "198.51.100.10",
    };
    const first = await app.inject(request);
    const exhausted = await app.inject(request);

    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("public, max-age=15, stale-while-revalidate=45");
    expect(exhausted.statusCode).toBe(429);
    expect(exhausted.headers["cache-control"]).toBe("private, no-store");
    expect(exhausted.headers.pragma).toBe("no-cache");
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
    limiter.destroy();
  });

  it("marks an admin-status parent-limiter 429 private before route hooks", async () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
    const { hook } = stubTiers();
    hook.public = limiter.preHandler();
    const handler = vi.fn(async () => ({ ok: true }));
    const app = Fastify({ logger: false });
    app.addHook("onRequest", makeSecurityResponseHeaderHook());
    app.addHook("onRequest", makeRateLimitTierHook(hook));
    app.get("/api/admin/status", handler);
    await app.ready();

    const request = {
      method: "GET" as const,
      url: "/api/admin/status",
      remoteAddress: "198.51.100.11",
    };
    const first = await app.inject(request);
    const exhausted = await app.inject(request);

    expect(first.statusCode).toBe(200);
    expect(exhausted.statusCode).toBe(429);
    for (const response of [first, exhausted]) {
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.headers.pragma).toBe("no-cache");
      expect(response.headers.vary).toContain("Cookie");
    }
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
    limiter.destroy();
  });

  it("protects a registered timeline route before an exhausted parent limiter replies", async () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 2 * 86_400_000 });
    const { hook } = stubTiers();
    hook.expensive = makeTimelineAwareRateLimit(limiter);
    const app = Fastify({ logger: false });
    app.addHook("onRequest", makeRateLimitTierHook(hook));
    await app.register(
      async (timeline) => {
        timeline.put("/timeline/connection", async () => ({ ok: true }));
      },
      { prefix: "/api" },
    );
    await app.ready();

    const first = await app.inject({
      method: "PUT",
      url: "/api/timeline/connection",
      remoteAddress: "198.51.100.7",
    });
    const exhausted = await app.inject({
      method: "PUT",
      url: "/api/timeline/connection",
      remoteAddress: "198.51.100.7",
    });

    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("private, no-store");
    expect(exhausted.statusCode).toBe(429);
    expect(exhausted.json()).toEqual({
      error: "Timeline source is rate limited",
      code: "TIMELINE_RATE_LIMITED",
      retryAfterSeconds: 86_400,
    });
    expect(exhausted.headers["retry-after"]).toBe("86400");
    expect(exhausted.headers["cache-control"]).toBe("private, no-store");
    expect(exhausted.headers.pragma).toBe("no-cache");
    expect(exhausted.headers.vary).toContain("Cookie");
    await app.close();
    limiter.destroy();
  });
});

describe("controlled request lifecycle logging", () => {
  function captureLogger() {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    return {
      chunks,
      logger: pino(createSafePinoOptions("info"), stream),
      records: () =>
        chunks
          .join("")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
    };
  }

  it("emits only controlled start and completion fields with a matched route template", async () => {
    const capture = captureLogger();
    let now = 100;
    const app = Fastify(controlledRequestLoggingOptions(capture.logger));
    registerControlledRequestLogging(app, { now: () => now });
    app.post<{ Params: { id: string } }>("/items/:id", async (request) => {
      now = 112.5;
      return { id: request.params.id };
    });
    await app.ready();

    const response = await app.inject({
      method: "POST",
      url: "/items/private-customer-id?token=fixture-query-token",
      headers: {
        cookie: "session=fixture-cookie",
        authorization: "Bearer fixture-authorization",
        "proxy-authorization": "Basic fixture-proxy-authorization",
        "x-forwarded-client-cert": "fixture-forwarded-certificate",
        "x-arbitrary-header": "fixture-arbitrary-header",
        "content-type": "application/json",
      },
      payload: { password: "fixture-body-password" },
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    const records = capture.records();
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ event: "request.start", method: "POST" });
    expect(records[0]).not.toHaveProperty("route");
    expect(records[1]).toMatchObject({
      event: "request.complete",
      method: "POST",
      route: "/items/:id",
      statusCode: 200,
      durationMs: 12.5,
    });
    const [received, completed] = records;
    assert(received && completed, "both request log records");
    expect(received.requestId).toBe(completed.requestId);
    const output = capture.chunks.join("");
    for (const marker of [
      "private-customer-id",
      "fixture-query-token",
      "fixture-cookie",
      "fixture-authorization",
      "fixture-proxy-authorization",
      "fixture-forwarded-certificate",
      "fixture-arbitrary-header",
      "fixture-body-password",
    ]) {
      expect(output).not.toContain(marker);
    }
  });

  it("emits a safe error class and completion without error text or raw request data", async () => {
    const capture = captureLogger();
    let now = 200;
    const app = Fastify(controlledRequestLoggingOptions(capture.logger));
    registerControlledRequestLogging(app, { now: () => now });
    app.setErrorHandler(uniformErrorHandler);
    app.get("/explode/:id", async () => {
      now = 205;
      throw new Error(
        "upstream https://fixture-user:fixture-pass@errors.example.test/private?token=fixture-error-token Bearer fixture-bearer-token",
      );
    });
    await app.ready();

    const response = await app.inject({
      method: "GET",
      url: "/explode/private-customer-id?session=fixture-query-session",
      headers: { cookie: "session=fixture-cookie" },
    });
    await app.close();

    expect(response.statusCode).toBe(500);
    const records = capture.records();
    expect(records.map((record) => record.event)).toEqual([
      "request.start",
      "request.error",
      "request.complete",
    ]);
    expect(records.find((record) => record.event === "request.error")).toMatchObject({
      method: "GET",
      route: "/explode/:id",
      statusCode: 500,
      durationMs: 5,
      errorClass: "Error",
    });
    expect(records.find((record) => record.event === "request.complete")).toMatchObject({
      route: "/explode/:id",
      statusCode: 500,
      durationMs: 5,
    });
    const output = capture.chunks.join("");
    for (const marker of [
      "fixture-user",
      "fixture-pass",
      "private?",
      "fixture-error-token",
      "fixture-bearer-token",
      "private-customer-id",
      "fixture-query-session",
      "fixture-cookie",
    ]) {
      expect(output).not.toContain(marker);
    }
  });

  it("logs a refused request at info and keeps it out of the persisted log", async () => {
    const persist = vi.fn(async () => {});
    const appLogger = new AppLogger({ persist });
    const lines: string[] = [];
    const consoleStream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
    const records = () =>
      lines
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const logger = pino(
      createSafePinoOptions("info"),
      pino.multistream([{ stream: consoleStream }, { stream: appLogger.createPinoStream() }]),
    );
    const app = Fastify(controlledRequestLoggingOptions(logger));
    registerControlledRequestLogging(app, { now: () => 1 });
    app.setErrorHandler(uniformErrorHandler);
    app.get("/api/saved/lists", async () => {
      throw httpError(401, "Authentication required");
    });
    app.get("/api/explode", async () => {
      throw new Error("boom");
    });
    await app.ready();

    const anonymous = await app.inject({ method: "GET", url: "/api/saved/lists" });
    await appLogger.flushPersisted();

    expect(anonymous.statusCode).toBe(401);
    const rejected = records().find((record) => record.event === "request.rejected");
    expect(rejected).toMatchObject({ level: 30, statusCode: 401, route: "/api/saved/lists" });
    expect(records().some((record) => record.event === "request.error")).toBe(false);
    expect(persist).not.toHaveBeenCalled();

    const failed = await app.inject({ method: "GET", url: "/api/explode" });
    await appLogger.flushPersisted();

    expect(failed.statusCode).toBe(500);
    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", message: "Request failed" }),
    );
    await app.close();
  });

  it("logs a handler failing after the client hung up as aborted, not as a server error", async () => {
    const capture = captureLogger();
    const app = Fastify(controlledRequestLoggingOptions(capture.logger));
    registerControlledRequestLogging(app, { now: () => 1 });
    app.setErrorHandler(uniformErrorHandler);
    let failed!: () => void;
    const handlerFailed = new Promise<void>((resolve) => {
      failed = resolve;
    });
    app.get("/search", async (_request, reply) => {
      await new Promise((resolve) => reply.raw.once("close", resolve));
      setImmediate(failed);
      throw new DOMException("This operation was aborted", "AbortError");
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;

    const request = httpGet(`http://127.0.0.1:${port}/search`);
    request.on("error", () => {});
    request.on("socket", (socket) =>
      socket.on("connect", () => setTimeout(() => request.destroy(), 20)),
    );
    await handlerFailed;
    await app.close();

    const records = capture.records().filter((record) => record.event);
    expect(records.map((record) => record.event)).toEqual(["request.start", "request.aborted"]);
    expect(records[1]).toMatchObject({ level: 30, route: "/search" });
    expect(records[1]).not.toHaveProperty("statusCode");
  });

  it("uses an unmatched sentinel rather than a raw not-found URL", async () => {
    const capture = captureLogger();
    const app = Fastify(controlledRequestLoggingOptions(capture.logger));
    registerControlledRequestLogging(app, { now: () => 1 });
    await app.ready();

    await app.inject({ url: "/missing/private-value?token=fixture-query-token" });
    await app.close();

    expect(capture.records().find((record) => record.event === "request.complete")).toMatchObject({
      route: "unmatched",
      statusCode: 404,
    });
    expect(capture.chunks.join("")).not.toMatch(/private-value|fixture-query-token/);
  });
});

describe("registerBodyReadDeadline", () => {
  const DEADLINE_MS = 150;
  const headers = (path: string) =>
    `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n`;

  async function listening(ms = DEADLINE_MS) {
    const app = Fastify();
    registerBodyReadDeadline(app, { ms });
    app.post("/limited", { bodyLimit: 10 }, async () => ({ ok: true }));
    app.post("/stalled", async () => ({ ok: true }));
    // Outlast the deadline without a body to read, as an administrator
    // operation waiting on a job or a log stream does.
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    app.route({
      method: ["GET", "POST", "DELETE"],
      url: "/slow",
      handler: async () => {
        await pause(DEADLINE_MS * 3);
        return { done: true };
      },
    });
    app.get("/stream", async (_request, reply) => {
      reply.raw.writeHead(200, { "content-type": "text/event-stream" });
      for (let tick = 0; tick < 3; tick += 1) {
        reply.raw.write(`data: ${tick}\n\n`);
        await pause(DEADLINE_MS);
      }
      reply.raw.end("data: done\n\n");
      return reply;
    });
    // A guard that rejects in onRequest, before any body is read.
    app.post(
      "/private",
      {
        onRequest: async (_request, reply) =>
          reply.code(401).send({ error: "Authentication required" }),
      },
      async () => ({ ok: true }),
    );
    await app.listen({ port: 0, host: "127.0.0.1" });
    return { app, port: (app.server.address() as AddressInfo).port };
  }

  /** Sends request headers and the first bytes of a body, then stalls. */
  function stall(port: number, path: string) {
    const socket = connect(port, "127.0.0.1");
    const closedAt = new Promise<number>((resolve) => {
      const startedAt = Date.now();
      socket.on("close", () => resolve(Date.now() - startedAt));
      socket.on("error", () => {});
    });
    socket.write(`${headers(path)}{"a":`);
    return { socket, closedAt };
  }

  it("closes the socket of a request whose body does not arrive in time", async () => {
    const { app, port } = await listening();
    try {
      const { closedAt } = stall(port, "/stalled");
      const elapsed = await closedAt;
      expect(elapsed).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
      expect(elapsed).toBeLessThan(DEADLINE_MS + 1500);
    } finally {
      await app.close();
    }
  });

  it("does not disturb a request whose body arrives in time", async () => {
    const { app, port } = await listening();
    try {
      const post = () =>
        fetch(`http://127.0.0.1:${port}/stalled`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ a: 1 }),
        });
      expect((await post()).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, DEADLINE_MS * 2));
      expect((await post()).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["a no-body POST", "POST", "/slow"],
    ["a no-body DELETE", "DELETE", "/slow"],
    ["a slow GET", "GET", "/slow"],
    ["a streaming GET", "GET", "/stream"],
  ])("does not cut %s that outlasts the deadline", async (_name, method, path) => {
    const { app, port } = await listening();
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("done");
    } finally {
      await app.close();
    }
  });

  it("closes a stalled body after the request was rejected before it was read", async () => {
    const { app, port } = await listening();
    try {
      const socket = connect(port, "127.0.0.1");
      let answer = "";
      const closedAt = new Promise<number>((resolve) => {
        const startedAt = Date.now();
        socket.on("data", (chunk) => {
          answer += chunk;
        });
        socket.on("close", () => resolve(Date.now() - startedAt));
        socket.on("error", () => {});
      });
      socket.write(`${headers("/private")}{"a":`);

      const elapsed = await closedAt;

      expect(answer).toContain("401 Unauthorized");
      expect(elapsed).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
      expect(elapsed).toBeLessThan(DEADLINE_MS + 1500);
    } finally {
      await app.close();
    }
  });

  describe("when the connection goes away before the deadline", () => {
    // A deadline far past the test, so a timer that is gone within a moment was
    // stopped by the disconnect and not by expiring.
    const LONG_DEADLINE_MS = 29_999;
    const armed: unknown[] = [];
    const cleared = new Set<unknown>();

    beforeEach(() => {
      armed.length = 0;
      cleared.clear();
      const realSetTimeout = globalThis.setTimeout;
      const realClearTimeout = globalThis.clearTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: () => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = realSetTimeout(callback, ms, ...args);
        if (ms === LONG_DEADLINE_MS) armed.push(handle);
        return handle;
      }) as typeof setTimeout);
      vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle: never) => {
        cleared.add(handle);
        realClearTimeout(handle);
      }) as typeof clearTimeout);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function clearedWithin(ms: number): Promise<boolean> {
      for (let waited = 0; waited < ms; waited += 20) {
        if (armed.length > 0 && armed.every((handle) => cleared.has(handle))) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return false;
    }

    it("clears the timer of a request rejected with 401 while its body was arriving", async () => {
      const { app, port } = await listening(LONG_DEADLINE_MS);
      try {
        const socket = connect(port, "127.0.0.1");
        let answered: () => void = () => {};
        const answer = new Promise<void>((resolve) => {
          answered = resolve;
        });
        socket.on("data", () => answered());
        socket.on("error", () => {});
        socket.write(`${headers("/private")}{"a":`);
        await answer;
        expect(armed).toHaveLength(1);

        socket.destroy();

        expect(await clearedWithin(2000)).toBe(true);
      } finally {
        await app.close();
      }
    });

    it("clears the timer of a request rejected with 413 while its body was arriving", async () => {
      const { app, port } = await listening(LONG_DEADLINE_MS);
      try {
        const socket = connect(port, "127.0.0.1");
        let received = "";
        const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
        socket.on("data", (chunk) => {
          received += chunk;
        });
        socket.on("error", () => {});
        socket.write(`${headers("/limited")}{"a":`);
        await closed;

        expect(received).toContain("413");
        expect(armed).toHaveLength(1);
        expect(await clearedWithin(2000)).toBe(true);
      } finally {
        await app.close();
      }
    });

    it("clears the timer of a request that stalls without an answer when the client leaves", async () => {
      const { app, port } = await listening(LONG_DEADLINE_MS);
      try {
        const socket = connect(port, "127.0.0.1");
        socket.on("error", () => {});
        socket.write(`${headers("/stalled")}{"a":`);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(armed).toHaveLength(1);

        socket.destroy();

        expect(await clearedWithin(2000)).toBe(true);
      } finally {
        await app.close();
      }
    });
  });

  it("serves a body that trickles in but finishes before the deadline", async () => {
    const { app, port } = await listening();
    try {
      const socket = connect(port, "127.0.0.1");
      let answer = "";
      const answered = new Promise<void>((resolve) => {
        socket.on("data", (chunk) => {
          answer += chunk;
          if (answer.includes("\r\n\r\n")) resolve();
        });
        socket.on("error", () => {});
      });
      const body = JSON.stringify({ a: 1 });
      socket.write(
        `POST /stalled HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 3)}`,
      );
      await new Promise((resolve) => setTimeout(resolve, DEADLINE_MS / 2));
      socket.write(body.slice(3));
      await answered;
      expect(answer).toContain("200 OK");
      socket.destroy();
    } finally {
      await app.close();
    }
  });
});
