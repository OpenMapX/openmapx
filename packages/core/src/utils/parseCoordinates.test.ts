import { describe, expect, it } from "vitest";
import { parseCoordinateInput } from "./parseCoordinates";

describe("parseCoordinateInput", () => {
  it.each([
    ["51.396216, 6.758663", [6.758663, 51.396216]],
    ["51.396216 6.758663", [6.758663, 51.396216]],
    ["51.396216,6.758663", [6.758663, 51.396216]],
    ["-33.8688, 151.2093", [151.2093, -33.8688]],
    ["51.39°, 6.75°", [6.75, 51.39]],
    ["51.39N 6.75E", [6.75, 51.39]],
    ["51.39N  6.75E", [6.75, 51.39]],
    ["51.39N6.75E", [6.75, 51.39]],
    ["N51.39E6.75", [6.75, 51.39]],
    ["6.75E51.39N", [6.75, 51.39]],
    ["51.39N,6.75E", [6.75, 51.39]],
    ["51.39 6.75,", [6.75, 51.39]],
    ["51.39, 6.75,", [6.75, 51.39]],
    ["51.39, 6.75 ,", [6.75, 51.39]],
    ["N51.39, E6.75,", [6.75, 51.39]],
    ["6.75E 51.39N,", [6.75, 51.39]],
    ["51.39 N, 6.75 E", [6.75, 51.39]],
    ["E 6.75 51.39", [6.75, 51.39]],
    ["51.39° N 6.75° E", [6.75, 51.39]],
    ["N51.39, E6.75", [6.75, 51.39]],
    ["N 51.39 E 6.75", [6.75, 51.39]],
    ["E6.75, N51.39", [6.75, 51.39]],
    ["6.75E 51.39N", [6.75, 51.39]],
    ["6.75E, 51.39N", [6.75, 51.39]],
    ["e6.75 n51.39", [6.75, 51.39]],
    ["33.8688S 151.2093E", [151.2093, -33.8688]],
    ["151.2093E, 33.8688S", [151.2093, -33.8688]],
    ["W74.006, N40.7128", [-74.006, 40.7128]],
    ["40.7128N 74.006W", [-74.006, 40.7128]],
    ["N51.39, 6.75", [6.75, 51.39]],
    ["E6.75, 51.39", [6.75, 51.39]],
    ["51.39, E6.75", [6.75, 51.39]],
    ["51.39; 6.75", [6.75, 51.39]],
    ["51,39 6,75", [6.75, 51.39]],
    ["51,39; 6,75", [6.75, 51.39]],
    ["51,39, 6,75", [6.75, 51.39]],
    ["51,39° N, 6,75° E", [6.75, 51.39]],
    ["51,39 N 7 E", [7, 51.39]],
    ["−33.8688, 151.2093", [151.2093, -33.8688]],
    ["33,151", [151, 33]],
  ])("reads %j", (input, lngLat) => {
    expect(parseCoordinateInput(input)?.lngLat).toEqual(lngLat);
  });

  it.each([
    "",
    "   ",
    "51.39",
    "51.39, 6.75, 7",
    "51.39, 6.75,,",
    "51.39,",
    ",51.39, 6.75",
    "N51.39, N6.75",
    "E6.75, W7.5",
    "N51.39S, E6.75",
    "S-33.87, E151.2",
    "-33.87S, 151.2E",
    "91, 10",
    "10, 181",
    "N91, E10",
    "E181, N10",
    "151.2, -33.87",
    "51.39 N E",
    "51.39 N 6.75",
    "N, E",
    "Berlin 52.5, 13.4",
    "51,39,6,75",
    "030 12 34 56",
    "0201 12 34 56 78",
    "51 23 6 45",
    "51-39",
    "O6.75, N51.39",
    "S41 12",
    "S41, 12",
    "N51.39, 7",
    "N51,39 6E",
  ])("refuses %j", (input) => {
    expect(parseCoordinateInput(input)).toBeNull();
  });

  it("labels the reading latitude first, whatever the input order", () => {
    expect(parseCoordinateInput("E6.75, N51.39")?.label).toBe("51.39, 6.75");
  });
});

describe("parseCoordinateInput with minutes and seconds", () => {
  it.each([
    "51°23'46.4\"N 6°45'31.9\"E",
    "51° 23′ 46.4″ N, 6° 45′ 31.9″ E",
    "51°\u00a023′\u00a046,4″\u00a0N, 6°\u00a045′\u00a031,9″\u00a0E",
    "51°23’46.4” N 6°45’31.9” E",
    "51º23'46.4'' N 6º45'31.9'' E",
    "51°23'46.4N,6°45'31.9E",
    "51°23'46.4\" N ,  6°45'31.9\" E",
    "N51°23'46.4\" E6°45'31.9\"",
    "N 51 23 46.4 E 6 45 31.9",
    "51 23 46.4 N 6 45 31.9 E",
    "6°45'31.9\"E 51°23'46.4\"N",
    "51°23'46.4\" 6°45'31.9\"",
  ])("reads %s", (input) => {
    expect(parseCoordinateInput(input)?.label).toBe("51.396222, 6.758861");
  });

  it.each([
    "N 51° 23.773 E 006° 45.532",
    "N 51° 23.773' E 006° 45.532'",
    "51°23.773'N, 6°45.532'E",
    "N 51° 23,773' E 006° 45,532'",
    "N51 23.773 E6 45.532",
  ])("reads the decimal minutes of %s", (input) => {
    expect(parseCoordinateInput(input)?.label).toBe("51.396217, 6.758867");
  });

  it("reads minutes on one side only and the southern and western hemispheres", () => {
    expect(parseCoordinateInput("33° S, 70° 40′ W")?.label).toBe("-33, -70.666667");
    expect(parseCoordinateInput("-33°51'31\" 151°12'51\"")?.label).toBe("-33.858611, 151.214167");
  });

  it("reads O as the east in German only", () => {
    const berlin = "52° 30′ 59″ N, 13° 22′ 40″ O";
    expect(parseCoordinateInput(berlin, "de")?.label).toBe("52.516389, 13.377778");
    expect(parseCoordinateInput(berlin, "en")).toBeNull();
    expect(parseCoordinateInput("40°25′00″N 3°42′09″O")).toBeNull();
    expect(parseCoordinateInput("O 7, 12", "de")).toBeNull();
  });

  it.each([
    "51°60'N 6°45'E",
    "51°23'60\"N 6°45'31\"E",
    "51.5°23'N 6°45'E",
    "51'23°N 6°45'E",
    "51°23'46\"7\"N 6°45'E",
    "51°-23'N 6°45'E",
    "51°23'N 6°45'N",
    "51°2N3' 6°45'E",
    "91°0'N 6°0'E",
    "51°23'46.4\"N",
    "51°23'46.4N",
    "51°23.773N",
    "N 51 23 46",
    "N51° 23,37°E",
  ])("refuses %s", (input) => {
    expect(parseCoordinateInput(input)).toBeNull();
  });

  it("refuses a long run of spaces without backtracking", () => {
    const input = `51°23'46.4${" ".repeat(50_000)}x`;
    const started = performance.now();
    expect(parseCoordinateInput(input)).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });
});
