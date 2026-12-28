/**
 * Generates `packages/core/src/opening-hours/holidayStates.generated.ts`: the
 * states of the countries where public holidays differ from state to state.
 *
 * Source: Natural Earth admin-1 states and provinces at 1:10m (public domain),
 * https://github.com/nvkelso/natural-earth-vector, tag v5.1.2.
 *
 * Provinces of one state are joined. Borders between two states are simplified
 * to about 1 km; the outer edge of a country only needs to lead a place to the
 * nearest state, so it is simplified to about 10 km and small islands go.
 *
 * Usage: pnpm -C scripts exec tsx opening-hours/generate-holiday-states.ts [path-to-geojson]
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodePolyline } from "@openmapx/mobility-core/polyline";

const SOURCE_URL =
  "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_1_states_provinces.geojson";
const OUT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../packages/core/src/opening-hours/holidayStates.generated.ts",
);
const BORDER_TOLERANCE = 0.01;
const OUTER_TOLERANCE = 0.1;
/** Smallest island to keep, in square degrees. */
const MIN_AREA = 0.01;

type Point = [number, number];

interface Subdivision {
  properties: { iso_a2: string; iso_3166_2: string; region: string | null };
  geometry:
    | { type: "Polygon"; coordinates: Point[][] }
    | { type: "MultiPolygon"; coordinates: Point[][][] };
}

/** Natural Earth has the provinces of Spain. */
const SPANISH_COMMUNITIES: Record<string, string> = {
  Andalucía: "ES-AN",
  Aragón: "ES-AR",
  Asturias: "ES-AS",
  "Canary Is.": "ES-CN",
  Cantabria: "ES-CB",
  "Castilla y León": "ES-CL",
  "Castilla-La Mancha": "ES-CM",
  Cataluña: "ES-CT",
  Ceuta: "ES-CE",
  Extremadura: "ES-EX",
  "Foral de Navarra": "ES-NC",
  Galicia: "ES-GA",
  "Islas Baleares": "ES-IB",
  "La Rioja": "ES-RI",
  Madrid: "ES-MD",
  Melilla: "ES-ML",
  Murcia: "ES-MC",
  "País Vasco": "ES-PV",
  Valenciana: "ES-VC",
};

/** The state a subdivision belongs to, "" for a part without a code of its own. */
function stateOf({ properties }: Subdivision): string | undefined {
  const code = properties.iso_3166_2;
  if (!code.startsWith(properties.iso_a2)) return undefined;
  switch (properties.iso_a2) {
    case "AU":
    case "BR":
    case "CA":
    case "CH":
    case "DE":
    case "RU":
    case "US":
      return code.endsWith("~") ? "" : code;
    case "ES": {
      const community = SPANISH_COMMUNITIES[properties.region ?? ""];
      if (!community) throw new Error(`No community for ${code}`);
      return community;
    }
    case "FR":
      // Alsace and Moselle; the overseas territories are found by their country code.
      if (/^FR-(57|67|68)$/.test(code)) return code;
      return /^FR-\d/.test(code) ? "" : undefined;
    default:
      return undefined;
  }
}

const compare = (a: Point, b: Point) => a[0] - b[0] || a[1] - b[1];
const keyOf = (point: Point) => point.join();
const edgeKey = (a: Point, b: Point) => [keyOf(a), keyOf(b)].sort().join(" ");

/** The edges around a state's provinces: those between two of them cancel out. */
function outlineEdges(subdivisions: Subdivision[]): Map<string, [Point, Point]> {
  const edges = new Map<string, [Point, Point]>();
  for (const { geometry } of subdivisions) {
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    for (const ring of polygons.flat()) {
      for (let i = 1; i < ring.length; i++) {
        const edge: [Point, Point] = [ring[i - 1] as Point, ring[i] as Point];
        const key = edgeKey(...edge);
        if (!edges.delete(key)) edges.set(key, edge);
      }
    }
  }
  return edges;
}

function joinRings(edges: Iterable<[Point, Point]>): Point[][] {
  const next = new Map<string, Point[]>();
  for (const [from, to] of edges) {
    const key = keyOf(from);
    next.set(key, [...(next.get(key) ?? []), to]);
  }
  const rings: Point[][] = [];
  for (const [startKey, ends] of next) {
    while (ends.length > 0) {
      const ring = [startKey.split(",").map(Number) as Point];
      do {
        const to = next.get(keyOf(ring.at(-1) as Point))?.pop();
        if (!to) throw new Error("An outline does not close");
        ring.push(to);
      } while (keyOf(ring.at(-1) as Point) !== startKey);
      rings.push(ring);
    }
  }
  return rings;
}

function distanceToSegment([x, y]: Point, [ax, ay]: Point, [bx, by]: Point): number {
  const scale = Math.cos(((ay + by) * Math.PI) / 360);
  const [dx, dy, px, py] = [(bx - ax) * scale, by - ay, (x - ax) * scale, y - ay];
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / length));
  return Math.hypot(px - t * dx, py - t * dy);
}

