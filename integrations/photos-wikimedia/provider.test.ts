import { nth } from "@openmapx/integration-framework/testing";
import { formatLicensing, licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { wikimediaProvider } from "./provider.js";

// The Wikimedia provider resolves the OSM `wikimedia_commons` tag (File:/
// Category:) and runs a coordinate geosearch, both against the Commons
// `w/api.php`. These tests pin the rich-metadata parse (author/license/page
// URL from extmetadata), the File:-tag direct path, the geosearch size/extension
// filters, and the requested generators. The mock routes by URL so a single
// `search()` call (tags then geo) can be driven from one responder.

/** The provider implements the optional tag search, which these tests exercise. */
function searchByTags(...args: Parameters<NonNullable<typeof wikimediaProvider.searchByTags>>) {
  if (!wikimediaProvider.searchByTags) throw new Error("The Wikimedia provider searches by tags");
  return wikimediaProvider.searchByTags(...args);
}

function commonsPage(overrides: Record<string, unknown> = {}) {
  return {
    title: "File:Eiffel Tower.jpg",
    imageinfo: [
      {
        url: "https://upload.wikimedia.org/wikipedia/commons/a/a8/Eiffel_Tower.jpg",
        thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a8/Eiffel.jpg/800px.jpg",
        size: 2_000_000,
        width: 4000,
        height: 3000,
        mime: "image/jpeg",
        mediatype: "BITMAP",
        extmetadata: {
          Artist: { value: '<a href="/wiki/User:Jane">Jane Doe</a>' },
          LicenseShortName: { value: "CC BY-SA 4.0" },
          LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/4.0" },
          DateTimeOriginal: { value: "2022-07-01 12:00:00" },
        },
      },
    ],
    coordinates: [{ lat: 48.8584, lon: 2.2945 }],
    ...overrides,
  };
}

function mockOkText(data: unknown) {
  return JSON.stringify(data);
}

let mockFetch: ReturnType<typeof vi.fn>;
// url-substring → JSON body for that endpoint.
let routes: Record<string, unknown>;

beforeEach(() => {
  routes = {};
  mockFetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    for (const [pattern, body] of Object.entries(routes)) {
      if (url.includes(pattern)) {
        return new Response(mockOkText(body), {
          headers: { "content-type": "application/json" },
        });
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

describe("Wikimedia photo provider — File: tag", () => {
  it("returns no tag photos without contacting Commons when the tag is absent", async () => {
    expect(await searchByTags({ name: "Test" })).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it("surfaces a metadata rate limit in strict card lookup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("busy", { status: 429, headers: { "Retry-After": "4" } })),
    );
    await expect(
      searchByTags({ wikimedia_commons: "File:Photo.jpg" }, undefined, {
        strict: true,
      }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: 4000 });
  });
  it("preserves rich credit when Commons normalizes an explicitly tagged title", async () => {
    routes = {
      "titles=": {
        query: {
          normalized: [{ from: "File:eiffel_Tower.jpg", to: "File:Eiffel Tower.jpg" }],
          pages: { "1": commonsPage() },
        },
      },
    };

    const photos = await searchByTags({
      wikimedia_commons: "  File:eiffel_Tower.jpg  ",
    });
    expect(photos).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(photos[0]).toMatchObject({
      author: "Jane Doe",
      licensing: licensingFromDeclaration("CC BY-SA 4.0", undefined, "Commons file", "imagery"),
      source: "wikimedia-commons",
    });
  });
  it("preserves rich credit through an explicit Commons redirect", async () => {
    routes = {
      "titles=": {
        query: {
          normalized: [{ from: "File:old_photo.jpg", to: "File:Old photo.jpg" }],
          redirects: [{ from: "File:Old photo.jpg", to: "File:Eiffel Tower.jpg" }],
          pages: { "1": commonsPage() },
        },
      },
    };

    const photos = await searchByTags({
      wikimedia_commons: "File:old_photo.jpg",
    });
    expect(photos[0]).toMatchObject({
      author: "Jane Doe",
      licensing: licensingFromDeclaration("CC BY-SA 4.0", undefined, "Commons file", "imagery"),
    });
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("redirects=1");
  });
  it("does not fall back from an image-named alias redirected to audio", async () => {
    routes = {
      "titles=": {
        query: {
          redirects: [{ from: "File:Misleading.jpg", to: "File:Actual.ogg" }],
          pages: {
            "1": commonsPage({
              title: "File:Actual.ogg",
              imageinfo: [
                { ...commonsPage().imageinfo[0], mime: "application/ogg", mediatype: "AUDIO" },
              ],
            }),
          },
        },
      },
    };
    expect(await searchByTags({ wikimedia_commons: "File:Misleading.jpg" })).toEqual([]);
  });
  it.each(["Misleading.jpg", "misleading.jpg"])(
    "does not fall back when image-named File %s has explicit audio MIME",
    async (filename) => {
      routes = {
        "titles=": {
          query: {
            pages: {
              "1": commonsPage({
                title: "File:Misleading.jpg",
                imageinfo: [
                  {
                    ...commonsPage().imageinfo[0],
                    mime: "application/ogg",
                    mediatype: "AUDIO",
                    url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Misleading.jpg",
                    thumburl:
                      "https://commons.wikimedia.org/w/resources/assets/file-type-icons/fileicon-ogg.png",
                  },
                ],
              }),
            },
          },
        },
      };

      expect(await searchByTags({ wikimedia_commons: `File:${filename}` })).toEqual([]);
    },
  );
  it("does not turn an audio file's PNG icon into a photo", async () => {
    routes = {
      "titles=": {
        query: {
          pages: {
            "1": commonsPage({
              title: "File:De-Aachen.ogg",
              imageinfo: [
                {
                  ...commonsPage().imageinfo[0],
                  mime: "application/ogg",
                  mediatype: "AUDIO",
                  url: "https://upload.wikimedia.org/wikipedia/commons/2/23/De-Aachen.ogg",
                  thumburl:
                    "https://commons.wikimedia.org/w/resources/assets/file-type-icons/fileicon-ogg.png",
                },
              ],
            }),
          },
        },
      },
      "generator=geosearch": { query: { pages: {} } },
    };

    expect(await searchByTags({ wikimedia_commons: "File:De-Aachen.ogg" })).toEqual([]);
  });
  it("returns the rich PlacePhoto parsed from Commons extmetadata", async () => {
    // `titles=` is unique to the fetchCommonsMetadata call.
    routes = {
      "titles=": { query: { pages: { "1": commonsPage() } } },
      "generator=geosearch": { query: { pages: {} } },
    };

    const photos = await wikimediaProvider.search({
      lat: 48.8584,
      lng: 2.2945,
      osmTags: { wikimedia_commons: "File:Eiffel Tower.jpg" },
    });

    expect(photos[0]).toMatchObject({
      url: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a8/Eiffel.jpg/800px.jpg",
      source: "wikimedia-commons",
      author: "Jane Doe",
      authorUrl: "https://commons.wikimedia.org/wiki/User:Jane",
      licensing: licensingFromDeclaration(
        "CC BY-SA 4.0",
        "https://creativecommons.org/licenses/by-sa/4.0",
        "Commons file",
        "imagery",
      ),
      coordinates: [2.2945, 48.8584],
    });
    expect(photos[0]?.pageUrl).toContain("commons.wikimedia.org/wiki/File:Eiffel_Tower.jpg");
  });

  it("defers the image when Commons returns no metadata", async () => {
    routes = {
      "titles=": { query: { pages: {} } },
      "generator=geosearch": { query: { pages: {} } },
    };

    const photos = await wikimediaProvider.search({
      lat: 0,
      lng: 0,
      osmTags: { wikimedia_commons: "File:Missing.jpg" },
    });

    expect(photos).toEqual([]);
  });
});

describe("Wikimedia photo provider — Category tag", () => {
  it("excludes Commons audio and video icons while preserving JPEG attribution", async () => {
    routes = {
      "generator=categorymembers": {
        query: {
          pages: {
            "1": commonsPage({
              title: "File:De-Aachen.ogg",
              imageinfo: [
                {
                  ...commonsPage().imageinfo[0],
                  mime: "application/ogg",
                  mediatype: "AUDIO",
                  thumburl:
                    "https://commons.wikimedia.org/w/resources/assets/file-type-icons/fileicon-ogg.png",
                },
              ],
            }),
            "2": commonsPage({
              title: "File:Aachen.webm",
              imageinfo: [
                { ...commonsPage().imageinfo[0], mime: "video/webm", mediatype: "VIDEO" },
              ],
            }),
            "3": commonsPage(),
          },
        },
      },
    };

    const photos = await searchByTags({ wikimedia_commons: "Category:Aachen" });

    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatchObject({
      author: "Jane Doe",
      licensing: licensingFromDeclaration("CC BY-SA 4.0", undefined, "Commons file", "imagery"),
    });
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("mime%7Cmediatype");
  });
  it("leaves out logos and plans drawn as SVG", async () => {
    routes = {
      "generator=categorymembers": {
        query: {
          pages: {
            "1": commonsPage({
              title: "File:Logo.svg",
              imageinfo: [{ ...commonsPage().imageinfo[0], mime: "image/svg+xml" }],
            }),
            "2": commonsPage(),
          },
        },
      },
    };
    const photos = await searchByTags({ wikimedia_commons: "Category:Paris" });
    expect(photos.map((photo) => photo.pageUrl)).toEqual([
      "https://commons.wikimedia.org/wiki/File:Eiffel_Tower.jpg",
    ]);
  });
  it.each(["Category:Paris", "Paris"])(
    "requests categorymembers for %s and parses each page",
    async (tag) => {
      routes = {
        "generator=categorymembers": {
          query: {
            pages: { "10": commonsPage(), "11": commonsPage({ title: "File:Second.jpg" }) },
          },
        },
        "generator=geosearch": { query: { pages: {} } },
      };

      const photos = await searchByTags({ wikimedia_commons: tag });

      expect(photos).toHaveLength(2);
      expect(photos.map((photo) => photo.pageUrl)).toEqual([
        "https://commons.wikimedia.org/wiki/File:Eiffel_Tower.jpg",
        "https://commons.wikimedia.org/wiki/File:Second.jpg",
      ]);
      expect(photos[0]?.author).toBe("Jane Doe");
      const catUrl = mockFetch.mock.calls
        .map((c) => String(c[0]))
        .find((u) => u.includes("generator=categorymembers"));
      expect(catUrl).toContain("gcmtitle=Category%3AParis");
      expect(catUrl).toContain("gcmtype=file");
      expect(catUrl).toContain("gcmlimit=6");
    },
  );
});

describe("Wikimedia category request bounds and failures", () => {
  it.each([
    [undefined, 6],
    [999, 6],
    [2, 2],
  ])("requests at most six category members for limit %s", async (limit, expected) => {
    routes = {
      "generator=categorymembers": {
        query: {
          pages: Object.fromEntries(
            Array.from({ length: expected }, (_, index) => [
              String(index),
              commonsPage({ title: `File:Requested ${index}.jpg` }),
            ]),
          ),
        },
      },
    };
    const photos = await searchByTags({ wikimedia_commons: "Category:Paris" }, limit);
    expect(photos).toHaveLength(expected);
    expect(photos.map((photo) => photo.pageUrl)).toEqual(
      Array.from(
        { length: expected },
        (_, index) => `https://commons.wikimedia.org/wiki/File:Requested_${index}.jpg`,
      ),
    );
    const requested = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(requested.searchParams.get("gcmlimit")).toBe(String(expected));
  });

  it.each(["unparseable metadata", "HTTP failure", "abort failure"])(
    "returns no category photos for %s",
    async (failure) => {
      routes = {
        "generator=categorymembers": {
          query: { pages: { "1": commonsPage({ imageinfo: [] }) } },
        },
      };
      if (failure === "HTTP failure")
        mockFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      if (failure === "abort failure")
        mockFetch.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
      expect(await searchByTags({ wikimedia_commons: "Category:Paris" })).toEqual([]);
    },
  );
});

describe("Wikimedia photo provider — geosearch", () => {
  it("returns the nearest file first, not the one uploaded first", async () => {
    routes = {
      "generator=geosearch": {
        query: {
          pages: {
            "1": commonsPage({ title: "File:Far.jpg", index: 1 }),
            "2": commonsPage({ title: "File:Farthest.jpg", index: 2 }),
            "3": commonsPage({ title: "File:Near.jpg", index: 0 }),
          },
        },
      },
    };
    const photos = await wikimediaProvider.search({ lat: 48.8584, lng: 2.2945 });
    expect(photos.map((photo) => photo.pageUrl?.split("File:")[1])).toEqual([
      "Near.jpg",
      "Far.jpg",
      "Farthest.jpg",
    ]);
  });

  it("filters out oversized originals and rejected extensions", async () => {
    routes = {
      "generator=geosearch": {
        query: {
          pages: {
            // kept — normal JPEG.
            "1": commonsPage(),
            // rejected — SVG.
            "2": commonsPage({ title: "File:Map.svg" }),
            // rejected — exceeds the 50 MB size cap.
            "3": commonsPage({
              title: "File:Huge.jpg",
              imageinfo: [{ ...commonsPage().imageinfo[0], size: 60 * 1024 * 1024 }],
            }),
            // rejected — exceeds the 8000 px dimension cap.
            "4": commonsPage({
              title: "File:Wide.jpg",
              imageinfo: [{ ...commonsPage().imageinfo[0], width: 9000 }],
            }),
          },
        },
      },
    };

    const photos = await wikimediaProvider.search({ lat: 48.8584, lng: 2.2945 });

    expect(photos).toHaveLength(1);
    const { licensing } = nth(photos, 0);
    assert.isDefined(licensing);
    expect(formatLicensing(licensing)).toBe("CC-BY-SA-4.0");
    const geoUrl = String(mockFetch.mock.calls[0]?.[0]);
    expect(geoUrl).toContain("ggscoord=48.8584%7C2.2945");
    expect(geoUrl).toContain("ggsradius=500");
  });

  it("rejects when the geosearch call fails, rather than answering no photos", async () => {
    routes = {}; // every fetch resolves to 404.

    await expect(wikimediaProvider.search({ lat: 48.8584, lng: 2.2945 })).rejects.toThrow();
  });

  it("rejects when Commons answers a search with an error and HTTP 200", async () => {
    const busy = { error: { code: "cirrussearch-too-busy-error", info: "Please try again" } };
    routes = { "generator=geosearch": busy, "generator=categorymembers": busy };
    const category = { wikimedia_commons: "Category:Paris" };

    for (const osmTags of [undefined, { name: "Museum" }, category])
      await expect(
        wikimediaProvider.search({ lat: 48.8584, lng: 2.2945, osmTags }),
      ).rejects.toThrow("cirrussearch-too-busy-error");
    await expect(searchByTags(category, undefined, { strict: true })).rejects.toThrow(
      "cirrussearch-too-busy-error",
    );
    expect(await searchByTags(category)).toEqual([]);
  });
});
