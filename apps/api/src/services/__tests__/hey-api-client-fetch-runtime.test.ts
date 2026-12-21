import {
  createMockIntegrationContext,
  fakeHttpClient,
  fetchFixtureHttpClient,
  nth,
} from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
    status: 200,
    ...init,
  });
}

function emptyResponse(status = 200): Response {
  return new Response(null, { status });
}

function getRequest(input: unknown, init?: RequestInit): Request {
  if (input instanceof Request) return input;
  if (typeof input === "string" || input instanceof URL) {
    return new Request(input, init);
  }
  throw new Error("Expected fetch to receive a Request-compatible input.");
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("@hey-api/client-fetch runtime integrations", () => {
  it("does not force JSON content type for FormData bodies", async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = getRequest(input, init);
      expect(request.url).toBe("https://api.example/upload");
      expect(request.headers.get("Content-Type")).toMatch(/^multipart\/form-data; boundary=/);
      const formData = await request.formData();
      expect(formData.get("name")).toBe("Logo");
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { createClient, formDataBodySerializer } = await import("@hey-api/client-fetch");
    const client = createClient({ baseUrl: "https://api.example" });

    await client.post({
      url: "/upload",
      body: { name: "Logo" },
      ...formDataBodySerializer,
    });
  });

  it("serializes label-style path parameters without encoding the leading dot", async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = getRequest(input, init);
      expect(request.url).toBe("https://api.example/pets/.cat%2Fdog");
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { createClient } = await import("@hey-api/client-fetch");
    const client = createClient({ baseUrl: "https://api.example" });

    await client.get({
      url: "/pets/{.petId}",
      path: { petId: "cat/dog" },
    });
  });

  it("preserves absolute request URLs and appends query parameters correctly", async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = getRequest(input, init);
      const url = new URL(request.url);
      expect(url.origin).toBe("https://override.example");
      expect(url.pathname).toBe("/v1/items");
      expect(url.searchParams.get("existing")).toBe("1");
      expect(url.searchParams.get("q")).toBe("two");
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { createClient } = await import("@hey-api/client-fetch");
    const client = createClient({ baseUrl: "https://base.example" });

    await client.get({
      url: "https://override.example/v1/items?existing=1",
      query: { q: "two" },
    });
  });

  it("returns data: undefined on non-throwing error results", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ message: "bad" }, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    const { createClient } = await import("@hey-api/client-fetch");
    const client = createClient({ baseUrl: "https://api.example" });

    const result = await client.get<{ ok: true }, { message: string }>({
      url: "/fail",
    });

    expect(result).toMatchObject({
      data: undefined,
      error: { message: "bad" },
    });
  });

  it("does not restore hosted geocoding after an outage, miss or reload when the endpoint is absent", async () => {
    const { setup } = await import("@integrations/geocoding-motis/index.js");
    const hostedHttp = fakeHttpClient(() => []);
    const hosted = createMockIntegrationContext({
      id: "geocoding-motis",
      http: hostedHttp,
    });
    hosted.resolvePlatformEndpoint = (id) =>
      id === "transitous" ? { url: "https://cloud.example", source: "setting" } : null;
    setup(hosted);
    const http = fakeHttpClient(() => []);
    const restricted = createMockIntegrationContext({ id: "geocoding-motis", http });
    restricted.resolvePlatformEndpoint = (id) =>
      id === "motis" ? { url: "https://local.example", source: "setting" } : null;
    setup(restricted);
    const provider = nth(restricted.registered.geocoding, 0);
    expect(await provider.geocode("Berlin")).toEqual([]);
    expect(await provider.autocomplete("Berlin")).toEqual([]);
    expect(await provider.reverseGeocode(51, 10)).toBeNull();
    expect(http.calls.every((call) => new URL(call.url).hostname === "local.example")).toBe(true);
    const down = fakeHttpClient(() => {
      throw new Error("offline");
    });
    const outage = createMockIntegrationContext({ id: "geocoding-motis", http: down });
    outage.resolvePlatformEndpoint = restricted.resolvePlatformEndpoint;
    setup(outage);
    await expect(nth(outage.registered.geocoding, 0).geocode("Berlin")).rejects.toThrow();
    expect(down.calls.every((call) => new URL(call.url).hostname === "local.example")).toBe(true);
    expect(hostedHttp.calls).toHaveLength(0);
    await nth(hosted.registered.geocoding, 0).geocode("Berlin");
    expect(hostedHttp.calls.map((call) => new URL(call.url).hostname)).toEqual(["cloud.example"]);
    const none = createMockIntegrationContext({ id: "geocoding-motis" });
    none.resolvePlatformEndpoint = () => null;
    setup(none);
    expect(none.registered.geocoding).toHaveLength(0);
  });

  it("does not reintroduce a default cloud planner or local outage fallback when the host returns no Transitous endpoint", async () => {
    const { setup } = await import("@integrations/transit-motis/index.js");
    const http = fakeHttpClient(() => {
      throw new Error("down");
    });
    const local = createMockIntegrationContext({ id: "transit-motis", http });
    local.resolvePlatformEndpoint = (id) =>
      id === "motis" ? { url: "https://local.example", source: "setting" } : null;
    setup(local);
    expect(local.registered.transit.map((p) => p.id)).toEqual(["transit-motis-local"]);
    await expect(nth(local.registered.transit, 0).getDepartures?.("ms:stop", 10)).rejects.toThrow();
    expect(await nth(local.registered.transit, 0).getReachabilityCapabilities?.()).toMatchObject({
      estimatedSurface: false,
      exactPointCheckReason: "runtime-unhealthy",
    });
    expect(http.calls.map((call) => new URL(call.url).hostname)).toEqual(["local.example"]);
    const none = createMockIntegrationContext({ id: "transit-motis", http });
    none.resolvePlatformEndpoint = () => null;
    setup(none);
    expect(none.registered.transit).toHaveLength(0);
  });

  it("keeps hosted setup and metadata reads offline and identifies departures, alerts and rental discovery", async () => {
    vi.stubEnv("DOMAIN", "maps.example.org");
    vi.stubEnv("OPENMAPX_VERSION", "2027.1.0-beta.1");
    vi.stubEnv("MOTIS_URL", "");
    vi.stubEnv("TRANSITOUS_URL", "https://hosted.example");
    const http = fakeHttpClient(({ url }) =>
      url.includes("/rentals")
        ? { providerGroups: [{ formFactors: ["BICYCLE"] }] }
        : { stopTimes: [] },
    );
    const transit = createMockIntegrationContext({ id: "transit-motis", http });
    const live = createMockIntegrationContext({ id: "live-transit-motis", http });
    (await import("@integrations/transit-motis/index.js")).setup(transit);
    (await import("@integrations/live-transit-motis/index.js")).setup(live);
    const planner = nth(transit.registered.transit, 0);
    JSON.stringify([planner.capabilities, planner.planningMetadata]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(http.calls).toHaveLength(0);
    await planner.getDepartures?.("mo:stop", 10);
    await nth(live.registered.realtime, 0).getAlertsForStop?.("mo:stop");
    await Promise.all([planner.refreshRentalFormFactors?.(), planner.refreshRentalFormFactors?.()]);
    expect(planner.planningMetadata?.rentalFormFactors).toEqual(["BICYCLE"]);
    expect(http.calls.map((c) => new URL(c.url).pathname)).toEqual([
      expect.stringContaining("stoptimes"),
      expect.stringContaining("stoptimes"),
      expect.stringContaining("/rentals"),
    ]);
    for (const call of http.calls) {
      expect(new Headers(call.options?.headers).get("User-Agent")).toBe(
        "Open-MapX/2027.1.0-beta.1 (transit@maps.example.org)",
      );
    }
  });

  it.each([
    "Planner/2",
    "contact@example.com",
    "Planner/2 (invalid@)",
    "Planner/2 (a@b.test)\r\nOther: text",
  ])(
    "keeps contact and version when the Transitous override is incomplete (%j)",
    async (transitousUserAgent) => {
      const { createTransitousInstance } = await import("@integrations/transit-motis/instances.js");
      const http = fakeHttpClient(() => []);
      await createTransitousInstance({
        http,
        transitousUserAgent,
        transitousUrl: "https://cloud.example",
      }).client.get({
        url: "/api/v6/map/stops",
      });
      expect(new Headers(nth(http.calls, 0).options?.headers).get("User-Agent")).toMatch(
        /^Open-MapX\/[^ ]+ \(transit@.+\)$/,
      );
    },
  );

  it("works with transit-motis instances and the generated MOTIS SDK", async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = getRequest(input, init);
      const url = new URL(request.url);

      if (url.pathname === "/api/v6/map/stops") {
        expect(url.searchParams.get("min")).toBe("0,0");
        expect(url.searchParams.get("max")).toBe("0.1,0.1");
        return jsonResponse([]);
      }

      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const [{ createTransitMotisInstances }, motis] = await Promise.all([
      import("@integrations/transit-motis/instances.js"),
      import("@motis-project/motis-client"),
    ]);
    const { motisLocalInstance, transitousInstance } = createTransitMotisInstances({
      localUrl: "http://local.example",
      transitousUrl: "https://cloud.example",
      transitousUserAgent: "OpenMapX-Test/1.0 (https://maps.example/contact)",
    });

    if (!transitousInstance) throw new Error("missing hosted client");
    const cloud = await motis.stops({
      client: transitousInstance.client,
      query: { max: "0.1,0.1", min: "0,0" },
    });
    const local = await motis.stops({
      client: motisLocalInstance.client,
      query: { max: "0.1,0.1", min: "0,0" },
    });

    expect(cloud.data).toEqual([]);
    expect(local.data).toEqual([]);

    const cloudRequest = getRequest(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
    const localRequest = getRequest(fetchMock.mock.calls[1]?.[0], fetchMock.mock.calls[1]?.[1]);

    expect(cloudRequest.url).toBe("https://cloud.example/api/v6/map/stops?max=0.1%2C0.1&min=0%2C0");
    expect(cloudRequest.headers.get("User-Agent")).toBe(
      "OpenMapX-Test/1.0 (https://maps.example/contact)",
    );
    expect(cloudRequest.signal).toBeInstanceOf(AbortSignal);

    expect(localRequest.url).toBe("http://local.example/api/v6/map/stops?max=0.1%2C0.1&min=0%2C0");
    expect(localRequest.signal).toBeInstanceOf(AbortSignal);
  });

  it("works with geocoding-motis and falls back from local to Transitous on local API errors", async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = getRequest(input, init);
      const url = new URL(request.url);

      if (url.pathname === "/api/v1/health") {
        expect(url.origin).toBe("http://local.example");
        return emptyResponse(200);
      }

      if (url.origin === "http://local.example" && url.pathname === "/api/v1/geocode") {
        expect(url.searchParams.get("text")).toBe("Berlin");
        expect(url.searchParams.get("language")).toBe("de");
        return jsonResponse({ message: "local unavailable" }, { status: 503 });
      }

      if (url.origin === "https://cloud.example" && url.pathname === "/api/v1/geocode") {
        expect(request.headers.get("User-Agent")).toMatch(/^Open-MapX\/[^ ]+ \(transit@.+\)$/);
        expect(url.searchParams.get("text")).toBe("Berlin");
        expect(url.searchParams.get("language")).toBe("de");
        return jsonResponse([
          {
            areas: [{ default: true, name: "Berlin" }],
            category: "station",
            houseNumber: "1",
            id: "stop:1",
            lat: 52.52,
            lon: 13.405,
            modes: ["RAIL"],
            name: "Berlin Hbf",
            score: 87,
            street: "Europaplatz",
            type: "STOP",
          },
        ]);
      }

      if (url.origin === "http://local.example" && url.pathname === "/api/v1/reverse-geocode") {
        expect(url.searchParams.get("place")).toBe("52.52,13.405");
        return jsonResponse([
          {
            areas: [{ default: true, name: "Berlin" }],
            category: "station",
            houseNumber: "1",
            id: "stop:1",
            lat: 52.52,
            lon: 13.405,
            modes: ["RAIL"],
            name: "Berlin Hbf",
            score: 87,
            street: "Europaplatz",
            type: "STOP",
          },
        ]);
      }

      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { createMotisGeocodingService } = await import(
      "@integrations/geocoding-motis/provider.js"
    );

    const motisGeocodingService = createMotisGeocodingService(
      fetchFixtureHttpClient((url, init) => fetch(url, init)),
      "http://local.example",
      "https://cloud.example",
    );

    const geocoded = await motisGeocodingService.geocode("Berlin", "de");
    const reversed = await motisGeocodingService.reverseGeocode(52.52, 13.405);

    expect(geocoded).toEqual([
      {
        confidence: 0.87,
        coordinates: [13.405, 52.52],
        id: "stop:1",
        label: "Berlin Hbf",
        rawCategory: "station",
        sourceIds: ["transitous"],
        type: "poi",
      },
    ]);
    expect(reversed).toEqual({
      address: "Europaplatz 1",
      city: "Berlin",
      sourceIds: ["motis"],
    });
  });
});
