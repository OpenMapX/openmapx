import { expect, it } from "vitest";
import { incompletePreparedLayout } from "./prepared-evidence";

it("requires concrete runtime companions instead of nonempty directories", () => {
  expect(
    incompletePreparedLayout("osrm", [{ path: "osrm-graph/region.osrm", sizeBytes: 3 }]),
  ).toMatch(/companions/);
  expect(incompletePreparedLayout("otp", [{ path: "otp-graph/input.pbf", sizeBytes: 3 }])).toMatch(
    /graph.obj/,
  );
  expect(
    incompletePreparedLayout("tileserver", [{ path: "tile-mbtiles/tiles.mbtiles", sizeBytes: 0 }]),
  ).toMatch(/MBTiles/);
  // Street detail is built in every mode; the basemap file is absent in hosted-basemap mode.
  expect(
    incompletePreparedLayout("tileserver", [{ path: "tile-mbtiles/tiles.mbtiles", sizeBytes: 3 }]),
  ).toBe("The street detail MBTiles output is missing.");
  expect(
    incompletePreparedLayout("tileserver", [
      { path: "tile-mbtiles/street_detail.mbtiles", sizeBytes: 3 },
    ]),
  ).toBeNull();
  expect(
    incompletePreparedLayout("tileserver", [
      { path: "tile-mbtiles/tiles.mbtiles", sizeBytes: 3 },
      { path: "tile-mbtiles/street_detail.mbtiles", sizeBytes: 3 },
    ]),
  ).toBeNull();
});
