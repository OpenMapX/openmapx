import { describe, expect, it } from "vitest";
import {
  classifySharedText,
  INTAKE_CHUNK_BYTES,
  intakeItemSchema,
  MAX_INTAKE_FILE_BYTES,
} from "./nativeIntake";

const config = { webOrigin: "https://openmapx.com", scheme: "openmapx" };
const params = (text: string) => {
  const result = classifySharedText(text, config);
  expect(result.kind).toBe("map");
  if (result.kind !== "map") throw new Error("not a map intent");
  return new URLSearchParams(result.query);
};
describe("native intake contracts", () => {
  it("bounds metadata and never accepts a native file path", () => {
    const item = {
      id: "12345678-1234-4234-8234-123456789abc",
      kind: "file",
      name: "route.gpx",
      format: "gpx",
      createdAtMs: 1000,
      byteLength: 42,
    };
    expect(intakeItemSchema.safeParse(item).success).toBe(true);
    expect(intakeItemSchema.safeParse({ ...item, path: "/private/secret" }).success).toBe(false);
    expect(
      intakeItemSchema.safeParse({ ...item, byteLength: MAX_INTAKE_FILE_BYTES + 1 }).success,
    ).toBe(false);
    expect(intakeItemSchema.safeParse({ ...item, id: "../secret" }).success).toBe(false);
    expect(INTAKE_CHUNK_BYTES).toBe(24576);
  });
});
describe("classifySharedText", () => {
  it("searches ordinary addresses without choosing another server", () => {
    expect(params("  Bahnhofstraße 12, München ").get("query")).toBe("Bahnhofstraße 12, München");
  });
  it.each([
    "50.11,8.68",
    "N 50° 6.6' E 8° 40.8'",
    "geo:50.11,8.68",
    "geo:0,0?q=50.11,8.68(Station)",
  ])("recognizes an explicit point: %s", (value) => {
    const p = params(value);
    expect(p.get("placeLocation")).toBe("50.11,8.68");
    expect(p.get("panel")).toBe("place");
    expect(p.get("place")).toBe("coordinate:50.110000,8.680000");
  });
  it("uses an address query in geo URIs", () =>
    expect(params("geo:0,0?q=Frankfurt+Hauptbahnhof").get("query")).toBe("Frankfurt Hauptbahnhof"));
  it.each([
    "https://maps.apple.com/?ll=50.11,8.68&q=Station",
    "https://www.google.com/maps/search/?api=1&query=50.11,8.68",
    "https://www.openstreetmap.org/?mlat=50.11&mlon=8.68#map=15/50.11/8.68",
  ])("uses coordinates from a recognized map link: %s", (value) =>
    expect(params(value).get("placeLocation")).toBe("50.11,8.68"),
  );
  it("retains a useful label beside an unresolved short link without fetching", () =>
    expect(params("Frankfurt Hauptbahnhof\nhttps://maps.app.goo.gl/example").get("query")).toBe(
      "Frankfurt Hauptbahnhof",
    ));
  it("accepts own-origin map links without accepting another backend", () =>
    expect(params("https://openmapx.com/?query=Station").get("query")).toBe("Station"));
  it.each([
    "file:///private/route.gpx",
    "https://evil.example/?q=Station",
    "https://openmapx.com.evil.example/?q=x",
    "https://openmapx.com:444/?q=x",
    "https://user@openmapx.com/?q=x",
    "javascript:alert(1)",
    "91,8",
    "geo:91,8",
    "",
    "a".repeat(4097),
  ])("refuses ambiguous or hostile input: %s", (value) =>
    expect(classifySharedText(value, config).kind).toBe("unsupported"),
  );
});

it("retains explicit geo coordinates when a sender also provides a location label", () => {
  expect(
    classifySharedText("Station\ngeo:50,8", {
      webOrigin: "https://openmapx.com",
      scheme: "openmapx",
    }),
  ).toMatchObject({ kind: "map" });
});

it.each([
  "tel:+493012345",
  "Tel:+493012345",
  "mailto:cafe@example.com",
  "https://example.com/menu",
])("does not let %s hide a later map link", (line) => {
  expect(params(`Café\n${line}\nhttps://maps.google.com/?q=52.5,13.4`).get("placeLocation")).toBe(
    "52.5,13.4",
  );
});

it.each([
  [
    "https://maps.apple.com/place?coordinate=48.137,11.575&name=Marienplatz",
    "48.137,11.575",
    "Marienplatz",
  ],
  ["https://maps.apple.com/frame?center=48.137,11.575", "48.137,11.575", "48.137,11.575"],
  [
    "https://www.google.com/maps/place/Marienplatz/@48.137,11.575,17z",
    "48.137,11.575",
    "Marienplatz",
  ],
])("recognizes current map URLs: %s", (url, at, name) => {
  expect(params(url).get("placeLocation")).toBe(at);
  expect(params(url).get("placeName")).toBe(name);
});
it("recognizes unified Apple search URLs", () => {
  expect(params("https://maps.apple.com/search?query=coffee").get("query")).toBe("coffee");
});
it("uses a decoded Google place name when no explicit point is available", () => {
  expect(params("https://www.google.com/maps/place/Caf%C3%A9+Central/").get("query")).toBe(
    "Café Central",
  );
});
it.each([
  "https://maps.apple.com/place?coordinate=91,11&name=Station",
  "https://www.google.com/maps/place/Station/@91,11,17z",
  "https://www.google.com/maps/place/%ZZ/",
  "https://maps.apple/p/example",
  "https://maps.app.goo.gl/example",
])("does not fetch short links or accept invalid map locations: %s", (url) => {
  expect(classifySharedText(url, config).kind).toBe("unsupported");
});

it("does not turn a Google route viewport into a place", () => {
  expect(
    classifySharedText("https://www.google.com/maps/dir/Berlin/Munich/@50,11,7z", config).kind,
  ).toBe("unsupported");
});
it("keeps the Google search term beside a viewport", () => {
  expect(params("https://www.google.com/maps/search/coffee/@48.137,11.575,15z").get("query")).toBe(
    "coffee",
  );
});
it("recognizes a standalone Google map viewport", () => {
  expect(params("https://www.google.com/maps/@48.137,11.575,15z").get("placeLocation")).toBe(
    "48.137,11.575",
  );
});
