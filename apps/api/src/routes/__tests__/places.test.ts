import { request as httpRequest } from "node:http";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import * as placeIds from "@openmapx/place-ids";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, assert, beforeAll, describe, expect, it, vi } from "vitest";
import {
  enterProviderRequest,
  installProviderAccess,
  providerNamespace,
} from "../../services/provider-access";

/** Complete controlled Commons fixture; licensing tests elsewhere keep unknown files unknown. */
function licensedPhoto<
  T extends {
    url: string;
    source: string;
    author?: string;
    licensing?: import("@openmapx/mobility-core/licensing").Licensing;
    pageUrl?: string;
  },
>(photo: T) {
  const image = new URL(photo.url);
  const filename =
    image.pathname.match(/\/[a-f0-9]\/[a-f0-9]{2}\/([^/]+)/)?.[1] ??
    image.pathname.split("/").at(-1) ??
    "Photo.jpg";
  return {
    ...photo,
    source: "wikimedia-commons",
    author: photo.author ?? "Controlled fixture creator",
    licensing:
      photo.licensing ??
      licensingFromDeclaration("CC-BY-4.0", undefined, "Commons file", "imagery"),
    pageUrl: photo.pageUrl ?? `https://commons.wikimedia.org/wiki/File:${filename}`,
  };
}

// Mock nominatim lookup service

const mockLookupByOsmRef = vi.fn();
const mockLookupByCoords = vi.fn();
const mockLookupByNameAndCoords = vi.fn();
const mockLookupByOsmFilters = vi.fn();
const mockLookupAddressByCoords = vi.fn();
const mockFetchOsmBoundary = vi.fn();
const mockPlaceIndexVersion = vi.fn();

vi.mock("../../../../../integrations/geocoding/place-lookup.js", () => ({
  lookupByOsmRef: mockLookupByOsmRef,
  lookupByCoords: mockLookupByCoords,
  lookupByNameAndCoords: mockLookupByNameAndCoords,
  lookupByOsmFilters: mockLookupByOsmFilters,
  lookupAddressByCoords: mockLookupAddressByCoords,
  fetchOsmBoundary: mockFetchOsmBoundary,
  placeIndexVersion: mockPlaceIndexVersion,
}));

const localIndex = vi.hoisted(() => ({ active: false }));
vi.mock("@openmapx/integration-framework", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isGeorsActive: () => localIndex.active,
}));

// Mock knowledge service

const mockGetPlaceKnowledge = vi.fn();

vi.mock("../../services/knowledge/index.js", () => ({
  getPlaceKnowledge: mockGetPlaceKnowledge,
}));

// Mock photo service

const mockSearchHeroPhotos = vi.fn().mockResolvedValue([]);

// Provider choice stays real, so the data-use policy's integration gate is exercised.
vi.mock("@integrations/photos/orchestrator", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  searchHeroPhotos: mockSearchHeroPhotos,
}));

const gatedIntegrations = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock("../../services/data-use-policy.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getGatedIntegrationIds: async () => gatedIntegrations.ids,
}));

// Mock reviews orchestrator — `fetchAggregate` would otherwise hit the
// real Mangrove service via safeAggregate on every `/places/:id` call.
const mockFetchAggregate = vi.fn().mockResolvedValue(null);

vi.mock("@integrations/reviews/orchestrator", () => ({
  getReviewProviders: vi.fn().mockReturnValue([]),
  fetchAggregate: mockFetchAggregate,
}));

const ratingCatalogue = vi.hoisted(() => ({
  receipts: [] as import("@openmapx/mobility-core/attribution").Attribution[],
}));
vi.mock("../../services/attribution/index.js", () => ({
  getAttributionIndex: () => ({ list: () => ratingCatalogue.receipts }),
}));
const mockIsIntegrationScheme = vi.fn().mockReturnValue(false);
const mockIsEnabledIntegrationScheme = vi.fn().mockReturnValue(false);
vi.mock("../../integration-host.js", () => ({
  getAllIntegrations: vi.fn().mockReturnValue([]),
  getIntegrationsByDomain: vi.fn().mockReturnValue([]),
  getProviderOrder: vi.fn().mockReturnValue([]),
  isIntegrationScheme: (scheme: string) => mockIsIntegrationScheme(scheme),
  isEnabledIntegrationScheme: (scheme: string) => mockIsEnabledIntegrationScheme(scheme),
}));

// Mock DB RIS service

const mockLookupDbStation = vi.fn();

vi.mock("@integrations/geocoding-db-ris/provider.js", () => ({
  lookupDbStation: mockLookupDbStation,
}));

// Mock review links

const mockBuildReviewLinks = vi.fn();

vi.mock("../../services/review-links.js", () => ({
  buildReviewLinks: mockBuildReviewLinks,
}));

// Mock cache

const mockWithCache = vi.fn(
  (_key: string, _ttl: number, fn: () => unknown, _options?: { ttlFor?: () => number }) => fn(),
);
const mockHashKey = vi.fn((prefix: string, data: unknown) => `${prefix}:${JSON.stringify(data)}`);
const mockCacheGet = vi.fn().mockResolvedValue(null);
vi.mock("../../utils/cache.js", () => ({
  cacheGet: mockCacheGet,
  hashKey: mockHashKey,
  withCache: mockWithCache,
  TTL: { incomplete: 300, places: { detail: 86400 }, photos: 3600 },
}));

const mockAmbientPlace = vi.fn().mockResolvedValue(null);
vi.mock("@openmapx/core/ambient-places-server", () => ({
  readAmbientPlaceByGers: (...args: unknown[]) => mockAmbientPlace(...args),
}));

const { placesRoute } = await import("../places.js");

// App setup

let app: FastifyInstance;

