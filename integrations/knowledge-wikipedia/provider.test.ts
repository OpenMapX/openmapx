import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wikipediaSource } from "./provider.js";

// The Wikipedia knowledge provider resolves the OSM `wikipedia` tag
// ("en:Title" or "Title") against the REST summary endpoint, then enriches the
// lead image with Commons metadata. These tests pin the lang/title split, the
// summary → KnowledgeResult mapping, the upload-URL → Commons-filename
// extraction, and the metadata-failure fallback.

function summaryBody(overrides: Record<string, unknown> = {}) {
  return {
    description: "Iron lattice tower in Paris",
    extract: "The Eiffel Tower is a wrought-iron lattice tower on the Champ de Mars in Paris.",
    thumbnail: {
      source:
        "https://upload.wikimedia.org/wikipedia/commons/thumb/8/85/Tour_Eiffel.jpg/320px-Tour_Eiffel.jpg",
      width: 320,
      height: 480,
    },
    originalimage: {
      source: "https://upload.wikimedia.org/wikipedia/commons/8/85/Tour_Eiffel.jpg",
      width: 2000,
      height: 3000,
    },
    content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Eiffel_Tower" } },
    ...overrides,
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

describe("Wikipedia knowledge provider", () => {
  it("surfaces a summary rate limit to card and ordinary lookups alike", async () => {
    mockFetch.mockResolvedValue(
      new Response("busy", { status: 429, headers: { "Retry-After": "9" } }),
    );
    await expect(
      wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" }, "en", { cardPhoto: true }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: 9000 });
    await expect(wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" })).rejects.toMatchObject({
      status: 429,
    });
  });
  it("answers no article when Wikipedia has none", async () => {
    mockFetch.mockResolvedValue(new Response("missing", { status: 404 }));
    expect(await wikipediaSource.lookup({ wikipedia: "en:No Such Article" })).toBeNull();
  });
  it("returns null when the wikipedia tag is absent", async () => {
    expect(await wikipediaSource.lookup({})).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    [{ wikipedia: "localhost/:Article" }, undefined],
    [{ wikipedia: "Article" }, "localhost/"],
    [{ wikipedia: "de:" }, undefined],
  ])("rejects malformed language or title without a fetch", async (tags, lang) => {
    expect(await wikipediaSource.lookup(tags, lang)).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("splits an 'en:Title' tag and maps the summary into a KnowledgeResult", async () => {
    routes = {
      "/page/summary/": summaryBody(),
      // Commons metadata lookup for the lead image — return none so we exercise
      // the summary mapping without the rich-photo branch.
      "titles=": { query: { pages: {} } },
    };

    const result = await wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" });

    expect(result).toMatchObject({
      description: "Iron lattice tower in Paris",
      wikipediaExtract: summaryBody().extract,
      wikipediaExtractSource: "knowledge-wikipedia",
      wikipediaUrl: "https://en.wikipedia.org/wiki/Eiffel_Tower",
    });
    const summaryUrl = mockFetch.mock.calls
      .map((c) => String(c[0]))
      .find((u) => u.includes("/page/summary/"));
    expect(summaryUrl).toBe("https://en.wikipedia.org/api/rest_v1/page/summary/Eiffel_Tower");
  });

  it("derives the language from the tag prefix, not the lang arg", async () => {
    routes = { "/page/summary/": summaryBody(), "titles=": { query: { pages: {} } } };

    await wikipediaSource.lookup({ wikipedia: "de:Eiffelturm" }, "en");

    const summaryUrl = mockFetch.mock.calls
      .map((c) => String(c[0]))
      .find((u) => u.includes("/page/summary/"));
    expect(summaryUrl).toBe("https://de.wikipedia.org/api/rest_v1/page/summary/Eiffelturm");
  });

  it.each([
    ["de", "de"],
    [undefined, "en"],
  ])("uses fallback language %s for an unprefixed title", async (lang, expectedLanguage) => {
    routes = {
      "/page/summary/": summaryBody({ thumbnail: undefined, originalimage: undefined }),
    };
    const result = await wikipediaSource.lookup({ wikipedia: "Eiffel Tower" }, lang);
    expect(result?.description).toBe("Iron lattice tower in Paris");
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      `https://${expectedLanguage}.wikipedia.org/api/rest_v1/page/summary/Eiffel_Tower`,
    );
  });

  it("defers a thumbnail-only image when Commons cannot supply its credit", async () => {
    routes = {
      "/page/summary/": summaryBody({ originalimage: undefined }),
      "titles=": { query: { pages: {} } },
    };
    const result = await wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" });
    expect(result?.photos).toBeUndefined();
    expect(mockFetch.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringContaining("titles=File%3ATour_Eiffel.jpg"),
    );
  });

  it("withholds an image with no Commons file identity without requesting metadata", async () => {
    routes = {
      "/page/summary/": summaryBody({
        thumbnail: undefined,
        originalimage: {
          source: "https://some-cdn.example.com/image.jpg",
          width: 800,
          height: 600,
        },
      }),
    };
    const result = await wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" });
    expect(result?.description).toBe("Iron lattice tower in Paris");
    expect(result?.photos).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("returns null when a successful summary has no extractable data", async () => {
    routes = { "/page/summary/": {} };
    expect(await wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" })).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("extracts the Commons filename and attaches the rich photo", async () => {
    routes = {
      "/page/summary/": summaryBody(),
      "titles=": {
        query: {
          pages: {
            "1": {
              title: "File:Tour Eiffel.jpg",
              imageinfo: [
                {
                  url: "https://upload.wikimedia.org/wikipedia/commons/8/85/Tour_Eiffel.jpg",
                  thumburl: "https://upload.wikimedia.org/thumb/8/85/Tour_Eiffel.jpg/800px.jpg",
                  mime: "image/jpeg",
                  mediatype: "BITMAP",
                  extmetadata: {
                    Artist: { value: "Benh LIEU SONG" },
                    LicenseShortName: { value: "CC BY-SA 3.0" },
                    LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/3.0/" },
                  },
                },
              ],
            },
          },
        },
      },
    };

    const result = await wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" });

    expect(result?.photos).toHaveLength(1);
    // The file is credited to Commons independently of the article supplier.
    expect(result?.photos?.[0]).toMatchObject({
      source: "wikimedia-commons",
      author: "Benh LIEU SONG",
      licensing: licensingFromDeclaration("CC BY-SA 3.0", undefined, "Commons file", "imagery"),
    });
    const titlesUrl = mockFetch.mock.calls
      .map((c) => String(c[0]))
      .find((u) => u.includes("titles="));
    expect(titlesUrl).toContain("titles=File%3ATour_Eiffel.jpg");
  });

  it("defers the image when Commons metadata is unavailable", async () => {
    routes = { "/page/summary/": summaryBody(), "titles=": { query: { pages: {} } } };

    const result = await wikipediaSource.lookup({ wikipedia: "en:Eiffel Tower" });

    expect(result?.photos).toBeUndefined();
  });

  it("returns null when the summary request fails", async () => {
    routes = {}; // summary fetch resolves to 404.

    expect(await wikipediaSource.lookup({ wikipedia: "en:Nonexistent" })).toBeNull();
  });
});
