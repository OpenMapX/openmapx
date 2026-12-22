import type { CoveragePolygon } from "../coverage/regions";

export interface CoverageBuild {
  serviceId: "valhalla" | "tileserver" | "osrm";
  artifactDigest: string;
  boundaryDigest: string;
  polygons: readonly CoveragePolygon[];
}

export interface ServingGeneration extends Omit<CoverageBuild, "polygons"> {
  generation: string;
  expiresAt: number;
}

export type ActiveCoverage =
  | { state: "unknown"; reason: "unconfirmed" | "mismatch" | "expired" | "geometry" }
  | ({ state: "verified" } & CoverageBuild & ServingGeneration);

export function supportedBoundary(polygon: CoveragePolygon): boolean {
  // The planar relation tests require closed rings split at the antimeridian.
  return (
    polygon.outer.length > 0 &&
    [...polygon.outer, ...polygon.exclusions].every((ring) => {
      const first = ring[0];
      const last = ring.at(-1);
      if (!first || !last || ring.length < 4 || first[0] !== last[0] || first[1] !== last[1])
        return false;
      let area = 0;
      for (let i = 1; i < ring.length; i++) {
        const a = ring[i - 1],
          b = ring[i];
        if (!a || !b || Math.abs(a[0] - b[0]) > 180 || Math.abs(b[0]) > 180 || Math.abs(b[1]) > 90)
          return false;
        area += a[0] * b[1] - b[0] * a[1];
      }
      return Number.isFinite(area) && area !== 0;
    })
  );
}

/** Neither a downloaded extract nor a portable build record identifies a serving process. */
export function coverageFor(
  serviceId: string,
  snapshot: { build?: CoverageBuild; live?: ServingGeneration },
): ActiveCoverage {
  const { build, live } = snapshot;
  if (!build || !live || (serviceId !== "valhalla" && serviceId !== "tileserver"))
    return { state: "unknown", reason: "unconfirmed" };
  if (
    build.serviceId !== serviceId ||
    live.serviceId !== serviceId ||
    !/^[a-f0-9]{64}$/.test(build.artifactDigest) ||
    !/^[a-f0-9]{64}$/.test(build.boundaryDigest) ||
    !live.generation ||
    live.artifactDigest !== build.artifactDigest ||
    live.boundaryDigest !== build.boundaryDigest
  )
    return { state: "unknown", reason: "mismatch" };
  if (!Number.isSafeInteger(live.expiresAt) || live.expiresAt <= Date.now())
    return { state: "unknown", reason: "expired" };
  if (!build.polygons.length || !build.polygons.every(supportedBoundary))
    return { state: "unknown", reason: "geometry" };
  return { ...live, polygons: build.polygons, state: "verified" };
}

export function sameServingGeneration(
  expected: ServingGeneration,
  current: ServingGeneration,
): boolean {
  return (
    expected.serviceId === current.serviceId &&
    expected.artifactDigest === current.artifactDigest &&
    expected.boundaryDigest === current.boundaryDigest &&
    expected.generation === current.generation &&
    expected.expiresAt > Date.now() &&
    current.expiresAt > Date.now()
  );
}