beforeAll(async () => {
  // Register the built-in scheme resolvers the route depends on. In the
  // running server these register themselves from each integration's
  // setup() during initIntegrations; the test boots the route in
  // isolation, so we wire them directly here.
  placeIds.registerPlaceResolver("osm", async (value, ctx) => {
    const match = value.match(/^(node|way|relation)\/(\d+)/);
    if (!match) return null;
    const [, osmType, osmId] = match;
    return mockLookupByOsmRef(osmType, osmId, `osm:${value}`, ctx.lang);
  });
  placeIds.registerPlaceResolver("eva", async (value, ctx) => {
    if (!/^\d+$/.test(value)) return null;
    return mockLookupDbStation(value, ctx.lang);
  });

  app = Fastify({ logger: false });
  await app.register(placesRoute);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

afterEach(() => {
  vi.useRealTimers();
  ratingCatalogue.receipts = [];
  vi.clearAllMocks();
  mockFetchAggregate.mockReset().mockResolvedValue(null);
  mockSearchHeroPhotos.mockReset().mockResolvedValue([]);
  gatedIntegrations.ids = new Set();
});

/** Two loaded photo integrations; the test decides which the policy gates. */
async function withPhotoIntegrations(run: () => Promise<void>) {
  const host = await import("../../integration-host.js");
  const photoIntegration = (id: string, providerId: string) => ({
    id,
    manifest: { id, domains: ["photos"] },
    providers: new Map([["photos", [{ id: providerId, name: providerId, search: vi.fn() }]]]),
  });
  vi.mocked(host.getProviderOrder).mockReturnValue(["photos-acme", "photos-other"]);
  vi.mocked(host.getIntegrationsByDomain).mockImplementation(((domain: string) =>
    domain === "photos"
      ? [photoIntegration("photos-acme", "acme"), photoIntegration("photos-other", "other")]
      : []) as never);
  try {
    await run();
  } finally {
    vi.mocked(host.getProviderOrder).mockReturnValue([]);
    vi.mocked(host.getIntegrationsByDomain).mockReturnValue([]);
  }
}

/** The provider ids `searchHeroPhotos` was handed, per call. */
function heroProviderIds(): string[][] {
  return mockSearchHeroPhotos.mock.calls.map((call) =>
    (call[1] as Array<{ id: string }>).map((provider) => provider.id),
  );
}

/** The cache keys `hashKey` built for `prefix`, in call order. */
function keysFor(prefix: string): string[] {
  return mockHashKey.mock.results
    .map((result) => result.value as string)
    .filter((key) => key.startsWith(`${prefix}:`));
}

// Fixtures

const MOCK_PLACE = {
  id: "osm:node/12345",
  primaryScheme: "osm",
  ids: { osm: "node/12345" },
  name: "Brandenburg Gate",
  address: "Pariser Platz, Berlin",
  lat: 52.5163,
  lng: 13.3777,
  coordinates: [13.3777, 52.5163] as [number, number],
  osmTags: { tourism: "attraction", name: "Brandenburger Tor" },
};

const MOCK_ENRICHMENT = {
  description: "Famous landmark in Berlin",
  wikipediaUrl: "https://en.wikipedia.org/wiki/Brandenburg_Gate",
  photos: [],
  externalIds: { wikidata: "Q82425" },
};

const MOCK_REVIEW_LINKS = [{ platform: "google", url: "https://google.com/maps/place/..." }];

const MOCK_DB_STATION = {
  id: "eva:8011160",
  primaryScheme: "eva",
  ids: { eva: "8011160" },
  name: "Berlin Hbf",
  address: "Berlin Hbf",
  coordinates: [13.369, 52.525] as [number, number],
};

describe("POST /places/card-enrichment", () => {
  const place = {
    id: "osm:way/20470246",
    name: "Aachener Dom",
    coordinates: [6.0839593, 50.7747522],
    photoTags: { wikimedia_commons: "File:Around_Aachener_Dom.JPG" },
  };

  it("starts queued card jobs in their original policy scope", async () => {
    const { enrichCard } = await import("../../services/place-details/card-cache.js");
    const snapshot = {
      revision: ":first",
      ready: true,
      localOnly: false,
      approved: new Set<string>(),
      enabled: new Set<string>(),
      denied: new Set<string>(),
      blocked: new Set<string>(),
    };
    const dispose = installProviderAccess(() => snapshot);
    const pending = Promise.withResolvers<void>();
    const revisions: string[] = [];
    mockFetchAggregate.mockImplementation(async () => {
      revisions.push(providerNamespace());
      await pending.promise;
      return null;
    });
    const results: Promise<unknown>[] = [];
    function start(id: string) {
      enterProviderRequest(() => {
        results.push(
          enrichCard({ ...place, name: id, coordinates: [6, 50], fields: ["rating"] }, undefined, {
            client: "scope-test",
            deadlineAt: Date.now() + 5000,
            signal: new AbortController().signal,
          }),
        );
      });
    }
    try {
      for (let i = 0; i < 4; i++) start(`initial-${i}`);
      await vi.waitFor(() => expect(revisions).toHaveLength(4));
      snapshot.revision = ":second";
      start("queued");
      await vi.waitFor(() => expect(mockCacheGet).toHaveBeenCalledTimes(5));
      pending.resolve();
      await Promise.all(results);
      expect(revisions.at(4)).toBe(":second");
    } finally {
      pending.resolve();
      await Promise.all(results);
      dispose();
    }
  });

  it("isolates pending cards and place details and reads only current cache entries", async () => {
    const snapshot = {
      revision: ":first",
      ready: true,
      localOnly: false,
      approved: new Set<string>(),
      enabled: new Set<string>(),
      denied: new Set<string>(),
      blocked: new Set<string>(),
    };
    const dispose = installProviderAccess(() => snapshot);
    const pending = Promise.withResolvers<void>();
    const card = () =>
      app
        .inject({ method: "POST", url: "/places/card-enrichment", payload: { places: [place] } })
        .then((r) => r.statusCode);
    const detail = () =>
      app.inject({ method: "GET", url: "/places/osm%3Anode%2F12345" }).then((r) => r.statusCode);
    mockFetchAggregate.mockImplementationOnce(async () => {
      await pending.promise;
      return null;
    });
    mockSearchHeroPhotos.mockImplementationOnce(async () => {
      await pending.promise;
      return [];
    });
    mockLookupByOsmRef
      .mockImplementationOnce(async () => {
        await pending.promise;
        return MOCK_PLACE;
      })
      .mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue(MOCK_ENRICHMENT);
    const first = Promise.all([card(), detail()]);
    try {
      await vi.waitFor(() => {
        expect(mockFetchAggregate).toHaveBeenCalled();
        expect(mockSearchHeroPhotos).toHaveBeenCalled();
        expect(mockLookupByOsmRef).toHaveBeenCalled();
      });
      expect(mockCacheGet.mock.calls.every(([key]) => key.endsWith(":first"))).toBe(true);
      snapshot.revision = ":second";
      const second = Promise.all([card(), detail()]);
      await vi.waitFor(() => {
        expect(mockLookupByOsmRef).toHaveBeenCalledTimes(2);
        expect(mockFetchAggregate.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(mockSearchHeroPhotos.mock.calls.length).toBeGreaterThanOrEqual(2);
      });
      expect(await second).toEqual([200, 200]);
    } finally {
      pending.resolve();
      await first;
      dispose();
    }
  });

  it("validates a nonempty unique field subset and only runs requested fields", async () => {
    for (const fields of [[], ["photo", "photo"], ["other"], "photo"]) {
      const invalid = await app.inject({
        method: "POST",
        url: "/places/card-enrichment",
        payload: { places: [{ ...place, fields }] },
      });
      expect(invalid.statusCode).toBe(400);
    }
    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: { places: [{ ...place, fields: ["rating"] }] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      results: [{ id: place.id, outcomes: { rating: { status: "absent" } } }],
    });
    expect(mockSearchHeroPhotos).not.toHaveBeenCalled();
  });

  it("asks no photo provider of a disallowed integration and does not replay its cached card photo", async () => {
    await withPhotoIntegrations(async () => {
      const request = {
        method: "POST" as const,
        url: "/places/card-enrichment",
        payload: { places: [{ ...place, fields: ["photo"] }] },
      };
      await app.inject(request);
      gatedIntegrations.ids = new Set(["photos-acme"]);
      await app.inject(request);
      expect(heroProviderIds()).toEqual([["acme", "other"], ["other"]]);
      const [allowed, gated] = keysFor("cache:card-photo:v3");
      expect(gated).toBeDefined();
      expect(gated).not.toBe(allowed);
    });
  });

  it("reports a transient photo failure without hiding a successful rating or caching absence", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mockSearchHeroPhotos.mockRejectedValueOnce(new Error("network unavailable"));
    mockFetchAggregate.mockResolvedValue({ stars: 4, count: 5, ratedCount: 5, source: "mangrove" });
    const request = {
      method: "POST" as const,
      url: "/places/card-enrichment",
      payload: { places: [place] },
    };
    const first = await app.inject(request);
    expect(first.json().results[0]).toEqual({
      id: place.id,
      rating: { stars: 4, count: 5, source: "mangrove", contributors: [] },
      outcomes: {
        photo: { status: "failed", retryAfterMs: expect.any(Number) },
        rating: { status: "available" },
      },
    });
    mockSearchHeroPhotos.mockResolvedValueOnce([
      licensedPhoto({
        url: "https://upload.wikimedia.org/wikipedia/commons/a/aa/Recovered.jpg",
        source: "wikimedia",
      }),
    ]);
    const second = await app.inject(request);
    expect(second.json().results[0].outcomes.photo.status).toBe("failed");
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2100);
    const third = await app.inject(request);
    expect(third.json().results[0].outcomes.photo).toEqual({ status: "available" });
  });

  it("honors provider Retry-After when a strict photo provider fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mockSearchHeroPhotos.mockImplementationOnce(async (_tags, _providers, options) => {
      options.onError(Object.assign(new Error("busy"), { status: 429, retryAfterMs: 12000 }));
      return [];
    });
    const request = {
      method: "POST" as const,
      url: "/places/card-enrichment",
      payload: { places: [{ ...place, id: "osm:node/999900", fields: ["photo"] }] },
    };
    const response = await app.inject(request);
    expect(response.json().results[0].outcomes.photo).toEqual({
      status: "failed",
      retryAfterMs: 12000,
    });
    vi.setSystemTime(Date.now() + 9000);
    const early = await app.inject(request);
    expect(early.json().results[0].outcomes.photo).toEqual({
      status: "failed",
      retryAfterMs: 3000,
    });
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 3001);
    await app.inject(request);
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(2);
  });

  it("keeps a transient failure retryable when another photo source returns a permanent error", async () => {
    mockSearchHeroPhotos.mockImplementationOnce(async (_tags, _providers, options) => {
      options.onError(Object.assign(new Error("missing"), { status: 404 }));
      options.onError(Object.assign(new Error("upstream unavailable"), { status: 503 }));
      return [];
    });
    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: { places: [{ ...place, id: "osm:node/999901", fields: ["photo"] }] },
    });
    expect(response.json().results[0].outcomes.photo).toMatchObject({
      status: "failed",
      retryAfterMs: expect.any(Number),
    });
  });

  // Start the injected request and wait for provider admission before advancing
  // the clock. The queue, provider cancellation and response all run normally.
  async function atCardDeadline(
    payload: { places: unknown[] },
    provider: ReturnType<typeof vi.fn>,
    calls = 1,
  ) {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const answer = Promise.resolve(
      app.inject({ method: "POST", url: "/places/card-enrichment", payload }),
    );
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(calls), { interval: 1 });
    await vi.advanceTimersByTimeAsync(provider === mockFetchAggregate ? 1_500 : 5_500);
    return answer;
  }

  it("aborts timed-out rating work after one provider call", async () => {
    let aborted = false;
    mockFetchAggregate.mockImplementation(
      (_subject, _providers, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(options.signal.reason);
            },
            { once: true },
          );
        }),
    );
    const payload = { places: [{ ...place, name: "Deadline fixture", fields: ["rating"] }] };
    const first = await atCardDeadline(payload, mockFetchAggregate);
    expect(first.json().results[0].outcomes.rating).toMatchObject({
      status: "failed",
      retryAfterMs: expect.any(Number),
    });
    expect(aborted).toBe(true);
    expect(mockFetchAggregate).toHaveBeenCalledTimes(1);
  });

  it("returns a tagged photo with its credit and a qualifying provider-sourced rating", async () => {
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Around_Aachener_Dom.JPG",
      thumbnailUrl:
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Around_Aachener_Dom.JPG/800px.jpg",
      source: "wikimedia",
      author: "Draupnir3",
      licensing: licensingFromDeclaration("CC BY-SA 3.0", undefined),
      pageUrl: "https://commons.wikimedia.org/wiki/File:Around_Aachener_Dom.JPG",
    });
    mockSearchHeroPhotos.mockResolvedValueOnce([photo]);
    mockFetchAggregate.mockResolvedValueOnce({
      stars: 4.25,
      count: 14,
      ratedCount: 12,
      source: "mangrove",
    });

    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: { places: [place] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      results: [
        {
          id: place.id,
          photo,
          rating: { stars: 4.25, count: 12, source: "mangrove", contributors: [] },
          outcomes: { photo: { status: "available" }, rating: { status: "available" } },
        },
      ],
    });
  });

  it("never offers a camera still as a place photo while camera hosts are declared", async () => {
    const { setCameraMediaSources } = await import("../image-hosts.js");
    setCameraMediaSources([
      { sourceId: "fi-digitraffic-cameras", mediaHosts: ["weathercam.digitraffic.fi"] },
    ]);
    try {
      mockSearchHeroPhotos.mockResolvedValueOnce([
        {
          url: "https://weathercam.digitraffic.fi/C0150301.jpg",
          source: "wikimedia",
          author: "Fintraffic",
          licensing: licensingFromDeclaration("CC BY 4.0", undefined),
        },
      ]);

      const response = await app.inject({
        method: "POST",
        url: "/places/card-enrichment",
        payload: { places: [{ ...place, id: "osm:node/999902", fields: ["photo"] }] },
      });

      expect(response.statusCode).toBe(200);
      const [result] = response.json().results;
      expect(result.photo).toBeUndefined();
      expect(result.outcomes.photo).toEqual({ status: "absent" });
    } finally {
      setCameraMediaSources([]);
    }
  });

  it("keeps a hero photo and rating when knowledge lookup fails", async () => {
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Dom.jpg",
      source: "wikimedia",
      author: "Aachen photographer",
    });
    mockSearchHeroPhotos.mockResolvedValueOnce([photo]);
    mockGetPlaceKnowledge.mockRejectedValueOnce(new Error("knowledge unavailable"));
    mockFetchAggregate.mockResolvedValueOnce({
      stars: 4,
      count: 6,
      ratedCount: 4,
      source: "mangrove",
    });

    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: { places: [{ ...place, photoTags: { ...place.photoTags, wikidata: "Q123" } }] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().results[0]).toEqual({
      id: place.id,
      photo,
      rating: { stars: 4, count: 4, source: "mangrove", contributors: [] },
      outcomes: { photo: { status: "available" }, rating: { status: "available" } },
    });
  });

  it("uses a place-level Wikidata knowledge photo when no hero tag returns one", async () => {
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Dom-P18.jpg",
      source: "wikidata",
      author: "Commons contributor",
      licensing: licensingFromDeclaration("CC BY-SA 4.0", undefined),
      pageUrl: "https://commons.wikimedia.org/wiki/File:Dom-P18.jpg",
    });
    mockSearchHeroPhotos.mockResolvedValueOnce([]);
    mockGetPlaceKnowledge.mockResolvedValueOnce({ photos: [photo] });
    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: { places: [{ ...place, photoTags: { wikidata: "Q5908" } }] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      results: [
        {
          id: place.id,
          photo,
          outcomes: { photo: { status: "available" }, rating: { status: "absent" } },
        },
      ],
    });
  });

  it.each([
    { places: Array.from({ length: 9 }, (_, index) => ({ ...place, id: `osm:node/${index}` })) },
    { places: [place, place] },
    { places: [{ ...place, coordinates: [181, 50] }] },
    { places: [{ ...place, photoTags: { image: "javascript:alert(1)" } }] },
    { places: [{ ...place, photoTags: { image: "File:" } }] },
    { places: [{ ...place, photoTags: { ...place.photoTags, "image:2": "File:Other.jpg" } }] },
    { places: [{ ...place, photoTags: { wikipedia: "localhost/:Article" } }] },
    { places: [{ ...place, photoTags: { wikipedia: "de:" } }] },
    { places: [{ ...place, photoTags: { wikipedia: "Article" } }], lang: "localhost/" },
  ])("rejects oversized or invalid input before provider work: %j", async (payload) => {
    const response = await app.inject({ method: "POST", url: "/places/card-enrichment", payload });
    expect(response.statusCode).toBe(400);
    expect(mockSearchHeroPhotos).not.toHaveBeenCalled();
    expect(mockGetPlaceKnowledge).not.toHaveBeenCalled();
    expect(mockFetchAggregate).not.toHaveBeenCalled();
  });

  it("requires at least three rated reviews and a known rated sample size", async () => {
    mockFetchAggregate
      .mockResolvedValueOnce({ stars: 4, count: 3, ratedCount: 1, source: "mangrove" })
      .mockResolvedValueOnce({ stars: 4, count: 6, source: "other-provider" })
      .mockResolvedValueOnce({ stars: 4, count: 5, ratedCount: 3, source: "mangrove" });
    const requests = ["One", "Unknown", "Three"].map((name, index) =>
      app.inject({
        method: "POST",
        url: "/places/card-enrichment",
        payload: { places: [{ ...place, id: `osm:node/${index + 1}`, name, photoTags: {} }] },
      }),
    );
    const responses = await Promise.all(requests);
    expect(responses.map((response) => response.json().results[0])).toEqual([
      { id: "osm:node/1", outcomes: { photo: { status: "absent" }, rating: { status: "absent" } } },
      { id: "osm:node/2", outcomes: { photo: { status: "absent" }, rating: { status: "absent" } } },
      {
        id: "osm:node/3",
        rating: { stars: 4, count: 3, source: "mangrove", contributors: [] },
        outcomes: { photo: { status: "absent" }, rating: { status: "available" } },
      },
    ]);
  });

  it("omits unsupported images and unqualified ratings without placeholder fields", async () => {
    mockSearchHeroPhotos.mockResolvedValueOnce([
      { url: "https://evil.example/unsafe.jpg", source: "osm" },
      {
        url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/De-Aachen.ogg",
        source: "wikimedia",
        pageUrl: "https://commons.wikimedia.org/wiki/File:De-Aachen.ogg",
      },
    ]);
    mockFetchAggregate.mockResolvedValueOnce({ stars: 4.5, count: 2, source: "mangrove" });

    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: { places: [place] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      results: [
        { id: place.id, outcomes: { photo: { status: "absent" }, rating: { status: "absent" } } },
      ],
    });
  });

  it("isolates cached photo results by every tag used for the lookup", async () => {
    const cache = new Map<string, Promise<unknown>>();
    mockWithCache.mockImplementation((key: string, _ttl: number, fn: () => unknown) => {
      if (!cache.has(key)) cache.set(key, Promise.resolve().then(fn));
      return cache.get(key);
    });
    mockSearchHeroPhotos.mockImplementation(async (tags: Record<string, string>) => [
      licensedPhoto({
        url:
          tags.image === "File:First.jpg"
            ? "https://upload.wikimedia.org/wikipedia/commons/a/aa/First.jpg"
            : "https://upload.wikimedia.org/wikipedia/commons/b/bb/Second.jpg",
        source: "osm",
      }),
    ]);
    try {
      const first = await app.inject({
        method: "POST",
        url: "/places/card-enrichment",
        payload: { places: [{ ...place, photoTags: { image: "File:First.jpg" } }] },
      });
      const second = await app.inject({
        method: "POST",
        url: "/places/card-enrichment",
        payload: { places: [{ ...place, photoTags: { image: "File:Second.jpg" } }] },
      });
      expect(first.json().results[0].photo.url).toContain("First.jpg");
      expect(second.json().results[0].photo.url).toContain("Second.jpg");
      expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(2);
    } finally {
      mockWithCache.mockImplementation((_key: string, _ttl: number, fn: () => unknown) => fn());
    }
  });

  it("shares in-flight results for identical places and uses source-specific cache lifetimes", async () => {
    const cache = new Map<string, Promise<unknown>>();
    mockWithCache.mockImplementation((key: string, _ttl: number, fn: () => unknown) => {
      if (!cache.has(key)) cache.set(key, Promise.resolve().then(fn));
      return cache.get(key);
    });
    mockSearchHeroPhotos.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return [];
    });
    try {
      const request = {
        method: "POST" as const,
        url: "/places/card-enrichment",
        payload: { places: [place] },
      };
      const [first, second] = await Promise.all([app.inject(request), app.inject(request)]);
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1);
      expect(mockFetchAggregate).toHaveBeenCalledTimes(1);
      expect(mockWithCache.mock.calls).toEqual(
        expect.arrayContaining([
          expect.arrayContaining([expect.stringMatching(/^cache:card-photo:/), 3600]),
          expect.arrayContaining([
            expect.stringMatching(/^cache:card-rating:v3-contributors:/),
            600,
          ]),
        ]),
      );
    } finally {
      mockWithCache.mockImplementation((_key: string, _ttl: number, fn: () => unknown) => fn());
    }
  });

  it("caches empty photo and rating summaries across repeat requests", async () => {
    const cache = new Map<string, unknown>();
    mockWithCache.mockImplementation(async (key: string, _ttl: number, fn: () => unknown) => {
      const cached = cache.get(key);
      if (cached !== undefined && cached !== null) return cached;
      const value = await fn();
      cache.set(key, value);
      return value;
    });
    mockSearchHeroPhotos.mockResolvedValue([]);
    mockFetchAggregate.mockResolvedValue({ stars: 0, count: 0 });
    try {
      const request = {
        method: "POST" as const,
        url: "/places/card-enrichment",
        payload: { places: [place] },
      };
      const first = await app.inject(request);
      const second = await app.inject(request);
      expect(first.json()).toEqual({
        results: [
          { id: place.id, outcomes: { photo: { status: "absent" }, rating: { status: "absent" } } },
        ],
      });
      expect(second.json()).toEqual(first.json());
      expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1);
      expect(mockFetchAggregate).toHaveBeenCalledTimes(1);
    } finally {
      mockWithCache.mockImplementation((_key: string, _ttl: number, fn: () => unknown) => fn());
    }
  });

  it("skips an invalid thumbnail and retains the next usable tagged photo", async () => {
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/b/bb/Good.jpg",
      source: "wikimedia",
      author: "Author",
    });
    mockSearchHeroPhotos.mockResolvedValueOnce([
      {
        url: "https://upload.wikimedia.org/wikipedia/commons/a/aa/Bad.jpg",
        thumbnailUrl: "https://evil.example/Bad.jpg",
        source: "wikimedia",
      },
      photo,
    ]);
    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: { places: [place] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().results[0].photo).toEqual(photo);
  });

  it("caps photo work at four jobs across simultaneous batches", async () => {
    let active = 0;
    let maximum = 0;
    mockSearchHeroPhotos.mockImplementation(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return [];
    });
    const makeBatch = (start: number) => ({
      places: Array.from({ length: 8 }, (_, index) => ({
        ...place,
        id: `osm:node/${start + index}`,
      })),
    });
    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: "/places/card-enrichment", payload: makeBatch(100) }),
      app.inject({ method: "POST", url: "/places/card-enrichment", payload: makeBatch(200) }),
    ]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(maximum).toBeLessThanOrEqual(4);
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(16);
  });

  it("caps unfinished legacy rating work after deadlines", async () => {
    const pending: Array<() => void> = [];
    mockFetchAggregate.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve(null));
        }),
    );
    const payload = {
      places: Array.from({ length: 5 }, (_, index) => ({
        ...place,
        id: `osm:node/${880000 + index}`,
        name: `Unfinished ${index}`,
        fields: ["rating"],
      })),
    };
    try {
      const response = await atCardDeadline(payload, mockFetchAggregate, 4);
      expect(response.statusCode).toBe(200);
      expect(response.json().results.map((result: { id: string }) => result.id)).toEqual(
        payload.places.map((item) => item.id),
      );
      expect(
        response
          .json()
          .results.every(
            (result: { outcomes: { rating: { status: string } } }) =>
              result.outcomes.rating.status === "failed",
          ),
      ).toBe(true);
      expect(mockFetchAggregate).toHaveBeenCalledTimes(4);
    } finally {
      for (const resolve of pending) resolve();
    }
  });

  it("retains a completed knowledge photo when a legacy hero provider misses the deadline", async () => {
    let finishHero!: (photos: unknown[]) => void;
    mockSearchHeroPhotos.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishHero = resolve;
        }),
    );
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/aa/Knowledge.jpg",
      source: "wikidata",
    });
    mockGetPlaceKnowledge.mockResolvedValue({ photos: [photo] });
    try {
      const response = await atCardDeadline(
        {
          places: [
            { ...place, id: "osm:node/880100", photoTags: { wikidata: "Q42" }, fields: ["photo"] },
          ],
        },
        mockSearchHeroPhotos,
      );
      expect(response.json().results[0]).toMatchObject({
        photo,
        outcomes: { photo: { status: "available" } },
      });
    } finally {
      finishHero?.([]);
    }
  });

  it("retains an incremental hero photo while a sibling share preview hangs", async () => {
    let finishHero!: (photos: unknown[]) => void;
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/aa/Provider.jpg",
      source: "wikimedia",
    });
    mockSearchHeroPhotos.mockImplementation((_tags, _providers, options) => {
      options.onPhotos([photo]);
      return new Promise((resolve) => {
        finishHero = resolve;
      });
    });
    try {
      const response = await atCardDeadline(
        { places: [{ ...place, id: "osm:node/880101", fields: ["photo"] }] },
        mockSearchHeroPhotos,
      );
      expect(response.json().results[0]).toMatchObject({
        photo,
        outcomes: { photo: { status: "available" } },
      });
    } finally {
      finishHero?.([]);
    }
  });

  it("retains a completed knowledge source photo when another source stalls", async () => {
    let finishKnowledge!: (value: unknown) => void;
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/aa/Knowledge-progress.jpg",
      source: "wikidata",
    });
    mockGetPlaceKnowledge.mockImplementation((_place, _lang, options) => {
      options.onPhotos([photo]);
      return new Promise((resolve) => {
        finishKnowledge = resolve;
      });
    });
    try {
      const response = await atCardDeadline(
        {
          places: [
            { ...place, id: "osm:node/880102", photoTags: { wikidata: "Q42" }, fields: ["photo"] },
          ],
        },
        mockGetPlaceKnowledge,
      );
      expect(response.json().results[0]).toMatchObject({
        photo,
        outcomes: { photo: { status: "available" } },
      });
    } finally {
      finishKnowledge?.({ photos: [] });
    }
  });

  it("preserves a known Retry-After when a sibling photo source misses the deadline", async () => {
    let finishKnowledge!: (value: unknown) => void;
    mockGetPlaceKnowledge.mockImplementation((_place, _lang, options) => {
      options.onError(Object.assign(new Error("busy"), { status: 429, retryAfterMs: 60000 }));
      return new Promise((resolve) => {
        finishKnowledge = resolve;
      });
    });
    try {
      const response = await atCardDeadline(
        {
          places: [
            { ...place, id: "osm:node/880103", photoTags: { wikidata: "Q42" }, fields: ["photo"] },
          ],
        },
        mockGetPlaceKnowledge,
      );
      expect(response.json().results[0].outcomes.photo).toEqual({
        status: "failed",
        retryAfterMs: 60000,
      });
    } finally {
      finishKnowledge?.({ photos: [] });
    }
  });

  it("caps unfinished legacy photo work after deadlines", async () => {
    const pending: Array<() => void> = [];
    mockSearchHeroPhotos.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve([]));
        }),
    );
    const payload = {
      places: Array.from({ length: 5 }, (_, index) => ({
        ...place,
        id: `osm:node/${881000 + index}`,
        fields: ["photo"],
      })),
    };
    try {
      const response = await atCardDeadline(payload, mockSearchHeroPhotos, 4);
      expect(response.statusCode).toBe(200);
      expect(response.json().results.map((result: { id: string }) => result.id)).toEqual(
        payload.places.map((item) => item.id),
      );
      expect(
        response
          .json()
          .results.every(
            (result: { outcomes: { photo: { status: string } } }) =>
              result.outcomes.photo.status === "failed",
          ),
      ).toBe(true);
      expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(4);
    } finally {
      for (const resolve of pending) resolve();
    }
  });
});

