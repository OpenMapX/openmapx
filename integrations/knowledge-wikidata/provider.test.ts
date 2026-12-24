import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wikidataSource } from "./provider.js";

// The Wikidata provider reads a `wbgetentities` claims/descriptions/sitelinks
// payload and maps it to a KnowledgeResult: capitalised description, Wikipedia
// URL + extract, a Commons lead image, external-platform IDs, and typed facts
// (time → year, quantity → unit-labelled number, item → labels resolved by a
// second batch call). These tests pin those transforms. The mock routes by URL
// substring so a single `lookup()` (entity → summary → commons → labels) is
// driven from one responder.

function entityBody() {
  return {
    entities: {
      Q243: {
        descriptions: { en: { value: "iron lattice tower in Paris, France" } },
        sitelinks: { enwiki: { title: "Eiffel Tower" } },
        claims: {
          // Lead image (P18) — a Commons filename.
          P18: [
            {
              rank: "normal",
              mainsnak: {
                snaktype: "value",
                datavalue: { type: "string", value: "Tour Eiffel Wikimedia Commons.jpg" },
              },
            },
          ],
          // Founded (P571) — time.
          P571: [
            {
              rank: "normal",
              mainsnak: {
                snaktype: "value",
                datavalue: {
                  type: "time",
                  value: { time: "+1889-03-31T00:00:00Z", precision: 11 },
                },
              },
            },
          ],
          // Height (P2048) — quantity with a metre unit (Q11573).
          P2048: [
            {
              rank: "normal",
              mainsnak: {
                snaktype: "value",
                datavalue: {
                  type: "quantity",
                  value: { amount: "330", unit: "http://www.wikidata.org/entity/Q11573" },
                },
              },
            },
          ],
          // Architect (P84) — item resolved via the labels batch call.
          P84: [
            {
              rank: "normal",
              mainsnak: {
                snaktype: "value",
                datavalue: { type: "wikibase-entityid", value: { id: "Q92608" } },
              },
            },
          ],
          // External platform ID (P2013 → facebook).
          P2013: [
            {
              rank: "normal",
              mainsnak: {
                snaktype: "value",
                datavalue: { type: "string", value: "TourEiffel" },
              },
            },
          ],
        },
      },
    },
  };
}

let mockFetch: ReturnType<typeof vi.fn>;
let routes: Record<string, unknown>;

