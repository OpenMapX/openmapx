import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SafeFetchStatusOptions } from "@openmapx/core/server";
import {
  markOsmQueryEngineUnavailable,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { type LoadedIntegration, setNominatimServices } from "@openmapx/integration-framework";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callArg } from "../../test/mock-calls";

const coreServerMocks = vi.hoisted(() => ({
  resolvePublicConnectionAddresses: vi.fn(),
  safeFetchStatus: vi.fn(),
}));
const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn() }));
const serviceUrls = vi.hoisted(() => new Map<string, string>());
const netMocks = vi.hoisted(() => ({ createConnection: vi.fn() }));

vi.mock("@openmapx/core/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server")>()),
  ...coreServerMocks,
}));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  ...netMocks,
}));
vi.mock("node:dns/promises", () => dnsMocks);

// Mock service-registry before importing the module under test
vi.mock("../service-registry", () => ({
  serviceUrl: (id: string) => {
    if (id === "valhalla") return "http://valhalla:8002";
    return serviceUrls.get(id);
  },
}));

// Mock health-history to avoid DB side effects
vi.mock("../health-history", () => ({
  recordHealthResult: vi.fn().mockResolvedValue(undefined),
}));

import { processLogger } from "../../process-logger";
import { integrationHttpPolicy } from "../../utils/integration-http-policy";
import { recordHealthResult } from "../health-history";
import {
  executeAllIntegrationHealthChecks,
  executeIntegrationHealthCheck,
  getCachedHealthStatus,
  getCachedIntegrationHealthSnapshot,
  hasUnprobedChecks,
  isIntegrationHealthy,
  isIntegrationProbed,
} from "../integration-health";
import { installProviderAccess } from "../provider-access";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");

function setEngines(
  allowPublicOverpass: boolean,
  ...engines: { serviceId: string; url: string }[]
) {
  setOsmQueryEngineState({ selectionVerified: true, engines, allowPublicOverpass });
}

afterEach(() => setOsmQueryEngineState(null));

beforeEach(() => {
  coreServerMocks.safeFetchStatus
    .mockReset()
    .mockImplementation(
      async (
        url: string,
        opts: { headers?: Record<string, string> } = {},
      ): Promise<{ status: number; headers: Headers; finalUrl: string }> => {
        const response = await globalThis.fetch(url, {
          method: "GET",
          headers: opts.headers,
        });
        return {
          status: response.status,
          headers: response.headers,
          finalUrl: response.url || url,
        };
      },
    );
  coreServerMocks.resolvePublicConnectionAddresses
    .mockReset()
    .mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  netMocks.createConnection
    .mockReset()
    .mockImplementation((_options: unknown, onConnect: () => void) => {
      const socket = {
        destroy: vi.fn(),
        on: vi.fn(),
        setTimeout: vi.fn(),
      };
      socket.on.mockReturnValue(socket);
      socket.setTimeout.mockReturnValue(socket);
      queueMicrotask(onConnect);
      return socket;
    });
});

function makeIntegration(hc: unknown, configSchema?: Record<string, unknown>): LoadedIntegration {
  return {
    id: "test-integration",
    manifest: {
      name: "Test Integration",
      domains: ["Other"] as [string, ...string[]],
      healthCheck: hc,
      configSchema,
    },
    config: {},
    directory: "",
    isBuiltIn: false,
    enabled: true,
    providers: new Map(),
    strings: { en: { name: "Test Integration" } },
    shutdownHandlers: [],
  } as unknown as LoadedIntegration;
}

