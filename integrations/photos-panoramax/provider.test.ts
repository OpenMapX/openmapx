import { nth } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { panoramaxPhotoProvider } from "./provider";

const item = {
  type: "Feature",
  id: "photo-1",
  geometry: { type: "Point", coordinates: [2.3521, 48.8573] },
  properties: { datetime: "2025-09-23T13:33:04Z", license: "CC-BY-SA-4.0" },
  assets: { sd: { href: "https://example.test/photo.jpg" } },
  links: [{ rel: "license", href: "https://creativecommons.org/licenses/by-sa/4.0/" }],
};

afterEach(() => vi.unstubAllGlobals());

describe("Panoramax gallery creator receipts", () => {
  it.each([
    {
      name: "producer after the host",
      providers: [
        { name: "Hosting instance", roles: ["host"] },
        { name: " Creator ", roles: ["producer"] },
      ],
      producer: "Other account",
      author: "Creator",
    },
    {
      name: "string fallback when producer name is blank",
      providers: [{ name: "  ", roles: ["producer"] }],
      producer: " Fallback creator ",
      author: "Fallback creator",
    },
    {
      name: "host without creator evidence",
      providers: [{ name: "Hosting instance", roles: ["host"] }],
      producer: undefined,
      author: undefined,
    },
    { name: "blank creator", providers: [], producer: "  ", author: undefined },
  ])("captures $name without inventing a publisher", async ({ providers, producer, author }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          type: "FeatureCollection",
          features: [
            {
              ...item,
              providers,
              properties: { ...item.properties, "geovisio:producer": producer },
            },
          ],
        }),
      ),
    );
    const photo = nth(await panoramaxPhotoProvider.search({ lat: 48.8573, lng: 2.3521 }), 0);
    expect(photo.author).toBe(author);
    expect(photo.contributors?.[0]?.publisher).toEqual(
      author ? { name: author, url: undefined } : undefined,
    );
    expect(photo.pageUrl).toBe("https://panoramax.xyz/#focus=pic&pic=photo-1");
  });
});

describe("Panoramax gallery images", () => {
  it("shows one picture of every sequence", async () => {
    const fetch = vi.fn(async (_url: unknown) =>
      Response.json({
        type: "FeatureCollection",
        features: [
          { ...item, id: "a1", collection: "a" },
          { ...item, id: "a2", collection: "a" },
          { ...item, id: "b1", collection: "b" },
          { ...item, id: "alone" },
          { ...item, id: "c1", collection: "c" },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const photos = await panoramaxPhotoProvider.search({ lat: 48.8573, lng: 2.3521, limit: 3 });
    expect(photos.map((photo) => photo.pageUrl?.split("pic=")[1])).toEqual(["a1", "b1", "alone"]);
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("limit")).toBe("15");
  });

  it("loads federated pictures through the catalogue's per-picture endpoint", async () => {
    // This picture lives on another instance of the federation; the
    // catalogue's endpoint redirects there, so the proxy trusts one host.
    const id = "7462790e-3e1c-4ee5-b6b3-b544421afd84";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          type: "FeatureCollection",
          features: [
            {
              ...item,
              id,
              assets: {
                thumb: { href: "https://panoramax.mapcomplete.org/derivatives/t.jpg" },
                sd: { href: "https://panoramax.mapcomplete.org/derivatives/s.jpg" },
              },
            },
          ],
        }),
      ),
    );
    const photo = nth(await panoramaxPhotoProvider.search({ lat: 48.8573, lng: 2.3521 }), 0);
    expect(photo.url).toBe(`https://api.panoramax.xyz/api/pictures/${id}/sd.jpg`);
    expect(photo.thumbnailUrl).toBe(`https://api.panoramax.xyz/api/pictures/${id}/thumb.jpg`);
  });

  it("keeps the asset link for an item without a picture UUID", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ type: "FeatureCollection", features: [item] })),
    );
    const photo = nth(await panoramaxPhotoProvider.search({ lat: 48.8573, lng: 2.3521 }), 0);
    expect(photo.url).toBe("https://example.test/photo.jpg");
  });
});