beforeEach(() => {
  routes = {};
  mockFetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    for (const [pattern, body] of Object.entries(routes)) {
      if (url.includes(pattern)) {
        return Response.json(body);
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Wikidata knowledge provider", () => {
  it("surfaces an entity fetch failure to card and ordinary lookups alike", async () => {
    mockFetch.mockResolvedValue(new Response("busy", { status: 503 }));
    await expect(
      wikidataSource.lookup({ wikidata: "Q243" }, "en", { cardPhoto: true }),
    ).rejects.toMatchObject({ status: 503 });
    await expect(wikidataSource.lookup({ wikidata: "Q243" })).rejects.toMatchObject({
      status: 503,
    });
  });
  it("uses the requested language and fills its gaps with English", async () => {
    const body = entityBody();
    routes = {
      "props=claims": body,
      "de.wikipedia.org": { extract: "Der Eiffelturm ist ein Turm in Paris." },
      "en.wikipedia.org": { extract: "The Eiffel Tower is a tower in Paris." },
      "props=labels": { entities: { Q92608: { labels: { mul: { value: "Gustave Eiffel" } } } } },
    };
    const english = await wikidataSource.lookup({ wikidata: "Q243" }, "de");
    expect(english).toMatchObject({
      description: "Iron lattice tower in Paris, France",
      wikipediaUrl: "https://en.wikipedia.org/wiki/Eiffel_Tower",
      wikipediaExtract: "The Eiffel Tower is a tower in Paris.",
    });
    expect(english?.facts).toContainEqual({ label: "Architect", value: "Gustave Eiffel" });

    Object.assign(body.entities.Q243.descriptions, { de: { value: "Turm in Paris" } });
    Object.assign(body.entities.Q243.sitelinks, { dewiki: { title: "Eiffelturm" } });
    expect(await wikidataSource.lookup({ wikidata: "Q243" }, "de")).toMatchObject({
      description: "Turm in Paris",
      wikipediaUrl: "https://de.wikipedia.org/wiki/Eiffelturm",
      wikipediaExtract: "Der Eiffelturm ist ein Turm in Paris.",
    });
  });
  it("starts all independent enrichment requests before waiting and retains partial results", async () => {
    const pending = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>();
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes("props=claims")) return Response.json(entityBody());
      const key = url.includes("/page/summary/")
        ? "summary"
        : url.includes("titles=")
          ? "image"
          : "labels";
      const deferred = Promise.withResolvers<Response>();
      pending.set(key, deferred);
      return deferred.promise;
    });

    const lookup = wikidataSource.lookup({ wikidata: "Q243" });
    try {
      await vi.waitFor(() =>
        expect([...pending.keys()].sort()).toEqual(["image", "labels", "summary"]),
      );
      // Complete in the opposite order; optional summary failure must not discard facts/image.
      pending.get("labels")?.resolve(
        Response.json({
          entities: { Q92608: { labels: { en: { value: "Gustave Eiffel" } } } },
        }),
      );
      pending.get("image")?.resolve(Response.json({ query: { pages: {} } }));
      pending.get("summary")?.reject(new Error("summary unavailable"));
      const result = await lookup;
      expect(result?.wikipediaExtract).toBeUndefined();
      expect(result?.photos).toBeUndefined();
      expect(result?.facts).toEqual([
        { label: "Founded", value: "1889" },
        { label: "Height", value: "330 m" },
        { label: "Architect", value: "Gustave Eiffel" },
      ]);
    } finally {
      mockFetch.mockResolvedValue(new Response(null, { status: 503 }));
      for (const deferred of pending.values())
        deferred.resolve(new Response(null, { status: 503 }));
      await lookup;
    }
  });

  it("returns null when the wikidata tag is absent", async () => {
    expect(await wikidataSource.lookup({})).toBeNull();
  });

  it("maps description, wikipedia URL/extract, facts, image and external IDs", async () => {
    routes = {
      "props=claims": entityBody(),
      "/page/summary/": { extract: "The Eiffel Tower is a wrought-iron lattice tower." },
      "titles=": { query: { pages: {} } }, // commons metadata: none → FilePath fallback.
      "props=labels": { entities: { Q92608: { labels: { en: { value: "Gustave Eiffel" } } } } },
    };

    const result = await wikidataSource.lookup({ wikidata: "Q243" });

    // Description is capitalised.
    expect(result?.description).toBe("Iron lattice tower in Paris, France");
    expect(result?.wikipediaUrl).toBe("https://en.wikipedia.org/wiki/Eiffel_Tower");
    expect(result?.wikipediaExtract).toBe("The Eiffel Tower is a wrought-iron lattice tower.");
    expect(result?.wikipediaExtractSource).toEqual(["knowledge-wikidata", "knowledge-wikipedia"]);
    expect(result?.externalIds).toEqual({ facebook: "TourEiffel" });
    expect(result?.facts).toEqual([
      { label: "Founded", value: "1889" },
      { label: "Height", value: "330 m" },
      { label: "Architect", value: "Gustave Eiffel" },
    ]);
  });

  it("defers the image when Commons metadata is missing", async () => {
    routes = {
      "props=claims": entityBody(),
      "/page/summary/": { extract: "x" },
      "titles=": { query: { pages: {} } },
      "props=labels": { entities: {} },
    };

    const result = await wikidataSource.lookup({ wikidata: "Q243" });

    expect(result?.photos).toBeUndefined();
  });

  it("requests the entity with the caller's language", async () => {
    routes = {
      "props=claims": entityBody(),
      "/page/summary/": { extract: "x" },
      "titles=": { query: { pages: {} } },
      "props=labels": { entities: {} },
    };

    await wikidataSource.lookup({ wikidata: "Q243" }, "de");

    const entityUrl = mockFetch.mock.calls
      .map((c) => String(c[0]))
      .find((u) => u.includes("props=claims"));
    expect(entityUrl).toContain("ids=Q243");
    expect(entityUrl).toContain("languages=de");
    expect(entityUrl).toContain("sitefilter=dewiki");
  });

  it("rejects when the entity request fails, rather than answering no entity", async () => {
    routes = {}; // entity fetch resolves to 404.

    await expect(wikidataSource.lookup({ wikidata: "Q243" })).rejects.toThrow();
  });

  it("returns null when the entity is not present in the response", async () => {
    routes = { "props=claims": { entities: {} } };

    expect(await wikidataSource.lookup({ wikidata: "Q243" })).toBeNull();
  });

  it("tells an unknown entity from an error, which both arrive with HTTP 200", async () => {
    routes = { "props=claims": { error: { code: "no-such-entity" } } };
    expect(await wikidataSource.lookup({ wikidata: "Q1;Q2" })).toBeNull();

    routes = { "props=claims": { error: { code: "maxlag" } } };
    await expect(wikidataSource.lookup({ wikidata: "Q243" })).rejects.toThrow("maxlag");
  });
});

