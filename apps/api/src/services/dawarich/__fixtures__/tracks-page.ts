import type { DawarichTrackFeatureCollection } from "../contracts";

export const trackFeatureFixture = {
  type: "Feature",
  geometry: {
    type: "LineString",
    coordinates: [
      [12.4, 45.7],
      [12.5, 45.8],
    ],
  },
  properties: { id: "track-fixture-1" },
} satisfies DawarichTrackFeatureCollection["features"][number];

export const tracksPageFixture = {
  type: "FeatureCollection",
  features: [trackFeatureFixture],
} satisfies DawarichTrackFeatureCollection;
