import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOsmImagePhotoProvider, searchHeroPhotos, searchPhotos } from "./orchestrator";

afterEach(() => vi.restoreAllMocks());

describe("Google Photos links in OSM tags", () => {
  it.each(["https://photos.google.com/share/abc", "https://photos.app.goo.gl/abc"])(
    "does not fetch or expose %s in cards or galleries",
    async (image) => {
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("blocked"));
      const get = vi.fn();
      const provider = createOsmImagePhotoProvider({
        config: { osmImages: true },
        http: { get },
        getDisallowedSourceIds: async () => new Set(["google-photos"]),
      } as never);
      for (const providers of [[], [provider]]) {
        expect(await searchHeroPhotos({ image }, providers)).toEqual([]);
        expect(await searchPhotos({ lat: 51, lng: 4, osmTags: { image } }, providers)).toEqual([]);
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    },
  );
  it("keeps independent Commons metadata while ignoring a share link", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("blocked"));
    const direct = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Ready.jpg";
    const providerPhoto = {
      url: "https://upload.wikimedia.org/provider.jpg",
      source: "wikimedia",
      author: "Creator",
      licensing: licensingFromDeclaration(
        "CC BY 4.0",
        "https://creativecommons.org/licenses/by/4.0/",
      ),
      pageUrl: "https://commons.wikimedia.org/wiki/File:Provider.jpg",
    };
    const seen: string[] = [];
    const provider = {
      id: "wikimedia",
      name: "Wikimedia",
      search: async () => [],
      searchByTags: async () => [providerPhoto],
    };
    const work = searchHeroPhotos(
      {
        image: "https://photos.google.com/share/slow",
        "image:1": "File:Ready.jpg",
        wikimedia_commons: "File:Provider.jpg",
      },
      [
        provider,
        createOsmImagePhotoProvider({
          config: { osmImages: true },
          http: {
            get: async () => ({
              query: {
                pages: {
                  1: {
                    title: "File:Ready.jpg",
                    imageinfo: [
                      {
                        url: direct,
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
      { strict: true, onPhotos: (photos) => seen.push(...photos.map((photo) => photo.url)) },
    );
    await work;
    expect(seen).toEqual(expect.arrayContaining([direct, providerPhoto.url]));
    expect(fetch).not.toHaveBeenCalled();
  });
});
