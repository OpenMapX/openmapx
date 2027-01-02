import type { KnowledgeProvider } from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock knowledge sources
const mockWikidataSource: KnowledgeProvider = {
  name: "wikidata",
  cardPhotos: true,
  lookup: vi.fn(),
};
const mockWikipediaSource: KnowledgeProvider = {
  name: "wikipedia",
  cardPhotos: true,
  lookup: vi.fn(),
};

// Mock integration-host to return our fake integrations
vi.mock("../../../integration-host.js", () => ({
  getIntegrationsByDomain: vi.fn((domain: string) => {
    if (domain === "knowledge") {
      return [
        { id: "knowledge-wikidata", providers: new Map([["knowledge", [mockWikidataSource]]]) },
        { id: "knowledge-wikipedia", providers: new Map([["knowledge", [mockWikipediaSource]]]) },
      ];
    }
    return [];
  }),
}));

// The data-use policy is unit-tested separately; here we drive its result
// directly. Every test allows all sources (the mock defaults to an empty gated
// set); the last test flips it to exercise the gating skip in getKnowledgeSources.
const { gatedIntegrationsMock } = vi.hoisted(() => ({
  gatedIntegrationsMock: vi.fn(async () => new Set<string>()),
}));
vi.mock("../../data-use-policy.js", () => ({ getGatedIntegrationIds: gatedIntegrationsMock }));

let wikidataLookup: ReturnType<typeof vi.fn>;
let wikipediaLookup: ReturnType<typeof vi.fn>;

