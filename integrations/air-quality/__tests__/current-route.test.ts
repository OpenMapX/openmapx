import { airQualityCurrentResponseSchema } from "@openmapx/air-quality/api";
import type {
  AirQualityProvider,
  IntegrationContext,
  ProviderHealthSnapshot,
} from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import licenses from "../../overlay-air-quality/__fixtures__/license.json";
import locations from "../../overlay-air-quality/__fixtures__/location-detail.json";
import hours from "../../overlay-air-quality/__fixtures__/sensor-hours.json";
import { buildOpenAQEvidence } from "../../overlay-air-quality/provider";
import {
  openAQHoursResponseSchema,
  openAQLicensesResponseSchema,
  openAQLocationsResponseSchema,
} from "../../overlay-air-quality/schemas";
import { MemoryUpstreamRuntime } from "../../overlay-air-quality/test-helpers.js";
import { setup } from "../index.js";
import { evidence, fakeReply, integration } from "./fixtures.js";

const now = "2026-08-30T12:00:00.000Z";

function provider(getCurrent: AirQualityProvider["getCurrent"]): AirQualityProvider {
  return {
    id: "fixture-provider",
    sourceIds: ["fixture-source"],
    priority: 10,
    capabilities: new Set(["current", "pollutants"]),
    coverage: { bbox: [-180, -90, 180, 90] },
    getCurrent,
  };
}

function context(value: AirQualityProvider) {
  const ctx = createMockIntegrationContext({ id: "air-quality" });
  Object.assign(ctx, { getIntegrationsByDomain: () => [integration(value)] });
  return ctx as typeof ctx & IntegrationContext;
}

async function invoke(ctx: ReturnType<typeof context>, query: Record<string, string>) {
  setup(ctx);
  const handler = ctx.registered.routes.find(({ path }) => path === "/current")?.handler;
  if (!handler) throw new Error("current route missing");
  const output = fakeReply();
  await handler(routeRequest({ query }), output.reply);
  return output.state;
}

afterEach(() => vi.useRealTimers());