function douglasPeucker(points: Point[], tolerance: number): Point[] {
  const first = points[0] as Point;
  const last = points.at(-1) as Point;
  let worst = 0;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const distance = distanceToSegment(points[i] as Point, first, last);
    if (distance > worst) {
      worst = distance;
      index = i;
    }
  }
  if (worst <= tolerance) return [first, last];
  return [
    ...douglasPeucker(points.slice(0, index + 1), tolerance).slice(0, -1),
    ...douglasPeucker(points.slice(index), tolerance),
  ];
}

function area(ring: Point[]): number {
  let sum = 0;
  for (let i = 1; i < ring.length; i++) {
    const [ax, ay] = ring[i - 1] as Point;
    const [bx, by] = ring[i] as Point;
    sum += ax * by - bx * ay;
  }
  return Math.abs(sum / 2);
}

/**
 * Simplifies the border to each neighbor alone, so that both states share it.
 * `neighbors` has one entry for each edge, undefined on the outside.
 */
function simplifyRing(
  ring: Point[],
  neighbors: (string | undefined)[],
  outerTolerance = OUTER_TOLERANCE,
): Point[] {
  const open = ring.slice(0, -1);
  const ends = open.map((_, i) => i).sort((a, b) => compare(open[a] as Point, open[b] as Point));
  // Start where the neighbor changes. A ring with a single one goes from its
  // western to its eastern end and back, for the state around it as well.
  const change = neighbors.findIndex((neighbor, i) => neighbor !== neighbors.at(i - 1));
  const start = change < 0 ? (ends[0] as number) : change;
  const points = [...ring.slice(start, -1), ...ring.slice(0, start + 1)];
  const sides = [...neighbors.slice(start), ...neighbors.slice(0, start)];
  const parts: Point[][] = [];
  let from = 0;
  for (let i = 1; i <= sides.length; i++) {
    if (i < sides.length && sides[i] === sides[from]) continue;
    const tolerance = sides[from] === undefined ? outerTolerance : BORDER_TOLERANCE;
    const part = points.slice(from, i + 1);
    const middle = change < 0 ? part.indexOf(open[ends.at(-1) as number] as Point) : 0;
    if (middle > 0) parts.push(douglasPeucker(part.slice(0, middle + 1), tolerance).slice(0, -1));
    parts.push(douglasPeucker(part.slice(middle), tolerance).slice(0, -1));
    from = i;
  }
  const simplified = parts.flat();
  // Too small for the outer tolerance, like Ceuta.
  return simplified.length < 3 && outerTolerance > BORDER_TOLERANCE
    ? simplifyRing(ring, neighbors, BORDER_TOLERANCE)
    : simplified;
}

async function readSource(): Promise<Subdivision[]> {
  const path = process.argv[2];
  if (path) return JSON.parse(await readFile(path, "utf8")).features;
  const response = await fetch(SOURCE_URL);
  if (!response.ok) throw new Error(`Natural Earth download failed: ${response.status}`);
  return ((await response.json()) as { features: Subdivision[] }).features;
}

async function main() {
  const countries = new Map<string, Map<string, Subdivision[]>>();
  for (const subdivision of await readSource()) {
    const state = stateOf(subdivision);
    if (state === undefined) continue;
    const country = subdivision.properties.iso_a2.toLowerCase();
    const states = countries.get(country) ?? new Map<string, Subdivision[]>();
    countries.set(country, states);
    states.set(state, [...(states.get(state) ?? []), subdivision]);
  }

  const lines: string[] = [];
  for (const [country, states] of [...countries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    lines.push(`  ${country}: {`);
    const outlines = [...states].map(([state, parts]) => ({ state, edges: outlineEdges(parts) }));
    const owners = new Map<string, string[]>();
    for (const { state, edges } of outlines) {
      for (const key of edges.keys()) owners.set(key, [...(owners.get(key) ?? []), state]);
    }
    for (const { state, edges } of outlines.sort((a, b) => (a.state < b.state ? -1 : 1))) {
      const kept = joinRings(edges.values())
        .sort((a, b) => area(b) - area(a))
        .map((ring) => {
          const neighbors = ring
            .slice(1)
            .map((point, i) =>
              owners.get(edgeKey(ring[i] as Point, point))?.find((owner) => owner !== state),
            );
          return { ring, neighbors };
        })
        .filter(
          ({ ring, neighbors }, i) => i === 0 || neighbors.some(Boolean) || area(ring) >= MIN_AREA,
        )
        .map(({ ring, neighbors }) => encodePolyline(simplifyRing(ring, neighbors), 2))
        .map((line) => `      ${JSON.stringify(line)},`);
      lines.push(`    ${JSON.stringify(state)}: [`, ...kept, "    ],");
    }
    lines.push("  },");
  }

  await writeFile(
    OUT_PATH,
    `// biome-ignore-all format: generated
// Generated by scripts/opening-hours/generate-holiday-states.ts from Natural Earth
// admin-1 states and provinces 1:10m v5.1.2 (public domain). Do not edit by hand.
//
// By country and state the outlines as closed rings, each in Google's
// encoded-polyline format with two decimals.
export const HOLIDAY_STATES: Record<string, Record<string, readonly string[]>> = {
${lines.join("\n")}
};
`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
