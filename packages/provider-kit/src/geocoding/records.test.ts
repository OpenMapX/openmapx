import { ProviderPayloadError } from "@openmapx/integration-framework";
import { describe, expect, it } from "vitest";
import { boundingBoxOf, lngLatOrNull, usableGeocoderRecords } from "./records.js";

describe("geocoder records", () => {
  it("accepts only finite coordinates in range", () => {
    expect(lngLatOrNull(13.4, 52.5)).toEqual([13.4, 52.5]);
    expect(lngLatOrNull(181, 52.5)).toBeNull();
    expect(lngLatOrNull(13.4, Number.NaN)).toBeNull();
    expect(lngLatOrNull("13.4", 52.5)).toBeNull();
  });

  it("accepts only an extent in range that does not go around the world", () => {
    expect(boundingBoxOf([13.08, 52.33, 13.77, 52.68])).toEqual([13.08, 52.33, 13.77, 52.68]);
    expect(boundingBoxOf(undefined)).toBeUndefined();
    expect(boundingBoxOf([13.77, 52.68, 13.08, 52.33])).toBeUndefined();
    expect(boundingBoxOf([13.08, 52.33, Number.NaN, 52.68])).toBeUndefined();
    expect(boundingBoxOf([-178.39, -50.22, 172.31, 51.31])).toBeUndefined();
  });

  it("drops records without coordinates or label", () => {
    const records = [
      { id: 1, lng: 13.4, lat: 52.5, label: "Berlin" },
      { id: 2, lng: undefined, lat: 52.5, label: "No coordinates" },
      { id: 3, lng: 13.4, lat: 52.5, label: " " },
    ];
    const usable = usableGeocoderRecords(
      records,
      (r) => ({ coordinates: lngLatOrNull(r.lng, r.lat), label: r.label }),
      "Test geocoder",
    );
    expect(usable.map(({ record }) => record.id)).toEqual([1]);
  });

  it("rejects a non-empty answer with no usable record", () => {
    expect(() =>
      usableGeocoderRecords([{}], () => ({ coordinates: null, label: "x" }), "Test geocoder"),
    ).toThrow(ProviderPayloadError);
    expect(usableGeocoderRecords([], () => ({ coordinates: null, label: "" }), "Test")).toEqual([]);
  });
});
