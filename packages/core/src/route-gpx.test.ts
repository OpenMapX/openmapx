import { describe, expect, it } from "vitest";
import { routeToGpx } from "./route-gpx";
import type { Route } from "./types/routing";

const osm = {
  sourceId: "osm",
  name: "OpenStreetMap",
  url: "https://www.openstreetmap.org/copyright",
};
const dem = { sourceId: "dem", name: "Terrain & Co", url: "https://terrain.example/" };

const route: Pick<Route, "geometry" | "elevation" | "mode" | "contributors" | "fieldContributors"> =
  {
    mode: "cycling",
    // About 111 metres apart, going north.
    geometry: [
      [13.3777001, 52.5],
      [13.3777001, 52.501],
      [13.3777001, 52.50200000001],
    ],
    fieldContributors: { geometry: [osm], elevation: [dem] },
  };
const trip = {
  name: "Café <A> – B & C",
  stops: [
    { name: "Café <A>", position: [13.3775, 52.4999] as [number, number] },
    { name: "B & C", position: [13.378, 52.5021] as [number, number] },
  ],
};

describe("routeToGpx", () => {
  it("writes the stops and the path with latitude first", () => {
    expect(routeToGpx(route, trip)).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="OpenMapX" xmlns="http://www.topografix.com/GPX/1/1">',
        "  <metadata>",
        "    <name>Café &lt;A&gt; – B &amp; C</name>",
        "    <desc>OpenStreetMap\nOpenStreetMap: https://www.openstreetmap.org/copyright</desc>",
        '    <link href="https://www.openstreetmap.org/copyright"><text>OpenStreetMap</text></link>',
        "  </metadata>",
        '  <wpt lat="52.4999" lon="13.3775"><name>Café &lt;A&gt;</name></wpt>',
        '  <wpt lat="52.5021" lon="13.378"><name>B &amp; C</name></wpt>',
        "  <trk>",
        "    <name>Café &lt;A&gt; – B &amp; C</name>",
        "    <type>cycling</type>",
        "    <trkseg>",
        '      <trkpt lat="52.5" lon="13.3777"/>',
        '      <trkpt lat="52.501" lon="13.3777"/>',
        '      <trkpt lat="52.502" lon="13.3777"/>',
        "    </trkseg>",
        "  </trk>",
        "</gpx>",
        "",
      ].join("\n"),
    );
  });

  it("adds the heights a route brought and credits their source", () => {
    // Two legs with three samples each, so the height of the stop comes twice.
    const gpx = routeToGpx({ ...route, elevation: [100, 105, 110, 110, 115, 121] }, trip);
    expect([...gpx.matchAll(/<ele>([^<]*)<\/ele>/g)].map((match) => match[1])).toEqual([
      "100.0",
      "110.0",
      "121.0",
    ]);
    expect(gpx).toContain('<link href="https://terrain.example/"><text>Terrain &amp; Co</text>');
  });
});