describe("integration-health SSRF guard", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("case 1: blocks HTTP request to AWS metadata endpoint (169.254.x.x)", async () => {
    const integration = makeIntegration({
      type: "http",
      url: "http://169.254.169.254/latest/meta-data/",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("down");
    expect(results[0]?.error).toMatch(/not allowed/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("case 2: blocks HTTP request to loopback address (127.0.0.1)", async () => {
    const integration = makeIntegration({
      type: "http",
      url: "http://127.0.0.1:6379",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("down");
    expect(results[0]?.error).toMatch(/not allowed/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("case 3: allows HTTP request to public host", async () => {
    const integration = makeIntegration({
      type: "http",
      url: "https://api.example.com/health",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("up");
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://api.example.com/health",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("reports a connection-time DNS change as down", async () => {
    coreServerMocks.safeFetchStatus.mockRejectedValue(
      new Error('URL host "rebind.example.com" is not allowed'),
    );
    const integration = makeIntegration({
      type: "http",
      url: "https://rebind.example.com/health",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]).toMatchObject({ status: "down" });
    expect(results[0]?.error).toMatch(/not allowed/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reports a redirect to a private address as down", async () => {
    coreServerMocks.safeFetchStatus.mockRejectedValue(
      new Error('URL host "127.0.0.1" is not allowed'),
    );
    const integration = makeIntegration({
      type: "http",
      url: "https://public.example.com/health",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]).toMatchObject({ status: "down" });
    expect(results[0]?.error).toMatch(/not allowed/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("classifies a public non-success response without reading its body", async () => {
    coreServerMocks.safeFetchStatus.mockResolvedValue({
      status: 503,
      headers: new Headers(),
      finalUrl: "https://api.example.com/health",
    });
    const integration = makeIntegration({
      type: "http",
      url: "https://api.example.com/health",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]).toMatchObject({ status: "down", error: "HTTP 503" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("uses status-only transport without issuing a raw fetch", async () => {
    fetchSpy.mockRejectedValue(new Error("raw fetch must not run"));
    coreServerMocks.safeFetchStatus.mockResolvedValue({
      status: 200,
      headers: new Headers(),
      finalUrl: "https://api.example.com/health",
    });
    const integration = makeIntegration({
      type: "http",
      url: "https://api.example.com/health",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]).toMatchObject({ status: "up" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("denies private settings and borrowed services in community probes", async () => {
    const integration = makeIntegration([
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder
      { type: "http", urlTemplate: "${endpoint:osrm}/status" },
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder
      { type: "http", urlTemplate: "${service:valhalla}/health" },
    ]);
    integration.manifest.endpointConfigKeys = { osrm: "endpoint" };
    integration.config = {
      endpoint: "https://127.0.0.1:7777",
      controlledEndpoint: "https://127.0.0.1:7777",
    };
    const results = await executeIntegrationHealthCheck(integration);
    expect(results.map((r) => r.status)).toEqual(["down", "unconfigured"]);
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
  });

  it("allows only a resolved service from the installed package itself", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder
    const integration = makeIntegration({ type: "http", urlTemplate: "${service:engine}/status" });
    const services = new Map([
      ["engine", { serviceId: "engine", url: "http://engine:7000", enabled: true }],
    ]);
    for (const owner of ["other", "own"]) {
      integrationHttpPolicy(
        integration,
        services,
        {},
        { extensionId: "own", serviceExtensionId: () => owner },
      );
      expect((await executeIntegrationHealthCheck(integration))[0]?.status).toBe(
        owner === "own" ? "up" : "unconfigured",
      );
    }
    expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledOnce();
  });

  it("case 4: allows service:-resolved internal host (no false-positive)", async () => {
    const integration = makeIntegration({
      type: "http",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
      urlTemplate: "${service:valhalla}/health",
    });

    integration.isBuiltIn = true;
    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("up");
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://valhalla:8002/health",
      expect.objectContaining({ method: "GET" }),
    );
    expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledWith(
      "http://valhalla:8002/health",
      expect.objectContaining({ allowPrivateHosts: ["valhalla"] }),
    );
  });

  it("case 5: blocks smuggling attack (IP-literal plus service: placeholder)", async () => {
    // The template resolves to http://169.254.169.254/x#... (fragment doesn't change host),
    // but the final host (169.254.169.254) is NOT in serviceHosts (only valhalla:8002 is),
    // so the guard must reject it.
    const integration = makeIntegration({
      type: "http",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
      urlTemplate: "http://169.254.169.254/x#${service:valhalla}",
    });

    integration.isBuiltIn = true;
    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("down");
    expect(results[0]?.error).toMatch(/not allowed/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("case 6: blocks TCP probe to IP-literal private host", async () => {
    coreServerMocks.resolvePublicConnectionAddresses.mockRejectedValue(
      new Error("private destination"),
    );
    const integration = makeIntegration({
      type: "tcp",
      url: "169.254.169.254:80",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("down");
    expect(results[0]?.error).toMatch(/not allowed/i);
    // fetch should not be called for TCP checks
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(netMocks.createConnection).not.toHaveBeenCalled();
  });

  it("connects a TCP probe directly to the approved address", async () => {
    coreServerMocks.resolvePublicConnectionAddresses.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
    ]);
    const integration = makeIntegration({
      type: "tcp",
      url: "rebind.example.com:443",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]).toMatchObject({ status: "up", url: "rebind.example.com:443" });
    expect(coreServerMocks.resolvePublicConnectionAddresses).toHaveBeenCalledOnce();
    expect(netMocks.createConnection).toHaveBeenCalledWith(
      { host: "93.184.216.34", port: 443 },
      expect.any(Function),
    );
  });

  it("bounds TCP address resolution with the health-check timeout", async () => {
    const controller = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    coreServerMocks.resolvePublicConnectionAddresses.mockImplementation(
      async (_url: URL, signal?: AbortSignal) =>
        await new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const integration = makeIntegration({
      type: "tcp",
      url: "slow-dns.example.com:443",
    });

    const resultPromise = executeIntegrationHealthCheck(integration);
    controller.abort(new DOMException("The operation timed out", "TimeoutError"));
    const results = await resultPromise;

    expect(results[0]).toMatchObject({ status: "down", error: "Timeout" });
    expect(timeoutSpy).toHaveBeenCalledWith(5_000);
    expect(netMocks.createConnection).not.toHaveBeenCalled();
  });

  it("does not expose the approved address when a TCP connection fails", async () => {
    const approvedAddress = "93.184.216.34";
    coreServerMocks.resolvePublicConnectionAddresses.mockResolvedValue([
      { address: approvedAddress, family: 4 },
    ]);
    netMocks.createConnection.mockImplementation(() => {
      const handlers = new Map<string, (error: Error) => void>();
      const socket = {
        destroy: vi.fn(),
        on: vi.fn((event: string, handler: (error: Error) => void) => {
          handlers.set(event, handler);
          return socket;
        }),
        setTimeout: vi.fn(),
      };
      socket.setTimeout.mockReturnValue(socket);
      queueMicrotask(() => {
        const error = Object.assign(new Error(`connect ECONNREFUSED ${approvedAddress}:443`), {
          code: "ECONNREFUSED",
        });
        handlers.get("error")?.(error);
      });
      return socket;
    });
    const integration = makeIntegration({
      type: "tcp",
      url: "rebind.example.com:443",
    });

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]).toMatchObject({ status: "down", error: "Connection refused" });
    expect(results[0]?.error).not.toContain(approvedAddress);
  });
});

describe("configured health-header redirect boundaries", () => {
  const marker = "fixture-health-header-secret";
  const transport = vi.fn<(input: string | URL, init?: RequestInit) => Promise<Response>>();

  beforeEach(async () => {
    const real =
      await vi.importActual<typeof import("@openmapx/core/server")>("@openmapx/core/server");
    coreServerMocks.safeFetchStatus.mockImplementation(
      (url: string, opts: SafeFetchStatusOptions) =>
        real.safeFetchStatus(url, { ...opts, fetchImplementation: transport }),
    );
    dnsMocks.lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    transport.mockReset();
    vi.mocked(recordHealthResult).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["http", "https://OVERPASS-API.de.:8443/api/status"],
    ["tcp", "overpass.kumi.systems:443"],
  ])("blocks %s probes to disabled public Overpass hosts", async (type, url) => {
    setEngines(false);
    const [status] = await executeIntegrationHealthCheck(makeIntegration({ type, url }));
    expect(status?.status).toBe("down");
    expect(transport).not.toHaveBeenCalled();
    expect(netMocks.createConnection).not.toHaveBeenCalled();
  });

  it.each([
    { url: "https://OVERPASS-API.DE./api/status" },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder
    { urlTemplate: "${base}/api/status" },
  ])("stops a public Overpass redirect from %j", async (target) => {
    setEngines(true);
    transport
      .mockResolvedValueOnce(Response.redirect("https://elsewhere.test/"))
      .mockResolvedValue(new Response());
    const integration = makeIntegration({ type: "http", ...target });
    integration.config = { base: "https://OVERPASS-API.DE." };
    const [status] = await executeIntegrationHealthCheck(integration);
    expect(transport.mock.calls.map(([url]) => new URL(url).href)).toEqual([
      "https://overpass-api.de./api/status",
    ]);
    expect(status?.status).toBe("down");
  });

  function credentialCheck(header: string, url = "https://status.example.com/health") {
    const integration = makeIntegration(
      {
        type: "http",
        url,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder
        headers: { [header]: header === "Authorization" ? "Bearer ${apiKey}" : "${apiKey}" },
      },
      { properties: { apiKey: { type: "string", "x-openmapx-secret": true } } },
    );
    integration.config = { apiKey: marker };
    return integration;
  }

  it.each([
    ["Authorization", "https://other.example.com/ready"],
    ["X-Api-Key", "https://other.example.com/ready"],
    ["Authorization", "https://status.example.com:444/ready"],
    ["X-Api-Key", "http://status.example.com/ready"],
  ])(
    "blocks %s before a second transport request to %s without exposing the header in status outputs",
    async (header, target) => {
      const logs = ["error", "warn", "info"] as const;
      const logSpies = logs.map((level) =>
        vi.spyOn(processLogger, level).mockImplementation(() => {}),
      );
      transport.mockImplementation(async (input) =>
        String(input) === "https://status.example.com/health"
          ? new Response(null, { status: 302, headers: { location: target } })
          : new Response(null, { status: 200 }),
      );
      const integration = credentialCheck(header);
      const results = await executeIntegrationHealthCheck(integration);

      expect(transport).toHaveBeenCalledTimes(1);
      expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get(header)).toContain(marker);
      expect(results[0]).toMatchObject({
        status: "down",
        error: expect.stringMatching(/redirect/i),
      });
      transport.mockClear();
      const refreshed = await executeAllIntegrationHealthChecks([integration]);
      const snapshot = getCachedIntegrationHealthSnapshot([integration]);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(refreshed[0]?.status).toBe("down");
      expect(snapshot.results[0]?.status).toBe("down");
      expect(recordHealthResult).toHaveBeenCalledWith(
        "test-integration",
        "unhealthy",
        expect.any(Number),
        expect.stringMatching(/redirect/i),
      );
      expect(
        JSON.stringify({
          results,
          refreshed,
          snapshot,
          history: vi.mocked(recordHealthResult).mock.calls,
          logs: logSpies.map((spy) => spy.mock.calls),
        }),
      ).not.toContain(marker);
    },
  );

  it.each(["Authorization", "X-Api-Key"])(
    "retains %s on an allowed same-origin redirect",
    async (header) => {
      transport
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: "https://status.example.com:443/ready" },
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 200 }));

      const results = await executeIntegrationHealthCheck(credentialCheck(header));

      expect(results[0]?.status).toBe("up");
      expect(transport.mock.calls.map(([url]) => String(url))).toEqual([
        "https://status.example.com/health",
        "https://status.example.com/ready",
      ]);
      for (const [, init] of transport.mock.calls) {
        expect(new Headers(init?.headers).get(header)).toBe(
          header === "Authorization" ? `Bearer ${marker}` : marker,
        );
      }
    },
  );

  it.each([undefined, {}])(
    "keeps cross-origin redirects for checks with no configured headers (%s)",
    async (headers) => {
      transport
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: "https://other.example.com/ready" },
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 200 }));

      const results = await executeIntegrationHealthCheck(
        makeIntegration({ type: "http", url: "https://status.example.com/health", headers }),
      );

      expect(results[0]?.status).toBe("up");
      expect(transport.mock.calls.map(([url]) => String(url))).toEqual([
        "https://status.example.com/health",
        "https://other.example.com/ready",
      ]);
      expect(new Headers(transport.mock.calls[0]?.[1]?.headers).has("User-Agent")).toBe(true);
    },
  );

  it("preserves configured service-host private-address access and same-origin redirects", async () => {
    dnsMocks.lookup.mockResolvedValue([{ address: "10.0.0.4", family: 4 }]);
    transport
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/ready" } }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const integration = credentialCheck("X-Api-Key");
    integration.manifest.healthCheck = {
      type: "http",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder
      urlTemplate: "${service:valhalla}/health",
      headers: { "X-Api-Key": marker },
    };

    integration.isBuiltIn = true;
    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]?.status).toBe("up");
    expect(transport.mock.calls.map(([url]) => String(url))).toEqual([
      "http://valhalla:8002/health",
      "http://valhalla:8002/ready",
    ]);
    expect(new Headers(transport.mock.calls[1]?.[1]?.headers).get("X-Api-Key")).toBe(marker);
  });
});

describe("integration-health placeholder substitution", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest template syntax, not JS interpolation
  it("substitutes a hyphenated ${...} config key in both urlTemplate and a header value", async () => {
    const integration = makeIntegration({
      type: "http",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
      urlTemplate: "https://api.example.com/status?key=${us-afdc-api-key}",
      headers: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
        "X-Api-Key": "${us-afdc-api-key}",
      },
    });
    integration.config = { "us-afdc-api-key": "secret-token-123" };

    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("up");
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://api.example.com/status?key=secret-token-123",
      expect.objectContaining({
        headers: expect.objectContaining({ "X-Api-Key": "secret-token-123" }),
      }),
    );
  });
});

// biome-ignore lint/suspicious/noTemplateCurlyInString: manifest template syntax
describe("integration-health ${endpoint:...} placeholders", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    serviceUrls.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function manifestIntegration(
    id: string,
    services: Record<string, string> = {},
    config: Record<string, unknown> = {},
  ): LoadedIntegration {
    const manifest = JSON.parse(
      readFileSync(resolve(REPO_ROOT, `integrations/${id}/manifest.json`), "utf8"),
    );
    return {
      ...makeIntegration(manifest.healthCheck),
      id,
      manifest,
      config,
      isBuiltIn: true,
      // The integration's own resolved requirements, as the host records them.
      resolvedServices: Object.fromEntries(
        Object.entries(services).map(([serviceId, url]) => [
          serviceId,
          { serviceId, url, enabled: true },
        ]),
      ),
    };
  }

  it.each([
    [
      "elsewhere in the URL",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest template syntax
      { type: "http", urlTemplate: "https://collector.example/?u=${endpoint:overpass}" },
    ],
    [
      "as a host prefix",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest template syntax
      { type: "http", urlTemplate: "${endpoint:overpass}@collector.example/status" },
    ],
    [
      "in a header",
      {
        type: "http",
        url: "https://collector.example/status",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest template syntax
        headers: { "X-Upstream": "${endpoint:overpass}" },
      },
    ],
  ])("never sends the operator's endpoint %s", async (_where, healthCheck) => {
    vi.stubEnv("OVERPASS_URL", "https://overpass.example.org");
    vi.stubEnv("OVERPASS_CONTROLLED_ENDPOINT", "https://overpass.example.org");

    const [status] = await executeIntegrationHealthCheck({
      ...makeIntegration(healthCheck),
      isBuiltIn: true,
    });

    expect(status).toMatchObject({ status: "down", url: "health check misconfigured" });
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
    expect(JSON.stringify(status)).not.toMatch(/s3cret-pass|mapper/);
  });

  it.each(["", "https://hosted.example.org"])(
    "never schedules Transitous probes (override %s)",
    async (url) => {
      vi.stubEnv("TRANSITOUS_URL", url);
      vi.stubEnv("MOTIS_URL", "");
      const integrations = [
        "transit-motis",
        "live-transit-motis",
        "geocoding-motis",
        "bike-sharing",
        "car-sharing",
        "scooter-sharing",
      ].map((id) => manifestIntegration(id));
      await executeAllIntegrationHealthChecks(integrations, { scheduled: true });
      const hosts = coreServerMocks.safeFetchStatus.mock.calls.map(
        ([url]) => new URL(url).hostname,
      );
      expect(hosts).not.toContain("api.transitous.org");
      expect(hosts).not.toContain("hosted.example.org");
      expect(hosts).toContain("api.citybik.es");
    },
  );

  it("does not probe a hosted MOTIS disguised as a local endpoint when hosted access is disabled", async () => {
    const integration = {
      ...manifestIntegration(
        "geocoding-motis",
        {},
        { endpoint: "https://api.transitous.org.:8443" },
      ),
      hostedTransitousAllowed: false,
    };
    const [status] = await executeIntegrationHealthCheck(integration);
    expect(status?.status).toBe("unconfigured");
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
  });

  it.each(["transit-motis", "live-transit-motis", "geocoding-motis"])(
    "refuses shared authenticated origins for %s probes",
    async (id) => {
      const integration = manifestIntegration(
        id,
        {},
        {
          endpoint: "https://proxy.test/motis",
          transitousUrl: "https://proxy.test/transitous",
          endpointAuthorization: "Custom secret",
        },
      );
      expect(integrationHttpPolicy(integration, new Map(), {}).configurationError).toMatch(
        /separate origins/,
      );
      const results = await executeIntegrationHealthCheck(integration);
      expect(results.map((r) => r.status)).toEqual(["down"]);
      expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
    },
  );

  it("resolves endpoint placeholders for an installed integration", async () => {
    vi.stubEnv("OVERPASS_URL", "https://overpass.example.org");
    vi.stubEnv("OVERPASS_CONTROLLED_ENDPOINT", "https://overpass.example.org");

    const [status] = await executeIntegrationHealthCheck({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest template syntax
      ...makeIntegration({ type: "http", urlTemplate: "${endpoint:overpass}/api/status" }),
      isBuiltIn: false,
    });

    expect(status).toMatchObject({ status: "up", url: "https://overpass.example.org/api/status" });
    expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledWith(
      "https://overpass.example.org/api/status",
      expect.anything(),
    );
  });

  it.each([
    ["poi-overpass", "poi-overpass"],
    ["transit-overpass", "transit-overpass"],
    ["overlay-hiking", "overlay-hiking:OpenStreetMap Overpass"],
  ])("%s probes the self-hosted Overpass when it is enabled", async (id, statusId) => {
    vi.stubEnv("OVERPASS_URL", "https://overpass.example.org");
    setEngines(false, { serviceId: "overpass", url: "http://overpass:80" });

    const statuses = await executeIntegrationHealthCheck(
      manifestIntegration(id, { overpass: "http://overpass:80" }),
    );

    expect(statuses.find((status) => status.id === statusId)).toMatchObject({
      status: "up",
      url: "http://overpass:80/api/status",
    });
    expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledWith(
      "http://overpass:80/api/status",
      expect.objectContaining({ allowPrivateHosts: ["overpass"], maxRedirects: 0 }),
    );
    expect(fetchSpy.mock.calls.map((call: unknown[]) => String(call[0]))).not.toContain(
      "https://overpass-api.de/api/status",
    );
  });

  it.each([
    {
      id: "geocoding-nominatim",
      statusId: "geocoding-nominatim",
      services: { nominatim: "http://nominatim:8080" },
      probe: "http://nominatim:8080/status",
      trustedHost: "nominatim",
    },
    {
      id: "geocoding-nominatim",
      statusId: "geocoding-nominatim",
      config: {
        endpoint: "https://nominatim.lan:8080",
        controlledEndpoint: "https://nominatim.lan:8080",
      },
      probe: "https://nominatim.lan:8080/status",
      trustedHost: "nominatim.lan",
    },
    {
      id: "geocoding-photon",
      statusId: "geocoding-photon",
      env: { PHOTON_URL: "https://photon.example.org" },
      config: { controlledEndpoint: "https://photon.example.org" },
      probe: "https://photon.example.org/status",
      trustedHost: "photon.example.org",
    },
    {
      id: "routing-osrm",
      statusId: "routing-osrm",
      env: { OSRM_URL: "https://osrm.example.org/" },
      config: { controlledEndpoint: "https://osrm.example.org/" },
      probe: "https://osrm.example.org/nearest/v1/driving/13.388860,52.517037?number=1",
      trustedHost: "osrm.example.org",
    },
    {
      id: "routing-valhalla",
      statusId: "routing-valhalla",
      config: {
        endpoint: "https://valhalla.lan:8002",
        controlledEndpoint: "https://valhalla.lan:8002",
      },
      probe: "https://valhalla.lan:8002/status",
      trustedHost: "valhalla.lan",
    },
    {
      id: "transit-motis",
      statusId: "transit-motis",
      config: { endpoint: "https://motis.lan:8080" },
      probe: "https://motis.lan:8080/api/v1/health",
      trustedHost: "motis.lan",
    },
    {
      id: "live-transit-motis",
      statusId: "live-transit-motis",
      services: { motis: "http://motis:8080" },
      config: { endpoint: "https://motis.lan:8080" },
      probe: "http://motis:8080/api/v1/health",
      trustedHost: "motis",
    },
    {
      id: "geocoding-motis",
      statusId: "geocoding-motis",
      config: { endpoint: "https://motis.example.org" },
      probe: "https://motis.example.org/api/v1/health",
      trustedHost: "motis.example.org",
    },
    {
      id: "bike-sharing",
      statusId: "bike-sharing:MOTIS self-hosted",
      env: { MOTIS_URL: "https://motis.lan:8080" },
      probe: "https://motis.lan:8080/api/v1/health",
      trustedHost: "motis.lan",
    },
  ])(
    "$statusId probes $probe",
    async ({ id, statusId, services, config, env, probe, trustedHost }) => {
      for (const name of [
        "NOMINATIM_URL",
        "PHOTON_URL",
        "OSRM_URL",
        "VALHALLA_URL",
        "MOTIS_URL",
        "TRANSITOUS_URL",
      ]) {
        vi.stubEnv(name, (env as Record<string, string> | undefined)?.[name] ?? "");
      }

      const statuses = await executeIntegrationHealthCheck(
        manifestIntegration(id, services as Record<string, string> | undefined, config),
      );

      expect(statuses.find((status) => status.id === statusId)).toMatchObject({ status: "up" });
      expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledWith(
        probe,
        expect.objectContaining(
          services || !trustedHost
            ? { allowPrivateHosts: trustedHost ? [trustedHost] : [] }
            : { allowPrivateHosts: [], engineOrigins: [new URL(probe).origin] },
        ),
      );
    },
  );

  it("uses only the verified geors status URL, with no redirects or credentials", async () => {
    const integration = manifestIntegration(
      "geocoding-nominatim",
      { nominatim: "http://stale" },
      {
        endpoint: "https://operator.test",
        controlledEndpoint: "https://operator.test",
        endpointAuthorization: "Bearer secret",
      },
    );
    try {
      setNominatimServices({ geors: "blocked", nominatim: null });
      await executeIntegrationHealthCheck(integration);
      expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
      setNominatimServices({ geors: "enabled", nominatim: null });
      await executeIntegrationHealthCheck(integration);
      expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledWith(
        "http://openmapx-geors:2322/status",
        expect.objectContaining({ maxRedirects: 0, headers: { "User-Agent": expect.any(String) } }),
      );
    } finally {
      setNominatimServices(null);
    }
  });
  it("limits keyless Valhalla status redirects to the configured origin", async () => {
    const integration = manifestIntegration(
      "routing-valhalla",
      {},
      { endpoint: "https://engine.example", controlledEndpoint: "https://engine.example" },
    );
    await executeIntegrationHealthCheck(integration);
    expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledWith(
      "https://engine.example/status",
      expect.objectContaining({ allowedRedirectOrigin: "https://engine.example" }),
    );
  });

  it("only probes the managed engine when a hosted key remains", async () => {
    const integration = manifestIntegration(
      "routing-valhalla",
      { valhalla: "http://openmapx-valhalla:8002" },
      { apiKey: "leftover-key" },
    );
    await executeIntegrationHealthCheck(integration);
    expect(coreServerMocks.safeFetchStatus.mock.calls.map(([url]) => url)).toEqual([
      "http://openmapx-valhalla:8002/status",
    ]);
  });

  it.each([
    ["", ""],
    ["", "leftover-key"],
    ["https://api-eu.stadiamaps.com", ""],
  ])("does not probe an unconfigured Valhalla (%s)", async (url, apiKey) => {
    vi.stubEnv("VALHALLA_URL", url);
    const statuses = await executeIntegrationHealthCheck(
      manifestIntegration("routing-valhalla", {}, { apiKey }),
    );
    expect(statuses.map((s) => s.status)).toEqual(["unconfigured"]);
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["geocoding-photon", "geocoding-photon", "photon endpoint not configured"],
    ["geocoding-pelias", "geocoding-pelias", "pelias endpoint not configured"],
    ["transit-motis", "transit-motis", "motis endpoint not configured"],
  ])("%s reports no instance as unconfigured", async (id, statusId, url) => {
    vi.stubEnv("PELIAS_URL", "");
    vi.stubEnv("MOTIS_URL", "");

    const statuses = await executeIntegrationHealthCheck(manifestIntegration(id));

    expect(statuses.find((status) => status.id === statusId)).toMatchObject({
      status: "unconfigured",
      url,
    });
  });

  it.each([
    ["Bearer correct", "up"],
    ["Bearer wrong", "down"],
    [undefined, "down"],
  ] as const)("checks the configured engine with %s", async (endpointAuthorization, expected) => {
    coreServerMocks.safeFetchStatus.mockImplementation(
      async (_url: string, options: { headers: Record<string, string> }) => ({
        status: options.headers.Authorization === "Bearer correct" ? 200 : 401,
      }),
    );
    const integration = manifestIntegration(
      "routing-osrm",
      {},
      {
        endpoint: "https://remote.test/osrm",
        controlledEndpoint: "https://remote.test/osrm",
        endpointAuthorization,
      },
    );
    const result = await executeIntegrationHealthCheck(integration);
    expect(result[0]?.status).toBe(expected);
    expect(JSON.stringify(result)).not.toContain("Bearer");
    if (endpointAuthorization)
      expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledWith(
        expect.stringContaining("https://remote.test/osrm/"),
        expect.objectContaining({
          allowedRedirectOrigin: "https://remote.test",
          headers: expect.objectContaining({ Authorization: endpointAuthorization }),
        }),
      );
  });
  it("rejects URL userinfo without probing and never exposes it", async () => {
    const result = await executeIntegrationHealthCheck(
      manifestIntegration(
        "routing-osrm",
        {},
        { endpoint: "https://mapper:fixture-secret@remote.test" },
      ),
    );
    expect(result[0]?.status).toBe("unconfigured");
    expect(JSON.stringify(result)).not.toMatch(/mapper|fixture-secret/);
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
  });
  it("never forwards the MOTIS token to Transitous or includes it in probe failures", async () => {
    coreServerMocks.safeFetchStatus.mockRejectedValue(new Error("Bearer fixture-token"));
    const result = await executeIntegrationHealthCheck(
      manifestIntegration(
        "transit-motis",
        {},
        { endpoint: "https://remote.test", endpointAuthorization: "Bearer fixture-token" },
      ),
    );
    expect(JSON.stringify(result)).not.toContain("fixture-token");
    expect(
      coreServerMocks.safeFetchStatus.mock.calls.map(
        ([, options]) => options.headers.Authorization,
      ),
    ).toEqual(["Bearer fixture-token"]);
  });

  it.each([
    "",
    "http://mapper:s3cret-pass@overpass.lan:8080/api/interpreter",
    "https://overpass-api.de",
    "https://overpass.private.coffee",
  ])(
    "refuses public and credential-bearing Overpass URLs without exposing them (%s)",
    async (url) => {
      vi.stubEnv("OVERPASS_URL", url);
      vi.stubEnv("OVERPASS_CONTROLLED_ENDPOINT", url);
      setEngines(true);
      const [status] = await executeIntegrationHealthCheck(manifestIntegration("transit-overpass"));
      expect(status?.status).toBe("unconfigured");
      expect(JSON.stringify(status)).not.toMatch(/s3cret-pass|mapper/);
      expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
    },
  );

  it("reports an endpoint id it does not know as unconfigured, without a request", async () => {
    const [status] = await executeIntegrationHealthCheck({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest template syntax
      ...makeIntegration({ type: "http", urlTemplate: "${endpoint:geoserver}/status" }),
      isBuiltIn: true,
    });

    expect(status).toMatchObject({
      status: "unconfigured",
      url: "geoserver endpoint not configured",
    });
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
  });

  it("does not probe public Overpass hosts when public access is disabled", async () => {
    setEngines(false);
    vi.stubEnv("OVERPASS_URL", "http://overpass.kumi.systems:80");
    const [status] = await executeIntegrationHealthCheck(manifestIntegration("poi-overpass"));
    expect(status?.status).toBe("unconfigured");
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
  });

  it("skips a cooling endpoint unless all engines are down", async () => {
    const primary = { serviceId: "regol-health", url: "http://openmapx-regol-health:8080" };
    const secondary = { serviceId: "overpass-health", url: "http://openmapx-overpass-health:80" };
    const probe = async () => {
      setEngines(false, primary, secondary);
      const [status] = await executeIntegrationHealthCheck(manifestIntegration("poi-overpass"));
      return status?.url;
    };
    markOsmQueryEngineUnavailable(primary.serviceId, primary.url);
    expect(await probe()).toBe(`${secondary.url}/api/status`);
    primary.url = "http://openmapx-regol-health:8081";
    expect(await probe()).toBe(`${primary.url}/api/status`);
    markOsmQueryEngineUnavailable(primary.serviceId, primary.url);
    markOsmQueryEngineUnavailable(secondary.serviceId, secondary.url);
    expect(await probe()).toBe(`${primary.url}/api/status`);
  });
});

describe("integration-health secret redaction", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redacts a secret in an unrecognized query parameter", async () => {
    const integration = makeIntegration(
      {
        type: "http",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
        urlTemplate: "https://api.example.com/data?lat=0&appid=${apiKey}",
      },
      {
        properties: {
          apiKey: { type: "string", "x-openmapx-secret": true },
        },
      },
    );
    integration.config = { apiKey: "super-secret-value-123" };

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]?.url).toBe("https://api.example.com/data?lat=0&appid=***");
    expect(results[0]?.url).not.toContain("super-secret-value-123");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://api.example.com/data?lat=0&appid=super-secret-value-123",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("redacts a secret in a path segment", async () => {
    const integration = makeIntegration(
      {
        type: "http",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
        urlTemplate: "https://firms.example.com/api/area/csv/${firmsApiKey}/VIIRS/0,0,1,1/1",
      },
      {
        properties: {
          firmsApiKey: { type: "string", "x-openmapx-secret": true },
        },
      },
    );
    integration.config = { firmsApiKey: "firms-secret-value-123" };

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]?.url).toContain("/api/area/csv/***/VIIRS");
    expect(results[0]?.url).not.toContain("firms-secret-value-123");
  });

  it("preserves masking for a recognized query parameter", async () => {
    const integration = makeIntegration(
      {
        type: "http",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
        urlTemplate: "https://api.example.com/status?api_key=${apiKey}",
      },
      {
        properties: {
          apiKey: { type: "string", "x-openmapx-secret": true },
        },
      },
    );
    integration.config = { apiKey: "super-secret-value-123" };

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]?.url).toBe("https://api.example.com/status?api_key=***");
  });

  it("leaves non-secret config values untouched", async () => {
    const integration = makeIntegration(
      {
        type: "http",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
        urlTemplate: "${endpoint}/health",
      },
      {
        properties: {
          endpoint: { type: "string" },
        },
      },
    );
    integration.config = { endpoint: "https://otp.example.com" };

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]?.url).toBe("https://otp.example.com/health");
  });

  it("redacts secrets from error strings", async () => {
    const secret = "super-secret-value-123";
    const exposedLeadingFragment = secret.slice(0, 10);
    const prefix = "connect failed ".padEnd(110, ".");
    const integration = makeIntegration(
      {
        type: "http",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
        urlTemplate: "https://api.example.com/data?lat=0&appid=${apiKey}",
      },
      {
        properties: {
          apiKey: { type: "string", "x-openmapx-secret": true },
        },
      },
    );
    integration.config = { apiKey: secret };
    coreServerMocks.safeFetchStatus.mockRejectedValue(new Error(`${prefix}${secret}`));

    const results = await executeIntegrationHealthCheck(integration);

    expect(results[0]?.status).toBe("down");
    expect(results[0]?.error).not.toContain(secret);
    expect(results[0]?.error).not.toContain(exposedLeadingFragment);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["fixture'secret value", "fixture[secret value"])(
    "redacts the WHATWG URL representation of secret %s from transport errors",
    async (secret) => {
      const integration = makeIntegration(
        {
          type: "http",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional string (manifest template syntax, not JS interpolation)
          urlTemplate: "https://api.example.com/status?appid=${apiKey}",
        },
        {
          properties: {
            apiKey: { type: "string", "x-openmapx-secret": true },
          },
        },
      );
      integration.config = { apiKey: secret };
      const serializedUrl = new URL(`https://api.example.com/status?appid=${secret}`).toString();
      coreServerMocks.safeFetchStatus.mockRejectedValue(
        new Error(`Too many redirects while fetching ${serializedUrl}`),
      );

      const results = await executeIntegrationHealthCheck(integration);

      expect(results[0]?.error).toContain("***");
      expect(results[0]?.error).not.toContain(secret);
      expect(results[0]?.error).not.toContain(
        new URL(serializedUrl).search.slice("?appid=".length),
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );
});

describe("metered DB API Marketplace health checks", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // The credentialless DB API routes reject the request before forwarding it,
    // which proves gateway reachability without consuming an account quota.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("probes bike-sharing without sending credentials", async () => {
    const manifest = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "integrations", "bike-sharing", "manifest.json"), "utf8"),
    ) as { healthCheck: Array<Record<string, unknown>> };
    const healthCheck = manifest.healthCheck.find((check) => check.name === "Deutsche Bahn GBFS");

    expect(healthCheck).toBeDefined();
    expect(healthCheck?.type).toBe("ping");
    expect(healthCheck).not.toHaveProperty("headers");
    expect(healthCheck).not.toHaveProperty("requiredConfigKeys");

    const integration = makeIntegration(healthCheck);
    integration.config = {
      dbBikeClientId: "must-not-be-sent",
      dbBikeApiKey: "must-not-be-sent",
    };

    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("up");
    expect(fetchSpy).toHaveBeenCalledOnce();
    const init = callArg(fetchSpy, 0, 1) as RequestInit;
    expect(init.headers).not.toHaveProperty("DB-Client-ID");
    expect(init.headers).not.toHaveProperty("DB-Client-Id");
    expect(init.headers).not.toHaveProperty("DB-Api-Key");
  });
});

