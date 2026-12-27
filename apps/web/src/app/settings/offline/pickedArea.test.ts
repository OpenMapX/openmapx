import { describe, expect, it } from "vitest";
import { pickArea, pickerStart } from "./pickedArea";

const BERLIN = { west: 13.08, south: 52.33, east: 13.77, north: 52.69 };
const WORLD = { west: -180, south: -85.05113, east: 180, north: 85.05113 };

describe("pickArea", () => {
  it("takes an area inside the server's map as it is", () => {
    const picked = { west: 13.3, south: 52.4, east: 13.5, north: 52.6 };
    expect(pickArea(picked, BERLIN)).toEqual({ bbox: picked, partial: false, tooLarge: false });
  });

  it("cuts an area that reaches beyond the server's map", () => {
    expect(pickArea({ west: 12, south: 52.5, east: 13.4, north: 54 }, BERLIN)).toEqual({
      bbox: { west: 13.08, south: 52.5, east: 13.4, north: 52.69 },
      partial: true,
      tooLarge: false,
    });
  });

  it("finds nothing to download elsewhere", () => {
    expect(pickArea({ west: 6, south: 50, east: 7, north: 51 }, BERLIN).bbox).toBeNull();
  });

  it("finds the same place on a map that was moved around the world", () => {
    const { bbox, partial } = pickArea(
      { west: -346.7, south: 52.4, east: -346.5, north: 52.6 },
      BERLIN,
    );
    expect(bbox?.west).toBeCloseTo(13.3);
    expect(bbox?.east).toBeCloseTo(13.5);
    expect(partial).toBe(false);
  });

  it("keeps the whole of the server's map on a map that shows the globe", () => {
    const picked = { west: 13.4, south: -60, east: 373.5, north: 75 };
    expect(pickArea(picked, BERLIN)).toEqual({ bbox: BERLIN, partial: true, tooLarge: false });
  });

  it("takes one side of the 180th meridian, which an area cannot cross", () => {
    expect(pickArea({ west: 178, south: -19, east: 181, north: -16 }, WORLD)).toEqual({
      bbox: { west: 178, south: -19, east: 180, north: -16 },
      partial: true,
      tooLarge: false,
    });
  });

  it("refuses more than one download can hold", () => {
    expect(pickArea({ west: -10, south: 35, east: 40, north: 76 }, WORLD).tooLarge).toBe(true);
    expect(pickArea({ west: -10, south: 35, east: 40, north: 76 }, BERLIN).tooLarge).toBe(false);
  });
});

describe("pickerStart", () => {
  it("opens around the last map view, but not closer than a town", () => {
    expect(pickerStart({ center: [13.4, 52.5], zoom: 16 }, BERLIN)).toEqual({
      center: [13.4, 52.5],
      zoom: 10,
    });
    expect(pickerStart({ center: [13.4, 52.5], zoom: 6 }, WORLD)).toEqual({
      center: [13.4, 52.5],
      zoom: 6,
    });
  });

  it("opens on the server's map when the last view lies elsewhere", () => {
    expect(pickerStart({ center: [2.35, 48.86], zoom: 12 }, BERLIN)).toEqual({
      bounds: [
        [13.08, 52.33],
        [13.77, 52.69],
      ],
    });
  });
});