describe("Wikidata facts", () => {
  const claim = (type: string, value: unknown) => [
    { rank: "normal", mainsnak: { snaktype: "value", datavalue: { type, value } } },
  ];
  const quantity = (amount: string, unit = "1") =>
    claim("quantity", {
      amount,
      unit: unit === "1" ? unit : `http://www.wikidata.org/entity/${unit}`,
    });

  async function facts(claims: Record<string, unknown>, lang?: string) {
    routes = { "props=claims": { entities: { Q243: { claims } } } };
    return (await wikidataSource.lookup({ wikidata: "Q243" }, lang))?.facts;
  }

  it.each([
    ["+0.44", "Q712226", "0.44 km²"],
    ["+0.00443", "Q712226", "0.00443 km²"],
    ["+8848.86", "Q11573", "8,848.86 m"],
    ["+12.3456789", "Q35852", "12.35 ha"],
    ["+2.35", "Q81292", "2.35 ac"],
    ["-430.5", "Q11573", "-430.5 m"],
    ["+185", "Q174728", "185 cm"],
  ])("keeps the decimals and the unit of %s %s", async (amount, unit, value) => {
    expect(await facts({ P2046: quantity(amount, unit) })).toEqual([{ label: "Area", value }]);
  });

  it("formats decimals for the caller's language", async () => {
    expect(await facts({ P2048: quantity("+8848.86", "Q11573") }, "de")).toEqual([
      { label: "Height", value: "8.848,86 m" },
    ]);
  });

  it("leaves out a measurement whose unit it cannot name", async () => {
    expect(
      await facts({ P2046: quantity("+12", "Q216795"), P2048: quantity("+330") }),
    ).toBeUndefined();
  });

  it("shows a count whatever it counts", async () => {
    expect(await facts({ P1083: quantity("+81365", "Q63443976") })).toEqual([
      { label: "Capacity", value: "81,365" },
    ]);
  });

  it.each([
    ["+1889-03-31T00:00:00Z", 11, "1889"],
    ["+1889-00-00T00:00:00Z", 9, "1889"],
    ["+1870-00-00T00:00:00Z", 8, "1870–1879"],
    ["+1250-00-00T00:00:00Z", 7, "1201–1300"],
    ["+1300-00-00T00:00:00Z", 7, "1201–1300"],
    ["+1500-00-00T00:00:00Z", 6, "1001–2000"],
    ["-0356-07-20T00:00:00Z", 11, "356 BCE"],
    ["-0350-00-00T00:00:00Z", 8, "359–350 BCE"],
    ["-0450-00-00T00:00:00Z", 7, "500–401 BCE"],
    ["-10000-00-00T00:00:00Z", 9, "10000 BCE"],
  ])("shows %s with precision %i as %s", async (time, precision, value) => {
    expect(await facts({ P571: claim("time", { time, precision }) })).toEqual([
      { label: "Founded", value },
    ]);
  });

  it("leaves out a date known only to ten thousand years or worse", async () => {
    expect(
      await facts({ P571: claim("time", { time: "-50000-00-00T00:00:00Z", precision: 5 }) }),
    ).toBeUndefined();
  });
});