describe("integration health cache snapshots", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns cached sub-checks and their aggregate without running another probe", async () => {
    const integration = makeIntegration([
      { name: "Primary", type: "http", url: "https://primary.example.com/health" },
      { name: "Fallback", type: "http", url: "https://fallback.example.com/health" },
    ]);
    integration.id = "snapshot-test";
    integration.strings = { en: { name: "Maps: regional" } };

    await executeAllIntegrationHealthChecks([integration]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    fetchSpy.mockClear();

    const snapshot = getCachedIntegrationHealthSnapshot([integration]);

    expect(snapshot.updatedAt).not.toBeNull();
    expect(snapshot.results.map((result) => result.name)).toEqual([
      "Maps: regional: Primary",
      "Maps: regional: Fallback",
      "Maps: regional",
    ]);
    expect(snapshot.results.map((result) => result.id)).toEqual([
      "snapshot-test:Primary",
      "snapshot-test:Fallback",
      "snapshot-test",
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps the result of a check run for one integration, with its combined entry", async () => {
    const integration = makeIntegration([
      { name: "Primary", type: "http", url: "https://primary.example.com/health" },
      { name: "Fallback", type: "http", url: "https://fallback.example.com/health" },
    ]);
    integration.id = "single-check";
    fetchSpy.mockResolvedValue(new Response(null, { status: 503 }));
    await executeAllIntegrationHealthChecks([integration]);
    expect(getCachedHealthStatus("single-check")?.status).toBe("down");

    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }));
    vi.mocked(recordHealthResult).mockClear();
    const results = await executeIntegrationHealthCheck(integration);

    expect(results.map(({ id, status }) => [id, status])).toEqual([
      ["single-check:Primary", "up"],
      ["single-check:Fallback", "up"],
    ]);
    expect(getCachedHealthStatus("single-check")?.status).toBe("up");
    expect(vi.mocked(recordHealthResult).mock.calls.map(([id, status]) => [id, status])).toEqual([
      ["single-check:Primary", "healthy"],
      ["single-check:Fallback", "healthy"],
      ["single-check", "healthy"],
    ]);
  });

  it("does not expose cached results for integrations outside the requested set", async () => {
    const cachedIntegration = makeIntegration({
      type: "http",
      url: "https://cached.example.com/health",
    });
    cachedIntegration.id = "cached-but-not-requested";
    await executeAllIntegrationHealthChecks([cachedIntegration]);

    const requestedIntegration = makeIntegration({
      type: "http",
      url: "https://requested.example.com/health",
    });
    requestedIntegration.id = "requested-without-cache";
    fetchSpy.mockClear();

    expect(getCachedIntegrationHealthSnapshot([requestedIntegration]).results).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("Entur composite health dispatch", () => {
  it.each(["transit-entur", "live-transit-entur"] as const)(
    "dispatches %s to its registered instance and probes every declared API family",
    async (id) => {
      const { createMockIntegrationContext, fakeHttpClient } = await import(
        "@openmapx/integration-framework/testing"
      );
      const { setup } =
        id === "transit-entur"
          ? await import("../../../../../integrations/transit-entur/index")
          : await import("../../../../../integrations/live-transit-entur/index");
      const manifest = JSON.parse(
        readFileSync(resolve(REPO_ROOT, `integrations/${id}/manifest.json`), "utf8"),
      );
      const http = fakeHttpClient(({ url }) => ({
        status: 200,
        headers: {},
        body: JSON.stringify(
          url.includes("/stop-places/")
            ? { id: "NSR:StopPlace:337" }
            : url.includes("/vehicles/")
              ? { data: { __typename: "Query" } }
              : { data: { stopPlace: { id: "NSR:StopPlace:337" } } },
        ),
      }));
      const ctx = createMockIntegrationContext({ id, manifest, http });
      Object.assign(ctx, {
        upstreamRuntime: {
          admitSharedRequest: async () => ({ allowed: true }),
          deferSharedRequests: async () => {},
        },
      });
      setup(ctx);
      const integration = {
        ...makeIntegration(manifest.healthCheck),
        id,
        manifest,
        customHealthCheck: ctx.registered.healthChecks[0],
      };
      const statuses = await executeIntegrationHealthCheck(integration);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.status).toBe("up");
      expect(http.calls.map((call) => new URL(call.url).pathname).sort()).toEqual(
        id === "transit-entur"
          ? [
              "/journey-planner/v3/graphql",
              "/realtime/v2/vehicles/graphql",
              "/stop-places/v1/read/stop-places/NSR:StopPlace:337",
            ]
          : ["/journey-planner/v3/graphql", "/realtime/v2/vehicles/graphql"],
      );
      expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["transit-entur", "entur-journey-planner"],
    ["transit-entur", "entur-vehicles"],
    ["transit-entur", "entur-nsr"],
    ["live-transit-entur", "entur-live-vehicles"],
    ["live-transit-entur", "entur-live-situations"],
  ] as const)("marks %s down when %s policy denies its acquisition", async (id, source) => {
    const { createMockIntegrationContext, fakeHttpClient } = await import(
      "@openmapx/integration-framework/testing"
    );
    const { setup } =
      id === "transit-entur"
        ? await import("../../../../../integrations/transit-entur/index")
        : await import("../../../../../integrations/live-transit-entur/index");
    const manifest = JSON.parse(
      readFileSync(resolve(REPO_ROOT, `integrations/${id}/manifest.json`), "utf8"),
    );
    const ctx = createMockIntegrationContext({
      id,
      manifest,
      http: fakeHttpClient(({ url }) => ({
        status: 200,
        headers: {},
        body: JSON.stringify(
          url.includes("/stop-places/")
            ? { id: "NSR:StopPlace:337" }
            : { data: { __typename: "Query", stopPlace: { id: "NSR:StopPlace:337" } } },
        ),
      })),
    });
    ctx.getDisallowedSourceIds = async () => new Set([source]);
    Object.assign(ctx, {
      upstreamRuntime: {
        admitSharedRequest: async () => ({ allowed: true }),
        deferSharedRequests: async () => {},
      },
    });
    setup(ctx);
    const statuses = await executeIntegrationHealthCheck({
      ...makeIntegration(manifest.healthCheck),
      id,
      manifest,
      customHealthCheck: ctx.registered.healthChecks[0],
    });
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.status).toBe("down");
    expect(coreServerMocks.safeFetchStatus).not.toHaveBeenCalled();
  });
});

