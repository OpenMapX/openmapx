import { createHash } from "node:crypto";
import { effectiveProviderOrder, type LoadedIntegration } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import type { PhotoProvider } from "@openmapx/provider-kit/photos";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "../index.js";
import {
  createOsmImagePhotoProvider,
  getPhotoProviders,
  searchHeroPhotos,
  searchPhotos,
} from "../orchestrator.js";

afterEach(() => vi.restoreAllMocks());

function photoProvider(id: string): PhotoProvider {
  return {
    id,
    name: id,
    search: vi.fn<PhotoProvider["search"]>().mockResolvedValue([]),
  };
}

function loadedIntegration(
  id: string,
  domains: string[],
  enabled: boolean,
  providers: PhotoProvider[],
): LoadedIntegration {
  return {
    id,
    manifest: { id, domains },
    config: {},
    directory: `/integrations/${id}`,
    isBuiltIn: true,
    enabled,
    providers: new Map([["photos", providers]]),
    strings: {},
    loadState: "loaded",
    shutdownHandlers: [],
  };
}

/** A host-like context over `integrations`, as the host's own accessors filter them. */
function hostLike(
  integrations: LoadedIntegration[],
  order: readonly string[] = integrations.map((entry) => entry.id),
  disallowed: ReadonlySet<string> = new Set(),
) {
  const ctx = createMockIntegrationContext({ id: "photos", providerOrder: { photos: order } });
  ctx.getIntegrationsByDomain = (domain) =>
    integrations.filter((entry) => entry.enabled && entry.manifest.domains.includes(domain));
  return Object.assign(ctx, {
    getDisallowedIntegrationIds: async (): Promise<Set<string>> => new Set(disallowed),
  });
}

describe("getPhotoProviders", () => {
  it("ignores disabled integrations and integrations outside the photos domain", async () => {
    const enabledPhoto = photoProvider("enabled-photo");
    const disabledPhoto = photoProvider("disabled-photo");
    const wrongDomain = photoProvider("wrong-domain");

    const providers = await getPhotoProviders(
      hostLike([
        loadedIntegration("photos-enabled", ["photos"], true, [enabledPhoto]),
        loadedIntegration("photos-disabled", ["photos"], false, [disabledPhoto]),
        loadedIntegration("reviews-only", ["reviews"], true, [wrongDomain]),
      ]),
    );

    expect(providers.map((p) => p.id)).toEqual(["enabled-photo"]);
  });

  it("preserves registration order within explicitly chosen integrations", async () => {
    const mapillary = photoProvider("mapillary");
    const flickr = photoProvider("flickr");
    const panoramax = photoProvider("panoramax");
    const wikimedia = photoProvider("wikimedia-commons");

    const providers = await getPhotoProviders(
      hostLike([
        loadedIntegration("a", ["photos"], true, [mapillary, flickr]),
        loadedIntegration("b", ["photos"], true, [panoramax, wikimedia]),
      ]),
    );

    expect(providers.map((p) => p.id)).toEqual([
      "mapillary",
      "flickr",
      "panoramax",
      "wikimedia-commons",
    ]);
  });

  it("serves the ordered providers first and appends the ones the order does not name", async () => {
    const integrations = [
      loadedIntegration("photos-mapillary", ["photos"], true, [photoProvider("mapillary")]),
      loadedIntegration("photos-flickr", ["photos"], true, [photoProvider("flickr")]),
      loadedIntegration("photos-panoramax", ["photos"], true, [photoProvider("panoramax")]),
      loadedIntegration("photos-wikimedia", ["photos"], true, [photoProvider("wikimedia")]),
      loadedIntegration("photos-acme", ["photos"], true, [photoProvider("acme")]),
    ];
    const order = ["photos-panoramax", "photos-acme", "ghost"];
    const ctx = hostLike(integrations, order);
    const served = (await getPhotoProviders(ctx)).map((p) => p.id);
    expect(served).toEqual(["panoramax", "acme", "flickr", "wikimedia", "mapillary"]);
    expect(
      effectiveProviderOrder(
        order,
        integrations.filter((entry) => entry.enabled),
        "photos",
      ).map((entry) => entry.integrationId),
    ).toEqual([
      "photos-panoramax",
      "photos-acme",
      "photos-flickr",
      "photos-wikimedia",
      "photos-mapillary",
    ]);
    expect(ctx.getProviderOrderFingerprint("photos")).toBe(
      createHash("sha256")
        .update(JSON.stringify(served.map((id) => [`photos-${id}`, id])))
        .digest("hex")
        .slice(0, 16),
    );
  });

  it("reads the data-use policy itself and leaves out a disallowed integration", async () => {
    const integrations = [
      loadedIntegration("photos-acme", ["photos"], true, [photoProvider("acme")]),
      loadedIntegration("photos-flickr", ["photos"], true, [photoProvider("flickr")]),
    ];
    const ctx = hostLike(integrations, ["photos-acme", "photos-flickr"], new Set(["photos-acme"]));
    expect((await getPhotoProviders(ctx)).map((p) => p.id)).toEqual(["flickr"]);
  });
});

