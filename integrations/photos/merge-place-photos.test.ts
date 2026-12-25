import type { PlacePhoto } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { mergePlacePhotos } from "./orchestrator";

const photo = (name: string): PlacePhoto => ({
  url: `https://example.org/${name}.jpg`,
  source: "osm",
});
const names = (photos: PlacePhoto[]) => photos.map(({ url }) => url.split("/").at(-1));

describe("mergePlacePhotos", () => {
  const tagged = [photo("tagged"), photo("shared")];
  const lead = [photo("lead"), photo("shared")];

  it.each([
    [{ image: "https://example.org/tagged.jpg" }],
    [{ wikimedia_commons: "File:Tagged.jpg" }],
    [{ image: "File:Tagged.jpg", wikimedia_commons: "Category:Place" }],
  ])("starts with the file named in %o", (osmTags) => {
    expect(names(mergePlacePhotos(osmTags, tagged, lead))).toEqual([
      "tagged.jpg",
      "shared.jpg",
      "lead.jpg",
    ]);
  });

  it("puts the lead image before the files of a Commons category", () => {
    expect(names(mergePlacePhotos({ wikimedia_commons: "Category:Place" }, tagged, lead))).toEqual([
      "lead.jpg",
      "shared.jpg",
      "tagged.jpg",
    ]);
  });

  it("shows the files of a category when there is no lead image", () => {
    expect(names(mergePlacePhotos({ wikimedia_commons: "Category:Place" }, tagged, []))).toEqual([
      "tagged.jpg",
      "shared.jpg",
    ]);
    expect(names(mergePlacePhotos(undefined, [], lead))).toEqual(["lead.jpg", "shared.jpg"]);
  });
});