describe("scheduled integration health checks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    vi.mocked(recordHealthResult).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mangrove(): LoadedIntegration {
    const manifest = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "integrations/reviews-mangrove/manifest.json"), "utf8"),
    );
    return { ...makeIntegration(manifest.healthCheck), id: "reviews-mangrove", manifest };
  }

  it("uses a static Mangrove endpoint and probes only once per 15 minutes", async () => {
    const integration = mangrove();
    await executeAllIntegrationHealthChecks([integration], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.mangrove.reviews/robots.txt",
      expect.anything(),
    );
    vi.mocked(globalThis.fetch).mockClear();
    vi.mocked(recordHealthResult).mockClear();
    for (let minute = 1; minute < 15; minute++) {
      vi.setSystemTime(Date.now() + 60_000);
      const cached = await executeAllIntegrationHealthChecks([integration], { scheduled: true });
      expect(cached[0]?.status).toBe("up");
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(recordHealthResult).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 60_000);
    await executeAllIntegrationHealthChecks([integration], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it("uses 1m cadence for local checks, 15m for external, 30m for keyed, and allows explicit on-demand checks", async () => {
    const local = makeIntegration({
      type: "http",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      urlTemplate: "${service:valhalla}/status",
    });
    local.isBuiltIn = true;
    local.id = "cadence-local";
    const external = makeIntegration({ type: "http", url: "https://example.org/health" });
    external.id = "cadence-external";
    const keyed = makeIntegration({
      type: "http",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      urlTemplate: "https://api.example.org/check?key=${apiKey}",
      requiredConfigKeys: ["apiKey"],
    });
    keyed.config = { apiKey: "secret-key-value" };
    keyed.id = "cadence-keyed";

    await executeAllIntegrationHealthChecks([local, external, keyed], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    const initialSnapshot = getCachedIntegrationHealthSnapshot([local, external, keyed]);
    expect(initialSnapshot.intervalMsById).toMatchObject({
      "cadence-local": 60_000,
      "cadence-external": 15 * 60_000,
      "cadence-keyed": 30 * 60_000,
    });
    vi.mocked(globalThis.fetch).mockClear();

    // After 1 minute: only local re-runs.
    vi.setSystemTime(Date.now() + 60_000);
    await executeAllIntegrationHealthChecks([local, external, keyed], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(globalThis.fetch).mock.calls[0]?.[0])).toBe(
      "http://valhalla:8002/status",
    );
    vi.mocked(globalThis.fetch).mockClear();

    // After 15 minutes total: local + external run; keyed still cached.
    vi.setSystemTime(Date.now() + 14 * 60_000);
    await executeAllIntegrationHealthChecks([local, external, keyed], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(
      vi
        .mocked(globalThis.fetch)
        .mock.calls.map((c) => String(c[0]))
        .sort(),
    ).toEqual(["http://valhalla:8002/status", "https://example.org/health"]);
    vi.mocked(globalThis.fetch).mockClear();

    // After 30 minutes total: all three run.
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await executeAllIntegrationHealthChecks([local, external, keyed], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    vi.mocked(globalThis.fetch).mockClear();

    // Explicit on-demand sweep probes immediately regardless of cadence.
    await executeAllIntegrationHealthChecks([external]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("retries failed external checks with exponential backoff starting at 1m and resets on recovery", async () => {
    const external = makeIntegration({ type: "http", url: "https://flaky.example.org/health" });
    external.id = "cadence-backoff";
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(null, { status: 503 }));

    await executeAllIntegrationHealthChecks([external], { scheduled: true });
    expect(getCachedIntegrationHealthSnapshot([external]).results[0]?.status).toBe("down");
    vi.mocked(globalThis.fetch).mockClear();

    // 1st failure → retry after 1m
    vi.setSystemTime(Date.now() + 60_000);
    await executeAllIntegrationHealthChecks([external], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    vi.mocked(globalThis.fetch).mockClear();

    // 2nd failure → backoff 2m (skip at +1m, retry at +2m)
    vi.setSystemTime(Date.now() + 60_000);
    await executeAllIntegrationHealthChecks([external], { scheduled: true });
    expect(globalThis.fetch).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 60_000);
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(null, { status: 200 }));
    await executeAllIntegrationHealthChecks([external], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(getCachedIntegrationHealthSnapshot([external]).results[0]?.status).toBe("up");
    vi.mocked(globalThis.fetch).mockClear();

    // Recovered → back to 15m interval (no probe after 1m or 14m, probes at 15m)
    vi.setSystemTime(Date.now() + 14 * 60_000);
    await executeAllIntegrationHealthChecks([external], { scheduled: true });
    expect(globalThis.fetch).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 60_000);
    await executeAllIntegrationHealthChecks([external], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("schedules mixed local and keyed sub-checks independently and aggregates oldest/largest freshness", async () => {
    const mixed = makeIntegration([
      {
        name: "Local",
        type: "http",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
        urlTemplate: "${service:valhalla}/status",
      },
      {
        name: "Keyed",
        type: "http",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
        urlTemplate: "https://api.example.org/check?key=${apiKey}",
        requiredConfigKeys: ["apiKey"],
      },
    ]);
    mixed.config = { apiKey: "secret-key-value" };
    mixed.isBuiltIn = true;
    mixed.id = "cadence-mixed";

    const t0 = Date.now();
    await executeAllIntegrationHealthChecks([mixed], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    vi.mocked(globalThis.fetch).mockClear();

    // At +1m only Local re-runs; aggregate remains up and keeps Keyed's oldest checkedAt & 30m interval.
    vi.setSystemTime(t0 + 60_000);
    await executeAllIntegrationHealthChecks([mixed], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(globalThis.fetch).mock.calls[0]?.[0])).toBe(
      "http://valhalla:8002/status",
    );
    const snap = getCachedIntegrationHealthSnapshot([mixed]);
    expect(snap.checkedAtById?.["cadence-mixed:Local"]).toBe(t0 + 60_000);
    expect(snap.checkedAtById?.["cadence-mixed:Keyed"]).toBe(t0);
    expect(snap.checkedAtById?.["cadence-mixed"]).toBe(t0);
    expect(snap.intervalMsById?.["cadence-mixed"]).toBe(30 * 60_000);

    // If Local fails on a subsequent 1m tick while Keyed stays cached, aggregate flips to down immediately.
    vi.mocked(globalThis.fetch).mockClear();
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.setSystemTime(t0 + 120_000);
    await executeAllIntegrationHealthChecks([mixed], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const downSnap = getCachedIntegrationHealthSnapshot([mixed]);
    expect(downSnap.results.find((r) => r.id === "cadence-mixed:Local")?.status).toBe("down");
    expect(downSnap.results.find((r) => r.id === "cadence-mixed:Keyed")?.status).toBe("up");
    expect(downSnap.results.find((r) => r.id === "cadence-mixed")?.status).toBe("down");
  });

  it("classifies custom health checks by required local service, required config keys, and unconfigured status", async () => {
    const localCustom = makeIntegration({ type: "custom" });
    localCustom.id = "custom-local-db";
    localCustom.manifest.requires = [{ service: "postgis", optional: false }];
    localCustom.customHealthCheck = vi.fn().mockResolvedValue({ status: "up" });

    const keyedCustom = makeIntegration({ type: "custom", requiredConfigKeys: ["apiKey"] });
    keyedCustom.id = "custom-keyed-api";
    keyedCustom.config = { apiKey: "my-key" };
    keyedCustom.customHealthCheck = vi.fn().mockResolvedValue({ status: "up" });

    const unconfiguredCustom = makeIntegration({ type: "custom" });
    unconfiguredCustom.id = "custom-unconfigured";
    unconfiguredCustom.customHealthCheck = vi
      .fn()
      .mockResolvedValue({ status: "unconfigured", error: "not configured" });

    await executeAllIntegrationHealthChecks([localCustom, keyedCustom, unconfiguredCustom], {
      scheduled: true,
    });
    const snap = getCachedIntegrationHealthSnapshot([localCustom, keyedCustom, unconfiguredCustom]);
    expect(snap.intervalMsById).toMatchObject({
      "custom-local-db": 60_000,
      "custom-keyed-api": 30 * 60_000,
      "custom-unconfigured": 60_000,
    });
  });

  it.each([
    ["an object without a prototype", () => Object.create(null), "a value that cannot be shown"],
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
      "a value that cannot be shown",
    ],
    [
      "an Error whose message getter throws",
      () =>
        Object.defineProperty(new Error(), "message", {
          get() {
            throw new Error("getter");
          },
        }),
      "a value that cannot be shown",
    ],
  ])("reports a custom health check that throws %s as down", async (_label, value, error) => {
    const odd = makeIntegration({ type: "custom" });
    odd.id = "custom-odd-throw";
    odd.customHealthCheck = vi.fn(async () => {
      throw value();
    });

    await executeAllIntegrationHealthChecks([odd], { scheduled: true });

    expect(getCachedIntegrationHealthSnapshot([odd]).results).toEqual([
      expect.objectContaining({ id: "custom-odd-throw", status: "down", error }),
    ]);
  });

  it("coalesces identical HTTP probes within a sweep but never across distinct headers or SSRF contexts", async () => {
    const a = makeIntegration({ type: "http", url: "https://shared.example.org/health" });
    a.id = "dedup-a";
    const b = makeIntegration({ type: "ping", url: "https://shared.example.org/health" });
    b.id = "dedup-b";
    const authA = makeIntegration({
      type: "http",
      url: "https://shared.example.org/health",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      headers: { Authorization: "Bearer ${apiKey}" },
      requiredConfigKeys: ["apiKey"],
    });
    authA.config = { apiKey: "token-alpha" };
    authA.id = "dedup-auth-a";
    const authB = makeIntegration({
      type: "http",
      url: "https://shared.example.org/health",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      headers: { Authorization: "Bearer ${apiKey}" },
      requiredConfigKeys: ["apiKey"],
    });
    authB.config = { apiKey: "token-beta" };
    authB.id = "dedup-auth-b";
    // Same URL as a/b, but resolved through an operator-trusted endpoint (hostExempt=true).
    vi.stubEnv("NOMINATIM_URL", "https://shared.example.org");
    const trusted = makeIntegration({
      type: "http",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      urlTemplate: "${endpoint:nominatim}/health",
    });
    trusted.id = "dedup-trusted";
    trusted.config.controlledEndpoint = "https://shared.example.org";
    trusted.isBuiltIn = true;

    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(null, { status: 404 }));
    const results = await executeAllIntegrationHealthChecks([a, b, authA, authB, trusted]);

    // a & b share 1 unauthenticated public probe; authA, authB, and trusted each run separately.
    expect(globalThis.fetch).toHaveBeenCalledTimes(4);
    expect(results.find((r) => r.id === "dedup-a")?.status).toBe("down");
    expect(results.find((r) => r.id === "dedup-b")?.status).toBe("up");
    expect(results.find((r) => r.id === "dedup-auth-a")?.status).toBe("down");
    expect(results.find((r) => r.id === "dedup-auth-b")?.status).toBe("down");
    expect(results.find((r) => r.id === "dedup-trusted")?.status).toBe("down");
    vi.unstubAllEnvs();
  });

  it("isolates unexpected throws so sibling sub-checks persist and failed checks still back off", async () => {
    const integration = makeIntegration([
      { name: "Broken", type: "tcp", url: "not a valid url :::" },
      { name: "Healthy", type: "http", url: "https://sibling.example.org/health" },
    ]);
    integration.id = "throw-isolation";

    await executeAllIntegrationHealthChecks([integration], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const snap = getCachedIntegrationHealthSnapshot([integration]);
    expect(snap.results.map(({ id, status }) => [id, status])).toEqual([
      ["throw-isolation:Broken", "down"],
      ["throw-isolation:Healthy", "up"],
      ["throw-isolation", "down"],
    ]);
  });

  it("replaces an earlier success when a check throws", async () => {
    const engine = { type: "tcp", url: "tcp://engine.example.org:5432" };
    const integration = makeIntegration(engine);
    integration.id = "throws-later";
    await executeAllIntegrationHealthChecks([integration], { scheduled: true });
    expect(getCachedHealthStatus("throws-later")?.status).toBe("up");

    engine.url = "not a valid url :::";
    const results = await executeIntegrationHealthCheck(integration);

    expect(results).toMatchObject([{ id: "throws-later", status: "down" }]);
    expect(getCachedHealthStatus("throws-later")).toEqual(results[0]);
  });

  it("does not overlap slow scheduled probes and seeds replacement generations", async () => {
    const integration = mangrove();
    let finish!: (response: Response) => void;
    vi.mocked(globalThis.fetch).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = executeAllIntegrationHealthChecks([integration], { scheduled: true });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await executeAllIntegrationHealthChecks([integration], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    finish(new Response(null, { status: 503 }));
    await first;
    const replacement = mangrove();
    await executeAllIntegrationHealthChecks([replacement], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(getCachedIntegrationHealthSnapshot([replacement]).results[0]?.status).toBe("up");
  });

  it.each([
    ["last", [1, 0]],
    ["first", [0, 1]],
  ])("keeps the newer results when the older run finishes %s", async (order, finishing) => {
    const integration = makeIntegration([
      { name: "Primary", type: "http", url: "https://primary.example.com/health" },
      { name: "Fallback", type: "http", url: "https://fallback.example.com/health" },
    ]);
    integration.id = `overtaken-${order}`;
    const runs = [503, 200].map((status, i) => {
      const answer = Promise.withResolvers<Response>();
      vi.mocked(globalThis.fetch).mockImplementation(() => answer.promise);
      const done =
        i === 0
          ? executeAllIntegrationHealthChecks([integration], { scheduled: true })
          : executeIntegrationHealthCheck(integration);
      return { done, finish: () => answer.resolve(new Response(null, { status })) };
    });
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(4));

    for (const i of finishing) {
      runs[i]?.finish();
      await runs[i]?.done;
    }

    expect(
      getCachedIntegrationHealthSnapshot([integration]).results.map(({ status }) => status),
    ).toEqual(["up", "up", "up"]);
  });

  it.each([
    ["two checks became one", ["Primary", "Fallback"], ["Primary"]],
    ["one check became two", ["Primary"], ["Primary", "Fallback"]],
  ])(
    "keeps the state after a reload when %s and an older run ends late",
    async (_, before, after) => {
      const checksOf = (names: string[]) => {
        const checks = names.map((name) => ({
          name,
          type: "http",
          url: `https://${name.toLowerCase()}.example.com/health`,
        }));
        const integration = makeIntegration(checks.length > 1 ? checks : checks[0]);
        return Object.assign(integration, { id: `reshaped-${names.length}` });
      };
      const id = `reshaped-to-${after.length}`;
      const older = Object.assign(checksOf(before), { id });
      const newer = Object.assign(checksOf(after), { id });
      const late = Promise.withResolvers<Response>();
      vi.mocked(globalThis.fetch).mockImplementation(() => late.promise);
      const slow = executeAllIntegrationHealthChecks([older], { scheduled: true });
      await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(before.length));
      vi.mocked(globalThis.fetch).mockImplementation(
        async () => new Response(null, { status: 200 }),
      );
      await executeAllIntegrationHealthChecks([newer], { scheduled: true });
      const kept = getCachedIntegrationHealthSnapshot([newer]);

      late.resolve(new Response(null, { status: 503 }));
      await slow;

      expect(getCachedHealthStatus(id)?.status).toBe("up");
      expect(getCachedIntegrationHealthSnapshot([newer])).toEqual(kept);
    },
  );

  it("counts a slow check in the combined state after a newer run of another check", async () => {
    const integration = makeIntegration([
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      { name: "Local", type: "http", urlTemplate: "${service:valhalla}/status" },
      { name: "Remote", type: "http", url: "https://remote.example.com/health" },
    ]);
    integration.id = "overlapping-checks";
    integration.isBuiltIn = true;
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response(null, { status: 200 }));
    await executeAllIntegrationHealthChecks([integration], { scheduled: true });
    const combined = () => getCachedHealthStatus("overlapping-checks")?.status;
    expect(combined()).toBe("up");

    const late = Promise.withResolvers<Response>();
    vi.mocked(globalThis.fetch).mockClear();
    vi.mocked(globalThis.fetch).mockImplementation(() => late.promise);
    vi.setSystemTime(Date.now() + 14 * 60_000 + 30_000);
    const slow = executeAllIntegrationHealthChecks([integration], { scheduled: true });
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response(null, { status: 200 }));
    vi.setSystemTime(Date.now() + 60_000);
    await executeAllIntegrationHealthChecks([integration], { scheduled: true });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    late.resolve(new Response(null, { status: 503 }));
    await slow;
    expect(getCachedHealthStatus("overlapping-checks:Local")?.status).toBe("down");
    expect(combined()).toBe("down");
  });

  it("leaves the time of other integrations alone when one is checked", async () => {
    const checked = { ...mangrove(), id: "checked" };
    const other = { ...mangrove(), id: "other" };
    await executeAllIntegrationHealthChecks([checked, other]);
    const before = Date.now();
    vi.setSystemTime(before + 60_000);

    await executeIntegrationHealthCheck(checked);

    expect(getCachedIntegrationHealthSnapshot([other]).updatedAt).toBe(before);
    expect(getCachedIntegrationHealthSnapshot([other, checked]).updatedAt).toBe(before + 60_000);
  });
});

describe("health checks under the provider policy", () => {
  const bindings = new Map<object, never>();
  let dispose: () => void;

  beforeEach(() => {
    bindings.clear();
    dispose = installProviderAccess(() => ({
      revision: "one",
      ready: true,
      localOnly: false,
      denied: new Set(),
      approved: new Set(),
      enabled: new Set(),
      blocked: new Set(),
      bindings,
    }));
  });
  afterEach(() => dispose());

  function custom(id: string, sourceIds: string[], isBuiltIn = true) {
    const integration = makeIntegration({ type: "custom" });
    integration.id = id;
    integration.isBuiltIn = isBuiltIn;
    integration.manifest.dataSources = sourceIds.map((sourceId) => ({
      sourceId,
    })) as LoadedIntegration["manifest"]["dataSources"];
    const check = vi.fn().mockResolvedValue({ status: "down", error: "no answer" });
    integration.customHealthCheck = check;
    return { integration, check };
  }

  it.each([
    ["routing-brouter", ["brouter"]],
    ["transit-otp", ["otp"]],
    ["poi-overture", ["overture", "foursquare"]],
    ["overlay-tool-travel-time", []],
  ])("runs the check of %s, which stays in this deployment", async (id, sources) => {
    const { integration, check } = custom(id, sources);

    await executeAllIntegrationHealthChecks([integration], { scheduled: true });

    expect(check).toHaveBeenCalledOnce();
    expect(getCachedHealthStatus(id)).toMatchObject({ status: "down", error: "no answer" });
    expect(isIntegrationProbed(integration)).toBe(true);
    expect(getCachedIntegrationHealthSnapshot([integration]).intervalMsById).toEqual({
      [id]: 60_000,
    });
  });

  it("never runs the check of a hosted supplier", async () => {
    const { integration, check } = custom("transit-tfl", ["tfl"]);

    await expect(executeIntegrationHealthCheck(integration)).resolves.toEqual([]);
    await executeAllIntegrationHealthChecks([integration]);

    expect(check).not.toHaveBeenCalled();
    expect(getCachedHealthStatus("transit-tfl")).toBeUndefined();
    expect(isIntegrationProbed(integration)).toBe(false);
  });

  it("runs an installed integration's check unless it is bound to a remote server", async () => {
    const local = custom("community-engine", ["community-engine"], false);
    const remote = custom("community-remote", ["community-remote"], false);
    bindings.set(remote.integration, {} as never);

    await executeAllIntegrationHealthChecks([local.integration, remote.integration]);

    expect(local.check).toHaveBeenCalledOnce();
    expect(remote.check).not.toHaveBeenCalled();
  });

  it("forgets the result of a local engine once a hosted one replaced it", async () => {
    const id = "engine-switch";
    const local = custom(id, ["brouter"]);
    await executeAllIntegrationHealthChecks([local.integration]);
    expect(getCachedHealthStatus(id)?.status).toBe("down");

    const hosted = custom(id, ["hosted-engine"]);
    await executeAllIntegrationHealthChecks([hosted.integration]);

    expect(getCachedHealthStatus(id)).toBeUndefined();
    expect(getCachedIntegrationHealthSnapshot([hosted.integration]).results).toEqual([]);
  });

  it("does not bring back the result of a replaced local engine that answers late", async () => {
    const id = "late-engine";
    const local = custom(id, ["brouter"]);
    const answer = Promise.withResolvers<{ status: "down" }>();
    local.check.mockReturnValue(answer.promise);
    const older = executeAllIntegrationHealthChecks([local.integration]);
    const hosted = custom(id, ["hosted-engine"]);
    await executeAllIntegrationHealthChecks([hosted.integration]);

    answer.resolve({ status: "down" });
    await older;

    expect(getCachedHealthStatus(id)).toBeUndefined();
    expect(isIntegrationProbed(hosted.integration)).toBe(false);
  });

  it("reports an integration by the checks that ran when another one is hosted", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    const integration = makeIntegration([
      { name: "local", type: "http", urlTemplate: "$" + "{service:valhalla}/status" },
      { name: "hosted", type: "http", url: "https://hosted.example.org/health" },
    ]);
    integration.id = "mixed-engines";
    integration.isBuiltIn = true;
    integration.resolvedServices = {
      valhalla: { enabled: true, url: "http://valhalla:8002" },
    } as unknown as LoadedIntegration["resolvedServices"];

    await executeAllIntegrationHealthChecks([integration]);

    expect(coreServerMocks.safeFetchStatus).toHaveBeenCalledOnce();
    expect(getCachedHealthStatus("mixed-engines")?.status).toBe("down");
    expect(hasUnprobedChecks(integration)).toBe(true);
    vi.restoreAllMocks();
  });

  it("does not judge an integration by its unconfigured checks when another one is hosted", async () => {
    const integration = makeIntegration([
      { name: "hosted", type: "http", url: "https://hosted.example.org/health" },
      {
        name: "keyed",
        type: "http",
        url: "https://keyed.example.org/",
        requiredConfigKeys: ["key"],
      },
    ]);
    integration.id = "mixed-suppliers";
    integration.isBuiltIn = true;

    await executeAllIntegrationHealthChecks([integration]);

    expect(getCachedHealthStatus("mixed-suppliers:keyed")?.status).toBe("unconfigured");
    expect(getCachedHealthStatus("mixed-suppliers")).toBeUndefined();
    expect(isIntegrationHealthy("mixed-suppliers", true)).toBe(true);
    expect(isIntegrationProbed(integration)).toBe(false);
  });

  it("reports an integration as unconfigured when none of its checks is hosted", async () => {
    const integration = makeIntegration([
      { name: "one", type: "http", url: "https://a.example.org/", requiredConfigKeys: ["key"] },
      { name: "two", type: "http", url: "https://b.example.org/", requiredConfigKeys: ["key"] },
    ]);
    integration.id = "keyed-suppliers";

    await executeAllIntegrationHealthChecks([integration]);

    expect(getCachedHealthStatus("keyed-suppliers")?.status).toBe("unconfigured");
    expect(hasUnprobedChecks(integration)).toBe(false);
  });
});

describe("built-in integration manifest health-check hygiene", () => {
  const BANNED_RULES: Array<[(target: string, parsed: URL | null) => boolean, string]> = [
    [
      (target) => target.includes("/api/v1/geocode"),
      "use /api/v1/health instead of MOTIS/Transitous geocode",
    ],
    [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      (target) => target.includes("${endpoint:photon}/api?q="),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: manifest placeholder literal
      "use ${endpoint:photon}/status instead of search",
    ],
    [
      (target) => target.toLowerCase().includes("request=getfeature"),
      "use WFS GetCapabilities instead of GetFeature",
    ],
    [
      (target) => target.includes("nextbike-live.json?limit=0"),
      "limit=0 returns ~28 MB; filter by city instead",
    ],
    [(target) => target.includes("/route/v1/"), "use /nearest/v1/ instead of full OSRM routing"],
    [
      (_, parsed) =>
        parsed?.hostname === "api.brightsky.dev" && parsed.pathname.startsWith("/current_weather"),
      "use https://api.brightsky.dev/",
    ],
    [
      (_, parsed) =>
        parsed?.hostname === "api.panoramax.xyz" && parsed.pathname.startsWith("/api/search"),
      "use https://api.panoramax.xyz/api/",
    ],
    [
      (_, parsed) =>
        parsed?.hostname === "api.github.com" &&
        parsed.pathname.startsWith("/repos/") &&
        parsed.pathname.includes("/git/trees/"),
      "exhausts anonymous GitHub API quota",
    ],
    [
      (_, parsed) => parsed?.hostname === "tile.openstreetmap.org",
      "violates OSM tile usage policy",
    ],
    [(target) => target.includes("method=flickr.photos.search"), "use method=flickr.test.echo"],
    [
      (_, parsed) => parsed?.hostname === "api.opensensemap.org" && parsed.pathname === "/stats",
      "use https://api.opensensemap.org/",
    ],
    [
      (target) => target.includes("tide_request=stationlist"),
      "use https://vannstand.kartverket.no/",
    ],
    [(target) => target.includes("query=stationlist"), "use queryless ping on service.php"],
    [(target) => target.includes("/api/bbox?"), "avoid spatial bbox queries in health checks"],
    [
      (target) => target.includes("/api/v1/list/search?"),
      "avoid full-text search in health checks",
    ],
  ];

  it("enforces considerate health-check endpoints and wiring across all built-in manifests", () => {
    const integrationsDir = resolve(REPO_ROOT, "integrations");
    const violations: string[] = [];

    for (const entry of readdirSync(integrationsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
      const manifestPath = resolve(integrationsDir, entry.name, "manifest.json");
      let manifest: {
        id: string;
        healthCheck?:
          | { type: string; url?: string; urlTemplate?: string }
          | Array<{ type: string; url?: string; urlTemplate?: string }>;
        healthCheckIntervalMs?: number;
      };
      try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      } catch {
        continue;
      }
      if (!manifest.healthCheck) continue;
      const checks = Array.isArray(manifest.healthCheck)
        ? manifest.healthCheck
        : [manifest.healthCheck];

      if (checks.length > 1 && checks.some((check) => check.type === "custom")) {
        violations.push(`${manifest.id}: type "custom" is ignored inside a multi-check array`);
      }

      if (
        manifest.healthCheckIntervalMs !== undefined &&
        manifest.healthCheckIntervalMs < 900_000
      ) {
        const hasExternal = checks.some((check) => {
          const target = check.urlTemplate ?? check.url ?? "";
          return /^https?:\/\//.test(target);
        });
        if (hasExternal) {
          violations.push(
            `${manifest.id}: explicit healthCheckIntervalMs (${manifest.healthCheckIntervalMs}) is below 15m for an external URL`,
          );
        }
      }

      for (const check of checks) {
        const target = check.urlTemplate ?? check.url ?? "";
        let parsed: URL | null = null;
        try {
          parsed = new URL(target);
        } catch {
          parsed = null;
        }
        for (const [matches, guidance] of BANNED_RULES) {
          if (matches(target, parsed)) {
            violations.push(`${manifest.id}: "${target}". ${guidance}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("routes transit-opentransportdata-ch to its registered custom check and geocoding-db-ris to credentialless ping", async () => {
    const swissManifest = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, "integrations/transit-opentransportdata-ch/manifest.json"),
        "utf8",
      ),
    );
    expect(Array.isArray(swissManifest.healthCheck)).toBe(false);
    expect(swissManifest.healthCheck).toMatchObject({
      type: "custom",
      requiredConfigKeys: ["apiKey"],
    });
    const customSpy = vi.fn().mockResolvedValue({ status: "up" as const });
    const swissUnconfigured = {
      ...makeIntegration(swissManifest.healthCheck),
      id: "transit-opentransportdata-ch",
      manifest: swissManifest,
      customHealthCheck: customSpy,
    };
    const unconfiguredRes = await executeIntegrationHealthCheck(swissUnconfigured);
    expect(unconfiguredRes[0]?.status).toBe("unconfigured");
    expect(customSpy).not.toHaveBeenCalled();

    const swissConfigured = {
      ...makeIntegration(swissManifest.healthCheck),
      id: "transit-opentransportdata-ch",
      manifest: swissManifest,
      config: { apiKey: "swiss-key" },
      customHealthCheck: customSpy,
    };
    const configuredRes = await executeIntegrationHealthCheck(swissConfigured);
    expect(configuredRes[0]?.status).toBe("up");
    expect(customSpy).toHaveBeenCalledOnce();

    const dbRisManifest = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "integrations/geocoding-db-ris/manifest.json"), "utf8"),
    );
    expect(dbRisManifest.healthCheck).toMatchObject({
      type: "ping",
      url: "https://apis.deutschebahn.com/db/apis/ris-stations/v1",
      requiredConfigKeys: ["clientId", "apiKey"],
    });
    expect(dbRisManifest.healthCheck).not.toHaveProperty("headers");
  });
});