function qs(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

// Tests

describe("GET /places/:id", () => {
  it("asks no hero photo provider of a disallowed integration and does not replay its cached place", async () => {
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);
    await withPhotoIntegrations(async () => {
      const url = `/places/${encodeURIComponent("osm:node/12345")}`;
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
      gatedIntegrations.ids = new Set(["photos-acme", "unrelated-weather"]);
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
      expect(heroProviderIds()).toEqual([["acme", "other"], ["other"]]);
      const [allowed, gated] = keysFor("cache:place-v4-photo-metadata");
      expect(gated).toBeDefined();
      expect(gated).not.toBe(allowed);
      // Gating an integration that supplies no photos keeps the place cached.
      gatedIntegrations.ids = new Set(["photos-acme"]);
      await app.inject({ method: "GET", url });
      expect(keysFor("cache:place-v4-photo-metadata")[2]).toBe(gated);
    });
  });

  it("reads a local place again but asks other sources only once for the same one", async () => {
    const stored = new Map<string, unknown>();
    const lifetimes: number[] = [];
    mockWithCache.mockImplementation(async (key, ttl, load, options) => {
      if (stored.has(key)) return stored.get(key);
      const value = await load();
      stored.set(key, value);
      lifetimes.push(options?.ttlFor?.() ?? ttl);
      return value;
    });
    mockGetPlaceKnowledge.mockResolvedValue({ description: "Triumphal arch" });
    mockBuildReviewLinks.mockReturnValue([]);
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockPlaceIndexVersion.mockReturnValue("monday");
    localIndex.active = true;
    const open = async (lang = "de") => {
      const url = `/places/${encodeURIComponent("osm:node/12345")}?lang=${lang}`;
      const response = await app.inject({ method: "GET", url });
      expect(response.json()).toMatchObject({ description: "Triumphal arch" });
      return [mockLookupByOsmRef, mockGetPlaceKnowledge].map((mock) => mock.mock.calls.length);
    };
    try {
      expect(await open()).toEqual([1, 1]);
      expect(await open()).toEqual([2, 1]);
      expect(await open("en")).toEqual([3, 2]);
      // An import can change the place itself, or only what surrounds it.
      mockLookupByOsmRef.mockResolvedValue({ ...MOCK_PLACE, name: "Renamed" });
      expect(await open()).toEqual([4, 3]);
      mockPlaceIndexVersion.mockReturnValue("tuesday");
      mockGetPlaceKnowledge.mockImplementationOnce(async (_place, _lang, options) => {
        options.onError(new Error("busy"));
        return { description: "Triumphal arch" };
      });
      expect(await open()).toEqual([5, 4]);
      expect(lifetimes).toEqual([86400, 86400, 86400, 300]);
      // Without a version nothing tells a new boundary from the old one.
      mockPlaceIndexVersion.mockReturnValue(undefined);
      const osmTags = { boundary: "administrative" };
      mockLookupByOsmRef.mockResolvedValue({ ...MOCK_PLACE, osmTags });
      expect(await open()).toEqual([6, 5]);
      expect(await open()).toEqual([7, 6]);
    } finally {
      localIndex.active = false;
      mockWithCache.mockImplementation((_key, _ttl, load) => load());
    }
  });

  it("recomputes a reused cached schedule and keeps only its field check date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cached = {
      ...MOCK_PLACE,
      openingHours: "Mo-Su 10:00-18:00",
      openingHoursInfo: { status: { isOpen: true }, isAlwaysOpen: false, weekBitmap: "" },
      osmTags: {
        ...MOCK_PLACE.osmTags,
        "source:opening_hours": "survey",
        "check_date:opening_hours": "2026-09-01",
      },
      provenance: [{ sourceId: "overture", dataset: "Overture", updatedAt: "2026-09-25" }],
    };
    mockWithCache.mockResolvedValueOnce(cached).mockResolvedValueOnce(cached);
    const url = `/places/${encodeURIComponent("osm:node/12345")}`;
    vi.setSystemTime(new Date("2026-09-26T15:59:00Z")); // Berlin 17:59
    const before = await app.inject({ method: "GET", url });
    expect(before.json().openingHoursInfo.status.isOpen).toBe(true);
    vi.setSystemTime(new Date("2026-09-26T16:01:00Z")); // Berlin 18:01
    const after = await app.inject({ method: "GET", url });
    expect(after.json().openingHoursInfo.status.isOpen).toBe(false);
    expect(after.json().openingHoursSource).toEqual({ name: "survey", checkedAt: "2026-09-01" });
    expect(cached.openingHoursInfo.status.isOpen).toBe(true);
    expect(after.headers["cache-control"]).toBe("no-store");
  });
  it("removes a cached Commons audio icon while retaining real photo credits", async () => {
    const realPhoto = licensedPhoto({
      url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/be/Aachen.jpg/800px-Aachen.jpg",
      source: "wikimedia",
      author: "CEphoto, Uwe Aranas",
      licensing: licensingFromDeclaration("CC BY-SA 3.0", undefined),
    });
    mockWithCache.mockResolvedValueOnce({
      ...MOCK_PLACE,
      photos: [
        {
          url: "https://commons.wikimedia.org/w/resources/assets/file-type-icons/fileicon-ogg.png",
          source: "wikimedia",
          pageUrl: "https://commons.wikimedia.org/wiki/File:De-Aachen.ogg",
        },
        realPhoto,
      ],
    });

    const res = await app.inject({ method: "GET", url: "/places/osm%3Anode%2F12345" });

    expect(res.statusCode).toBe(200);
    expect(res.json().photos).toEqual([realPhoto]);
  });
  it("shares the enrichment limit across distinct HTTP requests and recovers after a failure", async () => {
    const release = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    mockLookupByOsmRef.mockImplementation(async (_type, _id, fullId) => ({
      ...MOCK_PLACE,
      id: fullId,
    }));
    mockGetPlaceKnowledge.mockImplementation(async (place) => {
      active++;
      peak = Math.max(peak, active);
      started.push(place.id);
      try {
        await release.promise;
        if (place.id === "osm:node/9000") throw new Error("one provider unavailable");
        return MOCK_ENRICHMENT;
      } finally {
        active--;
      }
    });
    const requests = Array.from({ length: 12 }, (_, i) =>
      app
        .inject({
          method: "GET",
          url: `/places/${encodeURIComponent(`osm:node/${9000 + i}`)}`,
        })
        .then((response) => response),
    );
    try {
      await vi.waitFor(() => expect(started).toHaveLength(8));
    } finally {
      release.resolve();
    }
    const responses = await Promise.all(requests);
    expect(peak).toBe(8);
    expect(started).toHaveLength(12);
    expect(responses[0]?.statusCode).toBe(500);
    expect(responses.slice(1).every((response) => response.statusCode === 200)).toBe(true);
    mockGetPlaceKnowledge.mockResolvedValue(MOCK_ENRICHMENT);
    const recovered = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/9012")}`,
    });
    expect(recovered.statusCode).toBe(200);
  });

  it.each([
    ["every source answered", false, 86400],
    ["a knowledge source failed", true, 300],
  ])("caches the place for its full time only when %s", async (_, fails, ttl) => {
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockImplementation(
      async (_place: unknown, _lang: unknown, options: { onError?: (e: unknown) => void }) => {
        if (fails) options.onError?.(new Error("knowledge down"));
        return MOCK_ENRICHMENT;
      },
    );
    let cachedFor: number | undefined;
    mockWithCache.mockImplementationOnce(
      async (
        _key: string,
        _ttl: number,
        fn: () => unknown,
        opts?: { ttlFor?: (value: unknown) => number },
      ) => {
        const value = await fn();
        cachedFor = opts?.ttlFor?.(value);
        return value;
      },
    );
    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });
    expect(res.statusCode).toBe(200);
    expect(cachedFor).toBe(ttl);
  });

  it("returns place with knowledge data for OSM ref", async () => {
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue(MOCK_ENRICHMENT);
    mockBuildReviewLinks.mockReturnValue(MOCK_REVIEW_LINKS);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(
      expect.objectContaining({
        id: "osm:node/12345",
        name: "Brandenburg Gate",
        description: "Famous landmark in Berlin",
        reviewLinks: MOCK_REVIEW_LINKS,
      }),
    );
    expect(mockLookupByOsmRef).toHaveBeenCalledWith("node", "12345", "osm:node/12345", undefined);
    expect(mockGetPlaceKnowledge).toHaveBeenCalledWith(MOCK_PLACE, undefined, {
      jsonScope: expect.objectContaining({ getJson: expect.any(Function) }),
      signal: expect.any(AbortSignal),
      onError: expect.any(Function),
    });
    // The scope and its consumers share one signal, so sharing stays cancellation-safe.
    const options = mockGetPlaceKnowledge.mock.calls[0]?.[2];
    assert.isDefined(options);
    expect(options.jsonScope.signal).toBe(options.signal);
    expect(mockBuildReviewLinks).toHaveBeenCalledWith(
      expect.objectContaining({ id: "osm:node/12345" }),
    );
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("preserves field owners when base contacts win and a more-specific knowledge website replaces them", async () => {
    const a = { sourceId: "base", name: "Base supplier" };
    const b = { sourceId: "knowledge", name: "Knowledge supplier" };
    mockLookupByOsmRef.mockResolvedValue({
      ...MOCK_PLACE,
      phone: "Base phone",
      website: "https://example.test/",
      contributors: [a],
    });
    mockGetPlaceKnowledge.mockResolvedValue({
      phone: "Discarded phone",
      website: "https://example.test/outlet/1",
      description: "Added",
      contributors: [b],
    });
    mockBuildReviewLinks.mockReturnValue([]);
    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.phone).toBe("Base phone");
    expect(body.fieldContributors.phone).toEqual([a]);
    expect(body.fieldContributors.website).toEqual([b]);
    expect(body.fieldContributors.description).toEqual([b]);
    expect(body.fieldContributors.name).toEqual([a]);
    expect(body.contributors).toEqual([a, b]);
  });

  it("retains separate brand label and ID receipts through generated OSM tags", async () => {
    const a = { sourceId: "label", name: "Brand label" };
    const b = { sourceId: "id", name: "Brand ID" };
    mockLookupByOsmRef.mockResolvedValue({ ...MOCK_PLACE, osmTags: {} });
    mockGetPlaceKnowledge.mockResolvedValue({
      brand: { name: "Brand", wikidata: "Q1" },
      contributors: [a, b],
      fieldContributors: { brand: [a, b], "brand.name": [a], "brand.wikidata": [b] },
    });
    mockBuildReviewLinks.mockReturnValue([]);
    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.fieldContributors["brand.name"]).toEqual([a]);
    expect(body.fieldContributors["osmTags.brand"]).toEqual([a]);
    expect(body.fieldContributors["osmTags.brand:wikidata"]).toEqual([b]);
  });

  it("gap-fills address, email, brand, and social contacts from Overture knowledge", async () => {
    mockLookupByOsmRef.mockResolvedValue({
      ...MOCK_PLACE,
      address: "",
      provenance: [{ sourceId: "overpass", dataset: "OpenStreetMap" }],
    });
    mockGetPlaceKnowledge.mockResolvedValue({
      address: "Friedrichstraße 1, 10117 Berlin",
      city: "Berlin",
      countryCode: "de",
      email: "hello@example.test",
      socials: ["https://instagram.com/example"],
      brand: { name: "Example Brand", wikidata: "Q1" },
      provenance: [
        { sourceId: "overture", dataset: "Overture Maps", release: "2026-07-22.0" },
        { sourceId: "foursquare", dataset: "Foursquare", recordId: "fsq-1" },
      ],
    });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.address).toBe("Friedrichstraße 1, 10117 Berlin");
    expect(body.city).toBe("Berlin");
    expect(body.countryCode).toBe("de");
    expect(body.email).toBe("hello@example.test");
    expect(body.osmTags.email).toBe("hello@example.test");
    expect(body.osmTags["contact:instagram"]).toBe("https://instagram.com/example");
    expect(body.osmTags.brand).toBe("Example Brand");
    expect(body.osmTags["brand:wikidata"]).toBe("Q1");
    expect(body.provenance).toEqual([
      { sourceId: "overpass", dataset: "OpenStreetMap" },
      { sourceId: "overture", dataset: "Overture Maps", release: "2026-07-22.0" },
      { sourceId: "foursquare", dataset: "Foursquare", recordId: "fsq-1" },
    ]);
  });

  it("serializes evidence for the address winner through knowledge enrichment", async () => {
    const own = {
      source: "overpass",
      method: "osm-tags",
      recordId: "osm:node/12345",
      components: { road: "Main St", house_number: "1" },
    };
    const other = {
      source: "overture",
      method: "provider-address",
      recordId: "overture:1",
      components: { full: "Other St 2" },
    };
    mockGetPlaceKnowledge.mockResolvedValue({
      address: "Other St 2",
      addressEvidence: other,
      contributors: [{ sourceId: "overture", name: "Overture" }],
    });
    mockLookupByOsmRef.mockResolvedValue({
      ...MOCK_PLACE,
      address: "Main St 1",
      addressEvidence: own,
    });
    const first = await app.inject({ method: "GET", url: "/places/osm%3Anode%2F12345" });
    expect(first.json().address).toBe("Main St 1");
    expect(first.json().addressEvidence).toEqual(own);
    mockLookupByOsmRef.mockResolvedValue({ ...MOCK_PLACE, address: "", addressEvidence: own });
    const second = await app.inject({ method: "GET", url: "/places/osm%3Anode%2F12345" });
    expect(second.json().address).toBe("Other St 2");
    expect(second.json().addressEvidence).toEqual(other);
    expect(second.json().fieldContributors.addressEvidence).toEqual([
      { sourceId: "overture", name: "Overture" },
    ]);
  });

  it("folds safe OSM Tripadvisor contact tags into external ids", async () => {
    mockLookupByOsmRef.mockResolvedValue({
      ...MOCK_PLACE,
      osmTags: {
        ...MOCK_PLACE.osmTags,
        "contact:tripadvisor": "Attraction_Review-g187323-d207840-Reviews.html",
      },
    });
    mockGetPlaceKnowledge.mockResolvedValue({
      externalIds: { tripadvisor: "https://tripadvisor.com.evil.example/fake" },
      photos: [],
    });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ids.tripadvisor).toBe("Attraction_Review-g187323-d207840-Reviews.html");
  });

  it("folds only safe linkable external ids from knowledge providers", async () => {
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({
      externalIds: {
        yelp: "cafe-central-vienna",
        google_maps: "not-a-cid",
        foursquare: "4b0588d7f964a52007a722e3",
        instagram: "@openmapx.project",
        facebook: "https://facebook.com.evil.example/openmapx",
      },
      photos: [],
    });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ids).toEqual(
      expect.objectContaining({
        yelp: "cafe-central-vienna",
        foursquare: "4b0588d7f964a52007a722e3",
        instagram: "@openmapx.project",
      }),
    );
    expect(body.ids["google-maps"]).toBeUndefined();
    expect(body.ids.facebook).toBeUndefined();
  });

  it("looks up DB station for eva: scheme", async () => {
    mockLookupDbStation.mockResolvedValue(MOCK_DB_STATION);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("eva:8011160")}`,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(expect.objectContaining({ id: "eva:8011160", name: "Berlin Hbf" }));
    expect(mockLookupDbStation).toHaveBeenCalledWith("8011160", undefined);
  });

  it("returns 404 when the registered EVA resolver reports no match", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("eva:abc")}`,
    });

    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error).toContain("No match for eva:abc");
  });

  it("returns 400 for opaque ID missing lat/lng/name", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/places/custom-123",
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("Non-resolvable place ID requires lat and lng query parameters");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("returns 400 when name is missing for opaque ID", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/places/custom-123?${qs({ lat: "52.52", lng: "13.37" })}`,
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("Non-resolvable place ID requires lat, lng, and name query parameters");
  });

  it("dispatches to a registered resolver for per-provider data-source schemes", async () => {
    // A data-source integration registers a resolver under its provider id
    // (e.g. "fuel") so `/places/fuel:...` routes straight to that resolver.
    const fuelResolver = vi.fn().mockResolvedValue({
      id: "fuel:shell-123",
      primaryScheme: "fuel",
      ids: { fuel: "shell-123" },
      name: "Shell",
      address: "Some Street 1, Berlin",
      coordinates: [13.37, 52.52] as [number, number],
    });
    placeIds.registerPlaceResolver("fuel", fuelResolver);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("fuel:shell-123")}?${qs({ lat: "52.52", lng: "13.37" })}`,
    });

    expect(res.statusCode).toBe(200);
    expect(fuelResolver).toHaveBeenCalledWith(
      "shell-123",
      expect.objectContaining({ lat: 52.52, lng: 13.37 }),
    );
    expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
    expect(mockLookupByCoords).not.toHaveBeenCalled();
  });

  it("hands a resolver an id with a literal % exactly as the client sent it", async () => {
    const fuelResolver = vi.fn().mockResolvedValue({
      id: "fuel:50%off a%20b",
      primaryScheme: "fuel",
      ids: { fuel: "50%off a%20b" },
      name: "Shell",
      address: "Some Street 1, Berlin",
      coordinates: [13.37, 52.52] as [number, number],
    });
    placeIds.registerPlaceResolver("fuel", fuelResolver);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("fuel:50%off a%20b")}?${qs({ lat: "52.52", lng: "13.37" })}`,
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(fuelResolver).toHaveBeenCalledWith(
      "50%off a%20b",
      expect.objectContaining({ lat: 52.52, lng: 13.37 }),
    );
  });

  it("prefers lookupByNameAndCoords for non-scheme opaque ids", async () => {
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/custom-123?${qs({ lat: "52.52", lng: "13.37", name: "Some Place" })}`,
    });

    expect(res.statusCode).toBe(200);
    expect(mockLookupByNameAndCoords).toHaveBeenCalledWith(
      "Some Place",
      52.52,
      13.37,
      "custom-123",
      undefined,
    );
    expect(mockLookupByCoords).not.toHaveBeenCalled();
  });

  it("falls back to lookupByCoords for non-ds prefix when name+coords returns null", async () => {
    mockLookupByNameAndCoords.mockResolvedValue(null);
    mockLookupByCoords.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/custom-123?${qs({ lat: "52.52", lng: "13.37", name: "Some Place" })}`,
    });

    expect(res.statusCode).toBe(200);
    expect(mockLookupByNameAndCoords).toHaveBeenCalled();
    expect(mockLookupByCoords).toHaveBeenCalled();
  });

  it("returns 404 for an enabled integration scheme whose resolver didn't register", async () => {
    // Mirrors the failure mode that produced the original leak: a data-
    // source integration (here scooter-sharing) is installed and enabled —
    // `isEnabledIntegrationScheme` returns true — but its `setup()` threw at
    // boot, so no resolver was registered. Without this gate the route would
    // fall through to lookupByCoords and substitute the nearest OSM POI's
    // tags onto the scooter.
    mockIsEnabledIntegrationScheme.mockImplementation((scheme) => scheme === "scooter-sharing");
    const warn = vi.spyOn(app.log, "warn");

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("scooter-sharing:fixture-private-share-id")}?${qs({
        lat: "50.7764",
        lng: "6.0889",
        name: "Dott E-Scooter",
      })}`,
    });

    expect(res.statusCode).toBe(404);
    expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
    expect(mockLookupByCoords).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      { scheme: "scooter-sharing" },
      "places: integration scheme has no resolver; refusing coord-fallback",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("fixture-private-share-id");

    mockIsEnabledIntegrationScheme.mockReturnValue(false);
  });

  it("never substitutes a nearby place for an OSM reference whose resolver is unavailable", async () => {
    const resolver = vi.spyOn(placeIds, "getPlaceResolver").mockReturnValue(undefined);
    mockIsEnabledIntegrationScheme.mockReturnValue(false);
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    mockLookupByCoords.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    try {
      const res = await app.inject({
        method: "GET",
        url: `/places/${encodeURIComponent("osm:way/1204762785")}?${qs({
          lat: "52.52",
          lng: "13.37",
          name: "EDEKA",
        })}`,
      });

      expect(res.statusCode).toBe(404);
      expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
      expect(mockLookupByCoords).not.toHaveBeenCalled();
    } finally {
      resolver.mockRestore();
    }
  });

  it("refuses nearby substitutes after a saved provider is disabled", async () => {
    mockIsEnabledIntegrationScheme.mockReturnValue(false);
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    const response = await app.inject({
      method: "GET",
      url: "/places/scooter-sharing:old?lat=52.52&lng=13.37&name=Cafe&savedReference=1",
    });
    expect(response.statusCode).toBe(404);
    expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
    expect(mockLookupByCoords).not.toHaveBeenCalled();
  });

  it("coord-falls-back for a config-disabled integration scheme with lat/lng/name", async () => {
    // Shared links for optional schemes without an exact identity requirement
    // can still fall back to a name and coordinates.
    // `isEnabledIntegrationScheme` returns false (config-disabled); no resolver is registered.
    mockIsEnabledIntegrationScheme.mockReturnValue(false);
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("scooter-sharing:some-scooter-id")}?${qs({
        lat: "52.52",
        lng: "13.37",
        name: "Some Place",
      })}`,
    });

    expect(res.statusCode).toBe(200);
    expect(mockLookupByNameAndCoords).toHaveBeenCalled();
  });

  it("coord-falls-back for the scheme of an installed integration the host holds back", async () => {
    // The integration is installed, so it owns the scheme, but safe mode or
    // its disabled extension kept its code out: the host reports the scheme
    // as switched off, and a shared link degrades like a config-disabled one.
    mockIsIntegrationScheme.mockImplementation((scheme) => scheme === "acme-places");
    mockIsEnabledIntegrationScheme.mockReturnValue(false);
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    try {
      const res = await app.inject({
        method: "GET",
        url: `/places/${encodeURIComponent("acme-places:shop-17")}?${qs({
          lat: "52.52",
          lng: "13.37",
          name: "Acme Shop",
        })}`,
      });

      expect(res.statusCode).toBe(200);
      expect(mockIsEnabledIntegrationScheme).toHaveBeenCalledWith("acme-places");
      expect(mockLookupByNameAndCoords).toHaveBeenCalled();
    } finally {
      mockIsIntegrationScheme.mockReturnValue(false);
    }
  });

  it("returns 404 for an enabled integration scheme with no resolver (no coords supplied)", async () => {
    // When no lat/lng are provided AND the scheme belongs to an enabled
    // integration whose resolver never registered, the route must 404.
    mockIsEnabledIntegrationScheme.mockImplementation((scheme) => scheme === "scooter-sharing");

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("scooter-sharing:dott-456")}`,
    });

    expect(res.statusCode).toBe(404);
    expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
    expect(mockLookupByCoords).not.toHaveBeenCalled();

    mockIsEnabledIntegrationScheme.mockReturnValue(false);
  });

  it("allows coord-fallback for a non-integration freeform scheme (style-poi)", async () => {
    // `style-poi` is emitted by the web client when the user clicks a basemap
    // POI symbol. It corresponds to no integration manifest, so the route
    // should let the name+coord lookup run as today — that's how we get the
    // OSM POI's full enrichment when the user genuinely asked for it.
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("style-poi:abc")}?${qs({
        lat: "52.52",
        lng: "13.37",
        name: "Some POI",
      })}`,
    });

    expect(res.statusCode).toBe(200);
    expect(mockLookupByNameAndCoords).toHaveBeenCalled();
  });

  it("returns 404 when neither lookup returns a result", async () => {
    mockLookupByNameAndCoords.mockResolvedValue(null);
    mockLookupByCoords.mockResolvedValue(null);

    const res = await app.inject({
      method: "GET",
      url: `/places/custom-123?${qs({ lat: "52.52", lng: "13.37", name: "Nonexistent" })}`,
    });

    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error).toContain("No OSM match found");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("does not collide when a colon-bearing lang shifts the cache-key separator", async () => {
    mockLookupByNameAndCoords.mockResolvedValue({ ...MOCK_PLACE, id: "osm:attacker" });
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    const attacker = await app.inject({
      method: "GET",
      url: "/places/osm?lang=node%2F123:en&lat=52.52&lng=13.37&name=Attacker%20Place",
    });
    const victim = await app.inject({
      method: "GET",
      url: "/places/osm%3Anode%2F123?lang=en",
    });

    expect(attacker.statusCode).toBe(200);
    expect(victim.statusCode).toBe(200);
    expect(mockWithCache.mock.calls[0]?.[0]).not.toBe(mockWithCache.mock.calls[1]?.[0]);
    expect(victim.json()).toMatchObject({ id: MOCK_PLACE.id });
    expect(mockLookupByOsmRef).toHaveBeenCalledWith("node", "123", "osm:node/123", "en");
  });

  it("uses different cache keys for the same opaque id at different coordinates", async () => {
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    await app.inject({
      method: "GET",
      url: `/places/custom-1?${qs({ lat: "52.5", lng: "13.4", name: "Moving Place" })}`,
    });
    await app.inject({
      method: "GET",
      url: `/places/custom-1?${qs({ lat: "52.6", lng: "13.5", name: "Moving Place" })}`,
    });

    expect(mockWithCache.mock.calls[0]?.[0]).not.toBe(mockWithCache.mock.calls[1]?.[0]);
  });

  it("passes lang parameter through to services", async () => {
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);

    await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}?lang=de`,
    });

    expect(mockLookupByOsmRef).toHaveBeenCalledWith("node", "12345", "osm:node/12345", "de");
    expect(mockGetPlaceKnowledge).toHaveBeenCalledWith(MOCK_PLACE, "de", {
      jsonScope: expect.objectContaining({ getJson: expect.any(Function) }),
      signal: expect.any(AbortSignal),
      onError: expect.any(Function),
    });
    // The scope and its consumers share one signal, so sharing stays cancellation-safe.
    const options = mockGetPlaceKnowledge.mock.calls[0]?.[2];
    assert.isDefined(options);
    expect(options.jsonScope.signal).toBe(options.signal);
  });

  it.each(["way", "relation"])(
    "dispatches a %s OSM ref to the registered resolver",
    async (type) => {
      mockLookupByOsmRef.mockResolvedValue({ ...MOCK_PLACE, id: `osm:${type}/67890` });
      mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
      mockBuildReviewLinks.mockReturnValue([]);

      const res = await app.inject({
        method: "GET",
        url: `/places/${encodeURIComponent(`osm:${type}/67890`)}`,
      });

      expect(res.statusCode).toBe(200);
      expect(mockLookupByOsmRef).toHaveBeenCalledWith(
        type,
        "67890",
        `osm:${type}/67890`,
        undefined,
      );
    },
  );

  it("answers 404 for an OSM object the place service does not have", async () => {
    mockLookupByOsmRef.mockResolvedValue(null);

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });

    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("answers 503 without reporting a fault when the server has no lookup service", async () => {
    mockLookupByOsmRef.mockRejectedValue(
      Object.assign(new Error("Place lookup service unavailable"), { statusCode: 503 }),
    );
    const logged = vi.spyOn(app.log, "error");

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "Place details are unavailable" });
    expect(logged).not.toHaveBeenCalled();
  });

  it("returns 500 with generic message on unexpected error", async () => {
    mockLookupByOsmRef.mockRejectedValue(new Error("Unexpected failure"));
    const logged = vi.spyOn(app.log, "error");

    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:node/12345")}`,
    });

    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body.error).toBe("Internal server error");
    expect(logged).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: "Unexpected failure" }) },
      expect.any(String),
    );
  });

  it("retains independently acquired boundary receipts in the public place response", async () => {
    const receipt = { sourceId: "boundary", name: "Boundary acquisition publisher" };
    const unrelated = { sourceId: "name", name: "Resolved name publisher" };
    const boundary = {
      type: "Polygon",
      coordinates: [
        [
          [6, 50],
          [7, 50],
          [7, 51],
          [6, 50],
        ],
      ],
    };
    mockLookupByOsmRef.mockResolvedValue({
      ...MOCK_PLACE,
      ids: { osm: "relation/42" },
      osmTags: { boundary: "administrative" },
      contributors: [unrelated],
      fieldContributors: { name: [unrelated] },
    });
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);
    mockFetchOsmBoundary.mockResolvedValue({
      boundary,
      boundingBox: [6, 50, 7, 51],
      contributors: [receipt],
    });
    const res = await app.inject({
      method: "GET",
      url: `/places/${encodeURIComponent("osm:relation/42")}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      boundary,
      fieldContributors: { boundary: [receipt], boundingBox: [receipt] },
    });
    expect(res.json().fieldContributors.boundary).not.toContainEqual(unrelated);
  });

  it("starts boundary, photos, and reviews while place knowledge is still pending", async () => {
    const adminPlace = {
      ...MOCK_PLACE,
      ids: { osm: "relation/62422" },
      osmTags: { boundary: "administrative", name: "Berlin" },
    };
    const heroPhoto = { url: "https://example.org/hero.jpg", source: "osm" };
    const knowledgePhoto = { url: "https://example.org/knowledge.jpg", source: "wikidata" };
    mockLookupByOsmRef.mockResolvedValue(adminPlace);
    let releaseKnowledge!: (value: unknown) => void;
    mockGetPlaceKnowledge.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseKnowledge = resolve;
        }),
    );
    mockFetchOsmBoundary.mockResolvedValue({ boundary: null, boundingBox: null });
    mockSearchHeroPhotos.mockResolvedValue([heroPhoto]);
    mockFetchAggregate.mockResolvedValue({ stars: 4.5, count: 10, ratingCount: 10 });
    mockBuildReviewLinks.mockReturnValue([]);
    const request = app
      .inject({
        method: "GET",
        url: `/places/${encodeURIComponent("osm:node/12345")}`,
      })
      .then((response) => response);

    try {
      await vi.waitFor(() => expect(mockGetPlaceKnowledge).toHaveBeenCalledTimes(1));
      expect(mockFetchOsmBoundary).toHaveBeenCalledWith(
        expect.objectContaining({ ids: expect.objectContaining({ osm: "relation/62422" }) }),
        undefined,
        expect.any(AbortSignal),
        expect.any(Function),
      );
      expect(mockSearchHeroPhotos).toHaveBeenCalledWith(adminPlace.osmTags, [], {
        getJson: expect.any(Function),
        signal: expect.any(AbortSignal),
        strict: true,
        onError: expect.any(Function),
      });
      expect(mockFetchAggregate).toHaveBeenCalled();
    } finally {
      releaseKnowledge({
        externalIds: { gers: "test-gers" },
        description: "Knowledge description",
        photos: [knowledgePhoto],
      });
      await request;
    }
    const response = await request;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      name: adminPlace.name,
      ids: { osm: "relation/62422", gers: "test-gers" },
      description: "Knowledge description",
      photos: [heroPhoto, knowledgePhoto],
    });
  });

  it("shares one Wikimedia JSON scope between knowledge and hero photos per full enrichment", async () => {
    mockLookupByOsmRef.mockResolvedValue(MOCK_PLACE);
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);
    for (const id of ["osm:node/12345", "osm:node/12346"]) {
      const res = await app.inject({ method: "GET", url: `/places/${encodeURIComponent(id)}` });
      expect(res.statusCode).toBe(200);
    }

    const scopes = mockGetPlaceKnowledge.mock.calls.map(([, , options]) => options.jsonScope);
    const heroGetters = mockSearchHeroPhotos.mock.calls.map(([, , options]) => options.getJson);
    expect(scopes).toHaveLength(2);
    expect(heroGetters).toHaveLength(2);
    // The hero getter is the very scope handed to knowledge, and scopes never outlive a call.
    expect(heroGetters[0]).toBe(scopes[0].getJson);
    expect(heroGetters[1]).toBe(scopes[1].getJson);
    expect(scopes[0]).not.toBe(scopes[1]);
    expect(heroGetters[0]).not.toBe(heroGetters[1]);
  });

  it("never gives the strict card-photo path a shared Wikimedia JSON scope", async () => {
    mockGetPlaceKnowledge.mockResolvedValueOnce({ photos: [] });
    const response = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: {
        places: [
          {
            id: "osm:node/999902",
            name: "Scope-free card",
            coordinates: [6.08, 50.77],
            photoTags: { wikidata: "Q1", wikimedia_commons: "File:Card.jpg" },
            fields: ["photo"],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(mockGetPlaceKnowledge).toHaveBeenCalledTimes(1);
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1);
    const knowledgeOptions = mockGetPlaceKnowledge.mock.calls[0]?.[2];
    const heroOptions = mockSearchHeroPhotos.mock.calls[0]?.[2];
    expect(knowledgeOptions).toMatchObject({ cardPhoto: true });
    expect(knowledgeOptions).not.toHaveProperty("jsonScope");
    expect(heroOptions).toMatchObject({ strict: true });
    expect(heroOptions).not.toHaveProperty("getJson");
  });

  it("runs boundary, photo, and review calls in parallel within enrichPlace", async () => {
    // Place with boundary=administrative so all three downstream paths are active.
    const adminPlace = {
      ...MOCK_PLACE,
      ids: { osm: "relation/62422" },
      osmTags: { boundary: "administrative", name: "Berlin" },
    };
    mockLookupByOsmRef.mockResolvedValue(adminPlace);
    mockGetPlaceKnowledge.mockResolvedValue({
      externalIds: {},
      photos: [],
    });
    mockBuildReviewLinks.mockReturnValue([]);

    const started = new Set<string>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockFetchOsmBoundary.mockImplementation(async () => {
      started.add("boundary");
      await gate;
      return { boundary: null, boundingBox: null };
    });
    mockSearchHeroPhotos.mockImplementation(async () => {
      started.add("photos");
      await gate;
      return [];
    });
    mockFetchAggregate.mockImplementation(async () => {
      started.add("reviews");
      await gate;
      return null;
    });

    const request = app
      .inject({
        method: "GET",
        url: `/places/${encodeURIComponent("osm:node/12345")}`,
      })
      .then((response) => response);
    try {
      await vi.waitFor(() => {
        expect(started).toEqual(new Set(["boundary", "photos", "reviews"]));
      });
    } finally {
      release();
      await request;
    }
    const res = await request;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "osm:node/12345", name: adminPlace.name });
  });
});

describe("socialContactTag", () => {
  it("maps known social hosts to their OSM contact tag", async () => {
    const { socialContactTag } = await import("../../services/place-details/merge.js");
    expect(socialContactTag("https://www.facebook.com/1967663743283516")).toBe("contact:facebook");
    expect(socialContactTag("https://instagram.com/openmapx")).toBe("contact:instagram");
    expect(socialContactTag("https://x.com/openmapx")).toBe("contact:twitter");
    expect(socialContactTag("https://www.linkedin.com/company/x")).toBe("contact:linkedin");
  });

  it("returns null for unsupported or unparseable hosts", async () => {
    const { socialContactTag } = await import("../../services/place-details/merge.js");
    expect(socialContactTag("https://example.com/x")).toBeNull();
    expect(socialContactTag("not a url")).toBeNull();
  });
});

describe("pickMoreSpecificWebsite", () => {
  it("prefers the deeper-path URL (specific outlet over brand homepage)", async () => {
    const { pickMoreSpecificWebsite } = await import("../../services/place-details/merge.js");
    expect(
      pickMoreSpecificWebsite(
        "http://www.shell.de/",
        "https://find.shell.com/de/fuel/10024555-neuss-bergheimer-str-415",
      ),
    ).toBe("https://find.shell.com/de/fuel/10024555-neuss-bergheimer-str-415");
  });

  it("keeps the present one when only one is set, and OSM on ties", async () => {
    const { pickMoreSpecificWebsite } = await import("../../services/place-details/merge.js");
    expect(pickMoreSpecificWebsite("https://a.de/", undefined)).toBe("https://a.de/");
    expect(pickMoreSpecificWebsite(undefined, "https://b.de/x")).toBe("https://b.de/x");
    expect(pickMoreSpecificWebsite("https://a.de/menu", "https://b.de/info")).toBe(
      "https://a.de/menu",
    );
  });

  it("never lets an aggregator host displace an OSM-curated URL", async () => {
    const { pickMoreSpecificWebsite } = await import("../../services/place-details/merge.js");
    expect(
      pickMoreSpecificWebsite("https://restaurant-mueller.de/", "https://www.lieferando.de/x/y/z"),
    ).toBe("https://restaurant-mueller.de/");
  });
});

describe("published ambient GERS details without the search provider", () => {
  it("keeps a saved reference local until its exact identity is published again", async () => {
    const url = "/places/overture:gers-a?lat=50.77&lng=6.08&name=Clinic&lang=en";
    mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
    mockBuildReviewLinks.mockReturnValue([]);
    mockAmbientPlace.mockResolvedValueOnce(null);
    mockIsEnabledIntegrationScheme.mockReturnValue(false);
    mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
    const missing = await app.inject({ method: "GET", url });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");
    expect(mockAmbientPlace).toHaveBeenCalledWith(expect.anything(), "gers-a");
    expect(mockCacheGet).not.toHaveBeenCalled();
    expect(mockWithCache).not.toHaveBeenCalled();
    expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
    expect(mockLookupByCoords).not.toHaveBeenCalled();

    mockAmbientPlace.mockResolvedValueOnce({
      generation: "published-generation",
      place: {
        id: "osm:node/9007199254740993",
        gersId: "gers-a",
        name: "Klinik",
        names: { en: "Clinic" },
        coordinates: [6.08, 50.77],
        category: "hospital",
        rank: 380,
        minZoom: 13,
        tenant: false,
        sources: "osm,overture",
      },
    });
    const response = await app.inject({
      method: "GET",
      url,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: "osm:node/9007199254740993",
      name: "Clinic",
      ids: { osm: "node/9007199254740993", overture: "gers-a" },
    });
    expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
    expect(mockLookupByCoords).not.toHaveBeenCalled();
    expect(mockHashKey).toHaveBeenCalledWith(
      "cache:place-v4-photo-metadata",
      expect.objectContaining({ ambientGeneration: "published-generation" }),
    );
  });
  it.each(["", "&savedReference=1"])(
    "never substitutes a nearby result for a missing Overture publication %s",
    async (saved) => {
      // Prague is inside the Germany publication bounds but outside its import.
      mockAmbientPlace.mockResolvedValueOnce(null);
      mockIsEnabledIntegrationScheme.mockReturnValue(false);
      mockLookupByNameAndCoords.mockResolvedValue(MOCK_PLACE);
      const response = await app.inject({
        method: "GET",
        url: `/places/overture:gers-prague?lat=50.08&lng=14.42&name=Saved${saved}`,
      });
      expect(response.statusCode).toBe(404);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(mockAmbientPlace).toHaveBeenCalledWith(expect.anything(), "gers-prague");
      expect(mockCacheGet).not.toHaveBeenCalled();
      expect(mockWithCache).not.toHaveBeenCalled();
      expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
      expect(mockLookupByCoords).not.toHaveBeenCalled();
    },
  );

  it("keeps Overture IDs exact if a reload removes the resolver before dispatch", async () => {
    const resolver = vi
      .spyOn(placeIds, "getPlaceResolver")
      .mockReturnValueOnce(async () => null)
      .mockReturnValue(undefined);
    try {
      mockIsEnabledIntegrationScheme.mockReturnValue(false);
      const response = await app.inject({
        method: "GET",
        url: "/places/overture:reload?lat=50.77&lng=6.08&name=Saved",
      });
      expect(response.statusCode).toBe(404);
      expect(mockAmbientPlace).not.toHaveBeenCalled();
      expect(mockLookupByNameAndCoords).not.toHaveBeenCalled();
      expect(mockLookupByCoords).not.toHaveBeenCalled();
    } finally {
      resolver.mockRestore();
    }
  });
});

it("uses captured aggregate receipts for card ratings without borrowing live registry metadata", async () => {
  ratingCatalogue.receipts = [{ sourceId: "rating-source", name: "Live registry supplier" }];
  mockFetchAggregate.mockResolvedValueOnce({
    stars: 4,
    count: 5,
    ratedCount: 5,
    source: "rating-source",
  });
  const request = (id: number) =>
    app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      payload: {
        places: [
          {
            id: `osm:node/${id}`,
            name: `Rating receipt ${id}`,
            coordinates: [9, 50],
            fields: ["rating"],
          },
        ],
      },
    });
  const unknown = await request(90909);
  expect(unknown.json().results[0].rating.contributors).toEqual([]);
  mockFetchAggregate.mockResolvedValueOnce({
    stars: 4,
    count: 5,
    ratedCount: 5,
    source: "rating-source",
    contributors: [{ sourceId: "rating-source", name: "Acquisition supplier" }],
  });
  const captured = await request(90910);
  expect(captured.json().results[0].rating.contributors).toEqual([
    { sourceId: "rating-source", name: "Acquisition supplier" },
  ]);
});

it("preserves review rating receipts in place fields while retaining independent place suppliers", async () => {
  const baseReceipt = { sourceId: "base", name: "Place supplier" };
  const ratingReceipt = { sourceId: "rating", name: "Captured rating supplier" };
  mockLookupByOsmRef.mockResolvedValue({ ...MOCK_PLACE, contributors: [baseReceipt] });
  mockGetPlaceKnowledge.mockResolvedValue({ externalIds: {} });
  mockBuildReviewLinks.mockReturnValue([]);
  mockFetchAggregate.mockResolvedValue({ stars: 4, count: 5, contributors: [ratingReceipt] });
  const response = await app.inject(`/places/${encodeURIComponent("osm:node/90911")}`);
  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body.rating).toBe(4);
  expect(body.fieldContributors.rating).toEqual([ratingReceipt]);
  expect(body.fieldContributors.reviewCount).toEqual([ratingReceipt]);
  expect(body.fieldContributors.name).toEqual([baseReceipt]);
  expect(body.contributors).toEqual(expect.arrayContaining([baseReceipt, ratingReceipt]));
  mockFetchAggregate.mockResolvedValue({ stars: 0, count: 0, contributors: [ratingReceipt] });
  const absent = (await app.inject(`/places/${encodeURIComponent("osm:node/90912")}`)).json();
  expect(absent).not.toHaveProperty("rating");
  expect(absent.fieldContributors.rating).toEqual([]);
  expect(absent.contributors).not.toContainEqual(ratingReceipt);
});

it.each(["nsr:StopPlace:337", "entur:NSR:StopPlace:337"])(
  "retains native geocoder field and ID receipts through detail enrichment and cache for %s",
  async (id) => {
    const { setup } = await import("../../../../../integrations/geocoding-entur/index.js");
    const { collection } = await import(
      "../../../../../integrations/geocoding-entur/test-support.js"
    );
    const { createMockIntegrationContext, fakeHttpClient } = await import(
      "@openmapx/integration-framework/testing"
    );
    const { default: manifest } = await import(
      "../../../../../integrations/geocoding-entur/manifest.json"
    );
    const http = fakeHttpClient(() => JSON.stringify(collection()));
    const ctx = createMockIntegrationContext({
      id: "geocoding-entur",
      manifest: manifest as never,
      http,
    });
    setup(ctx);
    const stored = new Map<string, unknown>();
    mockWithCache.mockImplementation(async (key, _ttl, fn) => {
      if (stored.has(key)) return structuredClone(stored.get(key));
      const value = await fn();
      stored.set(key, structuredClone(value));
      return value;
    });
    const knowledgeReceipt = { sourceId: "knowledge-test", name: "Captured knowledge" };
    mockGetPlaceKnowledge.mockResolvedValue({
      externalIds: { gers: "gers-test" },
      website: "https://example.org",
      contributors: [knowledgeReceipt],
    });
    mockBuildReviewLinks.mockReturnValue([]);
    try {
      const first = await app.inject(`/places/${encodeURIComponent(id)}?lang=en`);
      expect(first.statusCode).toBe(200);
      const body = first.json();
      const sourceIds = ["entur-geocoder", "entur-geocoder-nsr"];
      expect(body.ids).toEqual({
        entur: "NSR:StopPlace:337",
        nsr: "StopPlace:337",
        gers: "gers-test",
      });
      for (const field of ["name", "address", "coordinates", "ids.entur", "ids.nsr"])
        expect(body.fieldContributors[field].map((x: { sourceId: string }) => x.sourceId)).toEqual(
          sourceIds,
        );
      expect(body.fieldContributors.website).toEqual([knowledgeReceipt]);
      expect(body.fieldContributors["ids.gers"]).toEqual([knowledgeReceipt]);
      Object.assign(ctx, { manifest: { ...ctx.manifest, dataSources: [] } });
      const cached = await app.inject(`/places/${encodeURIComponent(id)}?lang=en`);
      expect(cached.json()).toEqual(body);
      expect(http.calls).toHaveLength(1);
    } finally {
      mockWithCache.mockImplementation((_key, _ttl, fn) => fn());
    }
  },
);

it("rejects an unbounded enrichment setting during route initialization", async () => {
  vi.stubEnv("OPENMAPX_PLACE_ENRICH_CONCURRENCY", "Infinity");
  vi.resetModules();
  try {
    await expect(import("../places.js")).rejects.toThrow(
      /OPENMAPX_PLACE_ENRICH_CONCURRENCY.*finite/,
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("bounded enrichment admission", () => {
  const photoCard = (id: number) => ({
    id: `osm:node/${id}`,
    name: `Bounded ${id}`,
    coordinates: [6.08, 50.77],
    photoTags: { wikimedia_commons: "File:Bounded.jpg" },
    fields: ["photo"],
  });
  const placeUrl = (id: number) => `/places/${encodeURIComponent(`osm:node/${id}`)}`;
  const resolvePlaces = () =>
    mockLookupByOsmRef.mockImplementation(async (type, id, fullId) => ({
      ...MOCK_PLACE,
      id: fullId,
      ids: { osm: `${type}/${id}` },
    }));
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  type InjectResponse = Awaited<ReturnType<typeof app.inject>>;

  /** A real socket, so the server observes the disconnect the way it would in production. */
  async function openClient(path: string, body?: unknown) {
    if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path,
      method: payload ? "POST" : "GET",
      headers: payload ? { "content-type": "application/json" } : undefined,
    });
    req.on("error", () => {});
    req.end(payload);
    return { disconnect: () => req.destroy() };
  }

  afterEach(() => {
    mockLookupByOsmRef.mockReset();
    mockGetPlaceKnowledge.mockReset();
    mockBuildReviewLinks.mockReset();
    mockFetchOsmBoundary.mockReset();
  });

  it("runs a finite number of blocked card photo jobs and refuses the rest at once", async () => {
    const gate = Promise.withResolvers<void>();
    mockSearchHeroPhotos.mockImplementation(async () => {
      await gate.promise;
      return [];
    });
    const early: string[] = [];
    let released = false;
    const batches = Array.from({ length: 6 }, (_, batch) =>
      app
        .inject({
          method: "POST",
          url: "/places/card-enrichment",
          remoteAddress: `10.1.0.${batch + 1}`,
          payload: {
            places: Array.from({ length: 8 }, (_, index) =>
              photoCard(7_100_000 + batch * 8 + index),
            ),
          },
        })
        .then((response) => {
          if (!released) {
            for (const result of response.json().results) early.push(result.outcomes.photo.status);
          }
          return response;
        }),
    );
    try {
      await vi.waitFor(() => expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(4));
      await pause(20);
      expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(4);
      // Anything answered while every worker is blocked can only be a refusal.
      expect(early.every((status) => status === "failed")).toBe(true);
    } finally {
      released = true;
      gate.resolve();
    }
    const outcomes = (await Promise.all(batches)).flatMap((response) =>
      response
        .json()
        .results.map(
          (result: { outcomes: { photo: { status: string } } }) => result.outcomes.photo,
        ),
    );
    expect(outcomes.filter((outcome) => outcome.status === "absent")).toHaveLength(36);
    expect(outcomes.filter((outcome) => outcome.status === "failed")).toEqual(
      Array(12).fill({ status: "failed", retryAfterMs: 2000 }),
    );
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(36);
  });

  it("refuses place details beyond a finite pending ceiling while enrichment is blocked", async () => {
    const gate = Promise.withResolvers<void>();
    resolvePlaces();
    mockBuildReviewLinks.mockReturnValue([]);
    mockGetPlaceKnowledge.mockImplementation(async () => {
      await gate.promise;
      return MOCK_ENRICHMENT;
    });
    const refused: number[] = [];
    const requests = Array.from({ length: 50 }, (_, index) =>
      app
        .inject({
          method: "GET",
          url: placeUrl(7_200_000 + index),
          remoteAddress: `10.2.0.${index + 1}`,
        })
        .then((response) => {
          if (response.statusCode === 503) refused.push(index);
          return response;
        }),
    );
    try {
      await vi.waitFor(() => expect(mockGetPlaceKnowledge).toHaveBeenCalledTimes(8));
      await vi.waitFor(() => expect(refused).toHaveLength(10));
      await pause(20);
      expect(mockGetPlaceKnowledge).toHaveBeenCalledTimes(8);
      expect(mockLookupByOsmRef).toHaveBeenCalledTimes(8);
    } finally {
      gate.resolve();
    }
    const responses = await Promise.all(requests);
    const busy = responses.filter((response) => response.statusCode === 503);
    expect(busy).toHaveLength(10);
    expect(busy.every((response) => response.headers["retry-after"] === "2")).toBe(true);
    expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(40);
    expect(mockGetPlaceKnowledge).toHaveBeenCalledTimes(40);
  });

  it("limits the place details one network can hold pending", async () => {
    const gate = Promise.withResolvers<void>();
    resolvePlaces();
    mockBuildReviewLinks.mockReturnValue([]);
    mockGetPlaceKnowledge.mockImplementation(async () => {
      await gate.promise;
      return MOCK_ENRICHMENT;
    });
    const requests = Array.from({ length: 17 }, (_, index) =>
      app.inject({ method: "GET", url: placeUrl(7_250_000 + index), remoteAddress: "10.3.0.1" }),
    );
    const other = app.inject({
      method: "GET",
      url: placeUrl(7_250_100),
      remoteAddress: "10.3.0.2",
    });
    try {
      await vi.waitFor(() => expect(mockGetPlaceKnowledge).toHaveBeenCalledTimes(8));
    } finally {
      gate.resolve();
    }
    const statuses = (await Promise.all(requests)).map((response) => response.statusCode);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);
    expect(statuses.filter((status) => status === 200)).toHaveLength(16);
    expect((await other).statusCode).toBe(200);
  });

  it("drops a disconnected caller's queued place enrichment so another caller proceeds", async () => {
    const gate = Promise.withResolvers<void>();
    resolvePlaces();
    mockBuildReviewLinks.mockReturnValue([]);
    mockGetPlaceKnowledge.mockImplementation(async () => {
      await gate.promise;
      return MOCK_ENRICHMENT;
    });
    const filling = Array.from({ length: 39 }, (_, index) =>
      app.inject({
        method: "GET",
        url: placeUrl(7_300_000 + index),
        remoteAddress: `10.4.0.${index + 1}`,
      }),
    );
    let probe: Promise<InjectResponse> | undefined;
    try {
      await vi.waitFor(() => expect(mockGetPlaceKnowledge).toHaveBeenCalledTimes(8));
      const leaving = await openClient(placeUrl(7_300_999));
      // Admission follows the cache lookup, so 40 lookups mean the queue is full.
      await vi.waitFor(() => expect(mockCacheGet).toHaveBeenCalledTimes(40));
      await pause(20);
      const full = await Promise.race([
        app.inject({ method: "GET", url: placeUrl(7_301_000), remoteAddress: "10.4.1.1" }),
        pause(500).then(() => undefined),
      ]);
      expect(full?.statusCode).toBe(503);
      leaving.disconnect();
      await pause(100);
      let probeStatus: number | undefined;
      const admitted = app
        .inject({ method: "GET", url: placeUrl(7_301_001), remoteAddress: "10.4.1.2" })
        .then((response) => response);
      probe = admitted;
      void admitted.then((response) => {
        probeStatus = response.statusCode;
      });
      await pause(50);
      expect(probeStatus).toBeUndefined();
    } finally {
      gate.resolve();
    }
    expect((await probe)?.statusCode).toBe(200);
    expect((await Promise.all(filling)).every((response) => response.statusCode === 200)).toBe(
      true,
    );
    expect(mockLookupByOsmRef.mock.calls.map((call) => call[1])).not.toContain("7300999");
  });

  /** Blocks every full-enrichment provider until aborted and records the signals it saw. */
  function blockPlaceProviders() {
    const signals: AbortSignal[] = [];
    const gate = Promise.withResolvers<void>();
    const block = (signal: AbortSignal, value: unknown) =>
      new Promise((resolve, reject) => {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        void gate.promise.then(() => resolve(value));
      });
    mockLookupByOsmRef.mockImplementation(async (type, id, fullId) => ({
      ...MOCK_PLACE,
      id: fullId,
      ids: { osm: `${type}/${id}` },
      osmTags: { boundary: "administrative", name: "Bounded" },
    }));
    mockBuildReviewLinks.mockReturnValue([]);
    mockGetPlaceKnowledge.mockImplementation((_place, _lang, options) =>
      block(options.signal, MOCK_ENRICHMENT),
    );
    mockSearchHeroPhotos.mockImplementation((_tags, _providers, options) =>
      block(options.signal, []),
    );
    mockFetchOsmBoundary.mockImplementation((_ref, _lang, signal) => block(signal, null));
    mockFetchAggregate.mockImplementation((_subject, _providers, options) =>
      block(options.signal, null),
    );
    return { signals, release: () => gate.resolve() };
  }

  it("cancels running place details once their last caller disconnects", async () => {
    const providers = blockPlaceProviders();
    const leaving = await openClient(placeUrl(7_600_000));
    await vi.waitFor(() => expect(providers.signals).toHaveLength(4));
    leaving.disconnect();
    await vi.waitFor(() => expect(providers.signals.every((signal) => signal.aborted)).toBe(true));
    // The abandoned enrichment is never cached; a later caller runs it afresh.
    providers.release();
    mockGetPlaceKnowledge.mockResolvedValue(MOCK_ENRICHMENT);
    mockSearchHeroPhotos.mockResolvedValue([]);
    mockFetchOsmBoundary.mockResolvedValue(null);
    mockFetchAggregate.mockResolvedValue(null);
    const retried = await app.inject({
      method: "GET",
      url: placeUrl(7_600_000),
      remoteAddress: "10.7.0.1",
    });
    expect(retried.statusCode).toBe(200);
    expect(mockWithCache).toHaveBeenCalledTimes(2);
  });

  it("keeps running place details for a caller still attached when another disconnects", async () => {
    const providers = blockPlaceProviders();
    const leaving = await openClient(placeUrl(7_600_100));
    await vi.waitFor(() => expect(providers.signals).toHaveLength(4));
    const staying = app
      .inject({ method: "GET", url: placeUrl(7_600_100), remoteAddress: "10.7.0.2" })
      .then((response) => response);
    await pause(20);
    leaving.disconnect();
    await pause(100);
    expect(providers.signals.some((signal) => signal.aborted)).toBe(false);
    providers.release();
    expect((await staying).statusCode).toBe(200);
    expect(mockLookupByOsmRef).toHaveBeenCalledTimes(1);
  });

  it("keeps a shared card photo running for a caller that stays when another disconnects", async () => {
    const gate = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Shared.jpg",
      source: "wikimedia",
    });
    mockSearchHeroPhotos.mockImplementation(async (_tags, _providers, options) => {
      signal = options.signal;
      await gate.promise;
      return [photo];
    });
    const card = photoCard(7_400_000);
    const leaving = await openClient("/places/card-enrichment", { places: [card] });
    let staying: Promise<InjectResponse> | undefined;
    try {
      await vi.waitFor(() => expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1));
      staying = app
        .inject({
          method: "POST",
          url: "/places/card-enrichment",
          remoteAddress: "10.5.0.1",
          payload: { places: [card] },
        })
        .then((response) => response);
      await pause(20);
      leaving.disconnect();
      await pause(100);
      expect(signal?.aborted).toBe(false);
    } finally {
      gate.resolve();
    }
    const response = await staying;
    expect(response?.json().results[0].outcomes.photo).toEqual({ status: "available" });
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1);
  });

  it("lets a new caller wait for abandoned photo work instead of cooling the card down", async () => {
    const settle = Promise.withResolvers<void>();
    const photo = licensedPhoto({
      url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Replacement.jpg",
      source: "wikimedia",
    });
    let signal: AbortSignal | undefined;
    // The abandoned provider call notices the abort but takes a while to settle.
    mockSearchHeroPhotos.mockImplementationOnce(
      (_tags, _providers, options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal.addEventListener(
            "abort",
            () => void settle.promise.then(() => reject(options.signal.reason)),
            { once: true },
          );
        }),
    );
    mockSearchHeroPhotos.mockResolvedValue([photo]);
    const card = photoCard(7_700_000);
    const leaving = await openClient("/places/card-enrichment", { places: [card] });
    await vi.waitFor(() => expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1));
    leaving.disconnect();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    const replacement = app
      .inject({
        method: "POST",
        url: "/places/card-enrichment",
        remoteAddress: "10.8.0.1",
        payload: { places: [card] },
      })
      .then((response) => response);
    await pause(50);
    settle.resolve();
    expect((await replacement).json().results[0].outcomes.photo).toEqual({ status: "available" });
    expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(2);
  });

  it("aborts a running card photo once its only caller disconnects", async () => {
    let signal: AbortSignal | undefined;
    mockSearchHeroPhotos.mockImplementation(
      (_tags, _providers, options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal.addEventListener("abort", () => reject(options.signal.reason), {
            once: true,
          });
        }),
    );
    const leaving = await openClient("/places/card-enrichment", { places: [photoCard(7_500_000)] });
    await vi.waitFor(() => expect(mockSearchHeroPhotos).toHaveBeenCalledTimes(1));
    leaving.disconnect();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    mockSearchHeroPhotos.mockResolvedValue([]);
    const retried = await app.inject({
      method: "POST",
      url: "/places/card-enrichment",
      remoteAddress: "10.6.0.1",
      payload: { places: [photoCard(7_500_000)] },
    });
    expect(retried.json().results[0].outcomes.photo).toEqual({ status: "absent" });
  });
});