describe("photo search cache key", () => {
  function keyRecorder(ctx: ReturnType<typeof hostLike>) {
    const keys: string[] = [];
    ctx.cache.withCache = async <T>(key: string) => {
      keys.push(key);
      return [] as T;
    };
    setup(ctx);
    const route = ctx.registered.routes.find((entry) => entry.path === "/search");
    if (!route) throw new Error("missing the photo search route");
    const reply = {
      header: () => reply,
      status: () => reply,
      send: () => reply,
      type: () => reply,
    };
    return async (navigation = "false") => {
      await route.handler(
        routeRequest({ query: { navigation, lat: "52.5", lng: "13.4" }, body: null }),
        reply,
      );
      return keys.at(-1) ?? "";
    };
  }

  it("separates navigation caches and skips Mapillary before dispatch", async () => {
    const restricted = photoProvider("mapillary");
    const allowed = photoProvider("panoramax");
    const ctx = hostLike([
      loadedIntegration("photos-mapillary", ["photos"], true, [restricted]),
      loadedIntegration("photos-panoramax", ["photos"], true, [allowed]),
    ]);
    const read = keyRecorder(ctx);
    expect(await read("true")).not.toBe(await read());
    ctx.cache.withCache = async (_key, _ttl, load) => load(new AbortController().signal);
    await read("true");
    expect(restricted.search).not.toHaveBeenCalled();
    expect(allowed.search).toHaveBeenCalledOnce();
    await read();
    expect(restricted.search).toHaveBeenCalledOnce();
  });

  it("follows only the photo integrations the policy disallows, hashed", async () => {
    const integrations = [
      loadedIntegration("photos-acme", ["photos"], true, [photoProvider("acme")]),
      loadedIntegration("photos-flickr", ["photos"], true, [photoProvider("flickr")]),
    ];
    const ctx = hostLike(integrations);
    const read = keyRecorder(ctx);
    const open = await read();
    ctx.getDisallowedIntegrationIds = async () => new Set(["weather-acme", "transit-acme"]);
    expect(await read()).toBe(open);
    ctx.getDisallowedIntegrationIds = async () => new Set(["weather-acme", "photos-acme"]);
    const gated = await read();
    expect(gated).not.toBe(open);
    expect(gated).not.toContain("photos-acme");
  });

  it("follows the photo provider order", async () => {
    const integrations = [
      loadedIntegration("photos-acme", ["photos"], true, [photoProvider("acme")]),
      loadedIntegration("photos-flickr", ["photos"], true, [photoProvider("flickr")]),
    ];
    const ctx = hostLike(integrations);
    const read = keyRecorder(ctx);
    const first = await read();
    expect(await read()).toBe(first);
    ctx.getProviderOrder = () => ["photos-flickr", "photos-acme"];
    expect(await read()).not.toBe(first);
  });
});