describe("canonical current route", () => {
  it("returns deterministic evidence and a local computed index", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const result = await invoke(context(provider(async () => [evidence({ at: now, value: 55 })])), {
      lat: "52.52",
      lng: "13.405",
    });
    expect(result.statusCode).toBe(200);
    expect(result.headers["Cache-Control"]).toBe("private, max-age=0");
    expect(result.payload).toMatchObject({
      status: "ok",
      jurisdiction: { countryCode: "DE", localStandardId: "eu-eea-current" },
      primaryEvidenceId: expect.stringMatching(/^obs_1_/),
      primaryIndexId: expect.stringMatching(/^idx_1_/),
      evidence: [{ sources: [{ sourceId: "fixture-source" }] }],
      meta: { providersCandidate: ["fixture-provider"], providersServed: ["fixture-provider"] },
    });
  });

  it("marks secondary-only evidence partial, including when that evidence is stale", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const secondary = evidence({
      at: "2026-08-30T09:00:00.000Z",
      providerId: "eccc-aqhi",
      sourceId: "eccc-aqhi-geomet",
      spatialId: "ECCC-FCWYG",
    });
    secondary.series = [];
    secondary.publishedIndices = [
      {
        indexId: "idx_1_1234567890123456789012345678901234567890123",
        methodId: "eccc-geomet-aqhi-observation-method-unspecified",
        methodRevision: "eccc-geomet-aqhi-collections-2026-08-30",
        claimedStandardId: null,
        value: 2.7,
        displayValue: "2.7",
        categoryId: "eccc-published-aqhi-method-unspecified",
        dominantPollutants: [],
      },
    ];
    secondary.spatial = {
      kind: "community",
      id: "ECCC-FCWYG",
      name: "Toronto Downtown",
      coordinates: [-79.3969444, 43.6758333],
      timeZone: null,
      distanceMeters: 1_200,
      stationClass: null,
      mobile: null,
      coversRequestedPoint: false,
      coverageMethod: "nearest-community",
    };

    const result = await invoke(context(provider(async () => [secondary])), {
      lat: "43.67",
      lng: "-79.39",
      country: "CA",
    });

    expect(result.payload).toMatchObject({
      status: "partial",
      primaryEvidenceId: null,
      primaryIndexId: null,
      evidence: [{ freshness: "stale" }],
      meta: { warnings: expect.arrayContaining(["stale_evidence"]) },
    });
  });

  it("uses HTTP 200 unavailable for valid no-data and reports policy exclusion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const ctx = context(provider(async () => []));
    Object.assign(ctx, {
      getDisallowedSourceIds: async () => new Set(["fixture-source"]),
    });
    const result = await invoke(ctx, { lat: "52.52", lng: "13.405" });
    expect(result.statusCode).toBe(200);
    expect(result.payload).toMatchObject({
      status: "unavailable",
      primaryEvidenceId: null,
      primaryIndexId: null,
      evidence: [],
      meta: {
        providersPolicyExcluded: ["fixture-provider"],
        warnings: ["policy_excluded"],
      },
    });
  });

  it("returns closed exact errors for invalid input and disabled domain", async () => {
    const invalid = await invoke(context(provider(async () => [])), { lat: "NaN", lng: "0" });
    expect(invalid).toMatchObject({
      statusCode: 400,
      payload: { code: "INVALID_QUERY", details: { parameter: "lat" } },
    });
    const ctx = context(provider(async () => []));
    Object.assign(ctx, { config: { enabled: false } });
    const disabled = await invoke(ctx, { lat: "0", lng: "0" });
    expect(disabled).toMatchObject({
      statusCode: 503,
      payload: { code: "DOMAIN_DISABLED" },
    });
  });

  it("reselects cached evidence and reports stale-if-error without changing its timestamps", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    let fail = false;
    const call = vi.fn(async () => {
      if (fail) throw new Error("offline");
      return [evidence({ at: now, value: 55 })];
    });
    let runtimeNow = Date.parse(now);
    const ctx = context(provider(call));
    const runtime = new MemoryUpstreamRuntime(() => runtimeNow);
    Object.assign(ctx, { upstreamRuntime: runtime });
    const first = await invoke(ctx, { lat: "52.52", lng: "13.405" });
    expect(first.payload).toMatchObject({ meta: { cache: "miss" } });
    expect([...runtime.values.keys()]).toContainEqual(
      expect.stringContaining("air-quality:current:v2:"),
    );

    fail = true;
    const fresh = await invoke(ctx, { lat: "52.52", lng: "13.405" });
    expect(fresh.payload).toMatchObject({ status: "ok", meta: { cache: "fresh" } });
    expect(call).toHaveBeenCalledTimes(1);

    runtimeNow += 20 * 60_000;
    vi.setSystemTime(runtimeNow);
    const stale = await invoke(ctx, { lat: "52.52", lng: "13.405" });
    expect(stale.payload).toMatchObject({
      status: "partial",
      evidence: [{ observedAt: now, freshness: "fresh" }],
      meta: {
        cache: "stale",
        warnings: expect.arrayContaining(["stale_cache", "partial_providers"]),
      },
    });
    for (const reply of [fresh, stale]) {
      const received = airQualityCurrentResponseSchema.parse(
        JSON.parse(JSON.stringify(reply.payload)),
      );
      expect(received.evidence[0]?.sources).toEqual(evidence({ at: now }).sources);
    }
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("reuses a fresh point response when the provider circuit opens after caching", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const call = vi.fn(async () => [evidence({ at: now, value: 55 })]);
    const ctx = context(provider(call));
    let circuitOpen = false;
    const snapshot = (): ProviderHealthSnapshot => ({
      state: circuitOpen ? "open" : "healthy",
      successCount: 0,
      failureCount: 0,
      countedFailureCount: 0,
      consecutiveSuccesses: 0,
      consecutiveFailures: 0,
      windowFailureRate: null,
      emaLatencyMs: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastFailureOutcome: null,
      lastOperatorMessage: null,
      retryAt: null,
      ownsHalfOpenProbe: false,
    });
    Object.assign(ctx, {
      upstreamRuntime: new MemoryUpstreamRuntime(() => Date.parse(now)),
      providerHealth: {
        getSnapshot: vi.fn(async () => snapshot()),
        recordSuccess: vi.fn(async () => undefined),
        recordFailure: vi.fn(async () => undefined),
      },
    });

    const first = await invoke(ctx, { lat: "52.52", lng: "13.405" });
    circuitOpen = true;
    const cached = await invoke(ctx, { lat: "52.52", lng: "13.405" });

    expect(call).toHaveBeenCalledTimes(1);
    expect(first.payload).toMatchObject({ status: "ok", meta: { cache: "miss" } });
    expect(cached.payload).toMatchObject({
      status: "partial",
      primaryEvidenceId: expect.stringMatching(/^obs_1_/),
      meta: {
        cache: "fresh",
        providersFailed: [{ providerId: "fixture-provider", code: "provider_unhealthy" }],
        warnings: expect.arrayContaining(["partial_providers"]),
      },
    });
    expect(cached.payload).not.toMatchObject({ meta: { warnings: ["stale_cache"] } });
  });

  it("coalesces 50 concurrent cold requests into one upstream call and isolates caller abort", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    let releaseUpstream: (() => void) | undefined;
    const getCurrent = vi.fn(
      () =>
        new Promise<ReturnType<typeof evidence>[]>((resolve) => {
          releaseUpstream = () => resolve([evidence({ at: now, value: 55 })]);
        }),
    );
    const ctx = context(provider(getCurrent));
    Object.assign(ctx, { upstreamRuntime: new MemoryUpstreamRuntime(() => Date.parse(now)) });
    setup(ctx);
    const handler = ctx.registered.routes.find(({ path }) => path === "/current")?.handler;
    if (!handler) throw new Error("current route missing");

    const aborted = new AbortController();
    const abortedReply = fakeReply();
    const abortedPromise = handler(
      routeRequest({ query: { lat: "52.52", lng: "13.405" }, signal: aborted.signal }),
      abortedReply.reply,
    );
    const siblingReplies = Array.from({ length: 49 }, () => fakeReply());
    const siblingPromises = siblingReplies.map((out) =>
      handler(routeRequest({ query: { lat: "52.52", lng: "13.405" } }), out.reply),
    );

    await vi.waitFor(() => expect(releaseUpstream).toBeDefined());
    aborted.abort(new Error("client_disconnected"));
    await abortedPromise;
    expect(abortedReply.state.statusCode).toBe(502);

    releaseUpstream?.();
    await Promise.all(siblingPromises);

    expect(getCurrent).toHaveBeenCalledTimes(1);
    for (const out of siblingReplies) {
      expect(out.state.statusCode).toBe(200);
      expect(out.state.payload).toMatchObject({ status: "ok" });
    }
  });
});

