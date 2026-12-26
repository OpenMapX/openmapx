import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { captureGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import { attributionNotices, attributionNoticesText } from "./attribution/attribution-notices";
import type { LngLat } from "./types/geometry";
import type { Route } from "./types/routing";
import { elevationAtVertices } from "./utils/elevation";
import { escapeXml } from "./utils/format";

/** Six decimals are about ten centimetres; the rest is noise from decoding the line. */
function latLon([lng, lat]: LngLat): string {
  return `lat="${Number(lat.toFixed(6))}" lon="${Number(lng.toFixed(6))}"`;
}

/**
 * Serialize a planned route to a GPX 1.1 document: a waypoint per stop and the
 * path as one track, which receivers follow as drawn instead of planning
 * between its points. Heights are included where the route brought its own.
 */
export function routeToGpx(
  route: Pick<
    Route,
    | "geometry"
    | "elevation"
    | "mode"
    | "contributors"
    | "fieldContributors"
    | "geometryContributors"
  >,
  { name, stops }: { name: string; stops: readonly { name: string; position: LngLat }[] },
): string {
  const { geometry } = route;
  const heights = elevationAtVertices(geometry, route.elevation ?? []);
  const notices = attributionNotices(
    snapshotContributors(
      ...captureGeometryContributors(route).map((span) => span.contributors ?? []),
      heights.length ? contributorsForRecordFields(route, ["elevation"]) : [],
    ),
  );
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="OpenMapX" xmlns="http://www.topografix.com/GPX/1/1">',
    "  <metadata>",
    `    <name>${escapeXml(name)}</name>`,
  ];
  if (notices.length) lines.push(`    <desc>${escapeXml(attributionNoticesText(notices))}</desc>`);
  for (const link of notices.flatMap((notice) => notice.links))
    lines.push(
      `    <link href="${escapeXml(link.url)}"><text>${escapeXml(link.label)}</text></link>`,
    );
  lines.push("  </metadata>");
  for (const stop of stops)
    lines.push(`  <wpt ${latLon(stop.position)}><name>${escapeXml(stop.name)}</name></wpt>`);
  lines.push("  <trk>", `    <name>${escapeXml(name)}</name>`, `    <type>${route.mode}</type>`);
  lines.push("    <trkseg>");
  for (const [i, vertex] of geometry.entries()) {
    const height = heights[i];
    lines.push(
      height === undefined
        ? `      <trkpt ${latLon(vertex)}/>`
        : `      <trkpt ${latLon(vertex)}><ele>${height.toFixed(1)}</ele></trkpt>`,
    );
  }
  lines.push("    </trkseg>", "  </trk>", "</gpx>");
  return `${lines.join("\n")}\n`;
}