beforeEach(() => {
  // Plain vi.fn()s aren't reset by restoreAllMocks, so clear call history here to
  // keep per-test call-count assertions (e.g. not.toHaveBeenCalled) reliable.
  vi.clearAllMocks();
  wikidataLookup = mockWikidataSource.lookup as ReturnType<typeof vi.fn>;
  wikipediaLookup = mockWikipediaSource.lookup as ReturnType<typeof vi.fn>;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makePlace(osmTags?: Record<string, string>) {
  return {
    id: "osm:node/1",
    primaryScheme: "osm",
    ids: { osm: "node/1" },
    name: "Test",
    address: "Somewhere",
    coordinates: [13.4, 52.5] as [number, number],
    osmTags,
  };
}

describe("getPlaceKnowledge", () => {
  it("publishes a completed card photo before another knowledge source settles", async () => {
    const { getPlaceKnowledge } = await import("../index.js");
    const slow = Promise.withResolvers<null>();
    const photo = { url: "https://upload.wikimedia.org/ready.jpg", source: "wikidata" };
    wikidataLookup.mockResolvedValue({ photos: [photo] });
    wikipediaLookup.mockReturnValue(slow.promise);
    const seen: unknown[] = [];
    const work = getPlaceKnowledge(makePlace({ wikidata: "Q42", wikipedia: "en:Article" }), "en", {
      cardPhoto: true,
      onPhotos: (photos) => seen.push(...photos),
    });
    try {
      await vi.waitFor(() => expect(seen).toEqual([photo]));
    } finally {
      slow.resolve(null);
      await work;
    }
  });

  it("reports a failed card photo source before another source settles", async () => {
    const { getPlaceKnowledge } = await import("../index.js");
    const slow = Promise.withResolvers<null>();
    const error = Object.assign(new Error("throttled"), { status: 429, retryAfterMs: 60000 });
    wikidataLookup.mockRejectedValue(error);
    wikipediaLookup.mockReturnValue(slow.promise);
    const errors: unknown[] = [];
    const work = getPlaceKnowledge(makePlace({ wikidata: "Q42", wikipedia: "en:Article" }), "en", {
      cardPhoto: true,
      onError: (reason) => errors.push(reason),
    });
    try {
      await vi.waitFor(() => expect(errors).toEqual([error]));
    } finally {
      slow.resolve(null);
      await work;
    }
  });
  it("reports card-photo source failure and retains the other source's photo", async () => {
    const { getPlaceKnowledge } = await import("../index.js");
    const error = new Error("wikidata down");
    wikidataLookup.mockRejectedValue(error);
    const photo = { url: "https://upload.wikimedia.org/a.jpg", source: "wikipedia" };
    wikipediaLookup.mockResolvedValue({ photos: [photo] });
    const errors: unknown[] = [];
    const result = await getPlaceKnowledge(
      makePlace({ wikidata: "Q42", wikipedia: "en:Article" }),
      "en",
      { cardPhoto: true, onError: (reason) => errors.push(reason) },
    );
    expect(result.photos).toEqual([photo]);
    expect(errors).toEqual([error]);
  });
  it("returns {} immediately when place has neither osmTags nor coordinates", async () => {
    const { getPlaceKnowledge } = await import("../index.js");
    const placeWithoutBoth = {
      id: "overture:gers-abc",
      primaryScheme: "overture",
      ids: { overture: "gers-abc" },
      name: "Test",
      address: "",
      coordinates: undefined,
      osmTags: undefined,
    } as unknown as Parameters<typeof getPlaceKnowledge>[0];
    const result = await getPlaceKnowledge(placeWithoutBoth);
    expect(result).toEqual({});
    expect(wikidataLookup).not.toHaveBeenCalled();
    expect(wikipediaLookup).not.toHaveBeenCalled();
  });

  it("calls sources with empty osmTags when coordinates are present but osmTags absent (Overture brandless)", async () => {
    wikidataLookup.mockResolvedValueOnce(null);
    wikipediaLookup.mockResolvedValueOnce(null);
    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace(undefined));
    expect(result).toEqual({});
    expect(wikidataLookup).toHaveBeenCalledWith(
      {},
      undefined,
      expect.objectContaining({ coordinates: [13.4, 52.5] }),
    );
  });

  it("preserves exact winning scalar and item receipts through the real fan-out", async () => {
    const first = { sourceId: "first", name: "First supplier" };
    const second = { sourceId: "second", name: "Second supplier" };
    wikidataLookup.mockResolvedValueOnce({ description: "Winner", contributors: [first] });
    wikipediaLookup.mockResolvedValueOnce({
      description: "Discarded",
      phone: "+49",
      contributors: [second],
      photos: [{ url: "https://example.com/photo", source: "file", contributors: [second] }],
    });
    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.fieldContributors?.description).toEqual([first]);
    expect(result.fieldContributors?.phone).toEqual([second]);
    expect(result.photos?.[0]?.contributors).toEqual([second]);
    expect(result.contributors).toEqual([first, second]);
  });

  it("scalar fields: first non-null description wins", async () => {
    wikidataLookup.mockResolvedValueOnce({ description: "Wikidata desc" });
    wikipediaLookup.mockResolvedValueOnce({ description: "Wikipedia desc" });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.description).toBe("Wikidata desc");
  });

  it("scalar fields: first non-null wikipediaUrl wins", async () => {
    wikidataLookup.mockResolvedValueOnce({ wikipediaUrl: "https://en.wikipedia.org/wiki/A" });
    wikipediaLookup.mockResolvedValueOnce({ wikipediaUrl: "https://en.wikipedia.org/wiki/B" });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.wikipediaUrl).toBe("https://en.wikipedia.org/wiki/A");
  });

  it("second source wins for description when first returns null", async () => {
    wikidataLookup.mockResolvedValueOnce({ description: null });
    wikipediaLookup.mockResolvedValueOnce({ description: "Wikipedia desc" });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.description).toBe("Wikipedia desc");
  });

  it("arrays: photos from all sources are concatenated", async () => {
    const photo1 = { url: "a.jpg", attribution: "A", source: "wikidata" };
    const photo2 = { url: "b.jpg", attribution: "B", source: "wikipedia" };

    wikidataLookup.mockResolvedValueOnce({ photos: [photo1] });
    wikipediaLookup.mockResolvedValueOnce({ photos: [photo2] });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.photos).toEqual([photo1, photo2]);
  });

  it("arrays: facts from all sources are concatenated", async () => {
    const fact1 = { label: "Founded", value: "1870" };
    const fact2 = { label: "Population", value: "3,600,000" };

    wikidataLookup.mockResolvedValueOnce({ facts: [fact1] });
    wikipediaLookup.mockResolvedValueOnce({ facts: [fact2] });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.facts).toEqual([fact1, fact2]);
  });

  it("provenance: merges actual record sources and removes duplicates", async () => {
    const overture = { sourceId: "overture", dataset: "Overture Maps", release: "2026-07-22.0" };
    const foursquare = {
      sourceId: "foursquare",
      dataset: "Foursquare",
      recordId: "fsq-1",
    };
    wikidataLookup.mockResolvedValueOnce({ provenance: [overture, foursquare] });
    wikipediaLookup.mockResolvedValueOnce({ provenance: [overture] });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));

    expect(result.provenance).toEqual([overture, foursquare]);
  });

  it("external IDs: merged, first value per key wins", async () => {
    wikidataLookup.mockResolvedValueOnce({
      externalIds: { yelp: "biz-abc", google_maps: "123456" },
    });
    wikipediaLookup.mockResolvedValueOnce({
      externalIds: { yelp: "biz-other", tripadvisor: "loc-123" },
    });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.externalIds).toEqual({
      yelp: "biz-abc",
      google_maps: "123456",
      tripadvisor: "loc-123",
    });
  });

  it("one source fails, others are still merged", async () => {
    wikidataLookup.mockRejectedValueOnce(new Error("Wikidata down"));
    wikipediaLookup.mockResolvedValueOnce({ description: "From Wikipedia" });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result.description).toBe("From Wikipedia");
  });

  it("all sources fail → returns {}", async () => {
    wikidataLookup.mockRejectedValueOnce(new Error("fail"));
    wikipediaLookup.mockRejectedValueOnce(new Error("fail"));

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result).toEqual({});
  });

  it("all sources return null → returns {}", async () => {
    wikidataLookup.mockResolvedValueOnce(null);
    wikipediaLookup.mockResolvedValueOnce(null);

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));
    expect(result).toEqual({});
  });

  it("forwards the caller's request-local JSON scope to every enabled source, and only when supplied", async () => {
    wikidataLookup.mockResolvedValue(null);
    wikipediaLookup.mockResolvedValue(null);
    const { createRequestJsonScope } = await import("@openmapx/core");
    const { getPlaceKnowledge } = await import("../index.js");
    const jsonScope = createRequestJsonScope();

    await getPlaceKnowledge(makePlace({ wikidata: "Q42" }), "en", { jsonScope });
    for (const lookup of [wikidataLookup, wikipediaLookup]) {
      expect(lookup.mock.calls[0]?.[2].jsonScope).toBe(jsonScope);
    }

    wikidataLookup.mockClear();
    await getPlaceKnowledge(makePlace({ wikidata: "Q42" }), "en");
    expect(wikidataLookup.mock.calls[0]?.[2]).not.toHaveProperty("jsonScope");
  });

  it("does not hand the JSON scope to a policy-disallowed integration", async () => {
    gatedIntegrationsMock.mockResolvedValueOnce(new Set(["knowledge-wikipedia"]));
    wikidataLookup.mockResolvedValueOnce(null);
    const { createRequestJsonScope } = await import("@openmapx/core");
    const { getPlaceKnowledge } = await import("../index.js");
    const jsonScope = createRequestJsonScope();

    await getPlaceKnowledge(makePlace({ wikipedia: "en:Article" }), "en", { jsonScope });

    expect(wikipediaLookup).not.toHaveBeenCalled();
    expect(wikidataLookup.mock.calls[0]?.[2].jsonScope).toBe(jsonScope);
  });

  it("skips knowledge sources from policy-disallowed integrations", async () => {
    // Gate the wikidata integration; only wikipedia should be consulted + merged.
    gatedIntegrationsMock.mockResolvedValueOnce(new Set(["knowledge-wikidata"]));
    wikidataLookup.mockResolvedValueOnce({ description: "Wikidata desc" });
    wikipediaLookup.mockResolvedValueOnce({ description: "Wikipedia desc" });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));

    expect(wikidataLookup).not.toHaveBeenCalled();
    expect(result.description).toBe("Wikipedia desc");
  });

  it("optionality: enrichment output is unchanged when knowledge-overture is not registered", async () => {
    wikidataLookup.mockReset();
    wikipediaLookup.mockReset();
    wikidataLookup.mockResolvedValueOnce({ description: "Wikidata desc" });
    wikipediaLookup.mockResolvedValueOnce({ description: "Wikipedia desc" });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));

    expect(result.description).toBe("Wikidata desc");
    expect(result.brand).toBeUndefined();
    expect(result.names).toBeUndefined();
  });

  it("merges brand, names, address, and contacts from the first non-null source", async () => {
    wikidataLookup.mockReset();
    wikipediaLookup.mockReset();
    wikidataLookup.mockResolvedValueOnce({
      brand: { name: "Starbucks", wikidata: "Q37158" },
      names: { de: "Starbucks" },
      email: "hello@example.test",
      address: "Example Street 1",
      city: "Berlin",
      countryCode: "de",
    });
    wikipediaLookup.mockResolvedValueOnce({
      brand: { name: "Other Brand" },
    });

    const { getPlaceKnowledge } = await import("../index.js");
    const result = await getPlaceKnowledge(makePlace({ wikidata: "Q42" }));

    expect(result.brand).toEqual({ name: "Starbucks", wikidata: "Q37158" });
    expect(result.names).toEqual({ de: "Starbucks" });
    expect(result.email).toBe("hello@example.test");
    expect(result.address).toBe("Example Street 1");
    expect(result.city).toBe("Berlin");
    expect(result.countryCode).toBe("de");
  });
});
