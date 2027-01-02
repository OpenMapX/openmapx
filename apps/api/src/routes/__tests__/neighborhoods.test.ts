import { installPhotoProjection } from "@integrations/photos/media";
import type { NeighborhoodCard, PlacePhoto } from "@openmapx/core";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchNeighborhoods: vi.fn(), cached: undefined as unknown }));
vi.mock("../../integration-host", () => ({ getIntegration: () => ({ enabled: true }) }));
vi.mock("../../services/neighborhoods/index.js", () => ({
  fetchNeighborhoods: mocks.fetchNeighborhoods,
}));
vi.mock("../../utils/cache.js", async (original) => ({
  ...(await original<typeof import("../../utils/cache.js")>()),
  withCacheStatus: async (_key: string, _ttl: number, load: () => Promise<unknown>) => {
    const status = mocks.cached === undefined ? "MISS" : "HIT";
    mocks.cached ??= await load();
    return { data: structuredClone(mocks.cached), status };
  },
}));

import { neighborhoodsRoute } from "../neighborhoods";

const contributors = [{ sourceId: "wikimedia-commons", name: "Commons", url: "https://c.test" }];
const photo: PlacePhoto = {
  url: "https://c.test/quarter.jpg#old",
  thumbnailUrl: "https://c.test/quarter-small.jpg#old",
  source: "wikimedia-commons",
  contributors,
};
const card: NeighborhoodCard = {
  id: "node/1",
  name: "Altstadt",
  coordinates: [6, 50],
  photo,
  photoUrl: photo.thumbnailUrl,
  fieldContributors: { photoUrl: contributors },
  contributors,
};

const app = Fastify();
app.register(neighborhoodsRoute, { prefix: "/api" });
async function read(): Promise<NeighborhoodCard> {
  const response = await app.inject("/api/neighborhoods?south=50&west=6&north=50.1&east=6.1");
  return response.json().neighborhoods[0];
}

afterEach(() => {
  installPhotoProjection((value) => value);
  mocks.cached = undefined;
});

it("renews the image references of cached cards", async () => {
  mocks.fetchNeighborhoods.mockResolvedValue({ neighborhoods: [card] });
  let revision = 0;
  const renew = (url?: string) => url?.replace(/#.*/, `#${revision}`);
  installPhotoProjection((value) => ({
    ...value,
    url: renew(value.url) ?? "",
    thumbnailUrl: renew(value.thumbnailUrl),
  }));
  for (revision of [1, 2]) {
    const current = await read();
    expect(current.photo?.url).toBe(`https://c.test/quarter.jpg#${revision}`);
    expect(current.photoUrl).toBe(`https://c.test/quarter-small.jpg#${revision}`);
  }
  expect(mocks.fetchNeighborhoods).toHaveBeenCalledOnce();
});

it("leaves out a cached photo that may no longer be shown", async () => {
  mocks.fetchNeighborhoods.mockResolvedValue({ neighborhoods: [card] });
  installPhotoProjection(() => null);
  const current = await read();
  expect(current).toMatchObject({ name: "Altstadt" });
  expect(current.photo).toBeUndefined();
  expect(current.photoUrl).toBeUndefined();
});