describe("searchHeroPhotos", () => {
  it("reports failed providers in strict lookup while retaining another provider's photo", async () => {
    const photo = {
      url: "https://upload.wikimedia.org/a.jpg",
      source: "wikimedia",
      author: "Artist",
      licensing: licensingFromDeclaration(
        "CC BY 4.0",
        "https://creativecommons.org/licenses/by/4.0/",
      ),
      pageUrl: "https://commons.wikimedia.org/wiki/File:A.jpg",
    };
    const error = Object.assign(new Error("throttled"), { status: 429, retryAfterMs: 7000 });
    const failed = {
      ...photoProvider("failed"),
      searchByTags: vi.fn(async () => {
        throw error;
      }),
    };
    const successful = { ...photoProvider("success"), searchByTags: vi.fn(async () => [photo]) };
    const errors: unknown[] = [];
    const photos = await searchHeroPhotos(
      { wikimedia_commons: "File:Photo.jpg" },
      [failed, successful],
      { strict: true, onError: (reason) => errors.push(reason) },
    );
    expect(photos).toEqual([photo]);
    expect(errors).toEqual([error]);
  });
  it("resolves OSM Commons filenames through per-file metadata", async () => {
    const photos = await searchHeroPhotos(
      { image: "https://example.com/place.jpg", "image:0": "File:Example.jpg" },
      [
        createOsmImagePhotoProvider({
          config: { osmImages: true },
          http: {
            get: async () => ({
              query: {
                pages: {
                  1: {
                    title: "File:Example.jpg",
                    imageinfo: [
                      {
                        url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Example.jpg",
                        mime: "image/jpeg",
                        extmetadata: {
                          Artist: { value: "Creator" },
                          LicenseShortName: { value: "CC BY 4.0" },
                          LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
                        },
                      },
                    ],
                  },
                },
              },
            }),
          },
        } as never),
      ],
    );
    expect(photos).toHaveLength(2);
    expect(photos[0]).toEqual({ url: "https://example.com/place.jpg", source: "osm" });
    expect(photos[1]).toMatchObject({
      source: "wikimedia-commons",
      author: "Creator",
      licensing: licensingFromDeclaration("CC BY 4.0", undefined, "Commons file", "imagery"),
      contributors: [expect.objectContaining({ sourceId: "wikimedia-commons" })],
    });
  });
  it("asks Commons for a place's own image only while that is switched on", async () => {
    const get = vi.fn();
    const provider = createOsmImagePhotoProvider({ config: {}, http: { get } } as never);
    expect(
      await searchHeroPhotos({ image: "https://example.com/place.jpg" }, [provider]),
    ).toHaveLength(1);
    expect(await searchHeroPhotos({ image: "File:Place.jpg" }, [provider])).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });
  it("does not display a Commons filename when metadata acquisition fails", async () => {
    const get = vi.fn().mockRejectedValue(new Error("metadata unavailable"));
    const provider = createOsmImagePhotoProvider({
      config: { osmImages: true },
      http: { get },
    } as never);
    expect(await searchHeroPhotos({ image: "File:Missing.jpg" }, [provider])).toEqual([]);
    expect(get).toHaveBeenCalledOnce();
  });
});

describe("photo search when every provider fails", () => {
  it("rejects instead of answering that the place has no photos", async () => {
    const down = photoProvider("down");
    vi.mocked(down.search).mockRejectedValue(new Error("upstream down"));
    await expect(searchPhotos({ lat: 50.77, lng: 6.08 }, [down])).rejects.toThrow(
      "every photo provider failed",
    );
    await expect(
      searchPhotos({ lat: 50.77, lng: 6.08 }, [down, photoProvider("up")]),
    ).resolves.toEqual([]);
    // The OSM image-tag provider asks nothing without image tags, so it only counts with a photo.
    const osmImages = photoProvider("osm-images");
    for (const osmTags of [undefined, { name: "Museum" }])
      await expect(
        searchPhotos({ lat: 50.77, lng: 6.08, osmTags }, [osmImages, down]),
      ).rejects.toThrow("every photo provider failed");
    const photo = { url: "https://example.com/place.jpg", source: "osm" };
    vi.mocked(osmImages.search).mockResolvedValue([photo]);
    await expect(searchPhotos({ lat: 50.77, lng: 6.08 }, [osmImages, down])).resolves.toEqual([
      photo,
    ]);
  });
});