it("rejects two competing terms within one provider observation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const input = evidence({ at: now });
  input.sources.push(...input.sources.map((source) => ({ ...source, attribution: "Conflicting" })));
  const result = await invoke(context(provider(async () => [input])), {
    lat: "52.52",
    lng: "13.405",
  });
  expect(result.payload).toMatchObject({ status: "unavailable", evidence: [] });
});

it("keeps the dated originator and service together through the strict OpenAQ response", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const station = openAQLocationsResponseSchema.parse(locations).results[0];
  const sensor = station?.sensors[0];
  const grant = openAQLicensesResponseSchema.parse(licenses).results[0];
  if (!station || !sensor || !grant) throw new Error("Incomplete OpenAQ fixtures");
  station.licenses = [
    {
      id: grant.id,
      name: "CC BY 4.0",
      attribution: { name: "Station notice", url: "https://example.test/credit" },
      dateFrom: "2026-08-30",
    },
  ];
  const record = buildOpenAQEvidence(
    station,
    [{ sensor, hours: openAQHoursResponseSchema.parse(hours).results }],
    { catalog: new Map([[grant.id, grant]]) },
  );
  if (!record) throw new Error("Missing observation");
  const ctx = context({ ...provider(async () => [record]), id: "openaq", sourceIds: ["openaq"] });
  const result = await invoke(ctx, { lat: "35.1353", lng: "-106.584702" });
  const serialized = airQualityCurrentResponseSchema.parse(
    JSON.parse(JSON.stringify(result.payload)),
  );
  expect(serialized.evidence[0]?.sources).toMatchObject([
    {
      sourceId: "openaq",
      owner: null,
      attribution: "Station notice",
      licensing: {
        bindings: [{ scope: "service" }, { scope: "data", license: { url: grant.sourceUrl } }],
      },
    },
  ]);
});
