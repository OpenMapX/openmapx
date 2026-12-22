import type { AutocompleteResult } from "../../../types/geocoding";
import type { LngLat } from "../../../types/geometry";
import { haversineDistance } from "../../../utils/coordinates";
import { normalizeSearchTerm } from "../../searchSuggestion";
import type { EvalCase, Expectation } from "./cases";

/** Shortest distance in metres from a point to a polyline, on a local flat projection. */
export function distanceToLineMetres(point: LngLat, line: readonly LngLat[]): number {
  if (line.length === 1 && line[0]) return haversineDistance(point, line[0]);
  const metresPerDegLat = 111_320;
  const metresPerDegLng = metresPerDegLat * Math.cos((point[1] * Math.PI) / 180);
  const project = ([lng, lat]: LngLat) => [
    (lng - point[0]) * metresPerDegLng,
    (lat - point[1]) * metresPerDegLat,
  ];
  let best = Number.POSITIVE_INFINITY;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    if (!a || !b) continue;
    const [ax = 0, ay = 0] = project(a);
    const [bx = 0, by = 0] = project(b);
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSquared = dx * dx + dy * dy;
    const t =
      lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSquared));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

/** Whether a row meets every field of an expectation. */
export function matchesExpectation(
  row: AutocompleteResult,
  expectation: Omit<Expectation, "within">,
  evalCase: EvalCase,
): boolean {
  if (expectation.id && row.id !== expectation.id) return false;
  if (expectation.type && row.type !== expectation.type) return false;
  if (expectation.label && !new RegExp(expectation.label, "iu").test(row.label)) return false;
  if (
    expectation.rawCategory &&
    !new RegExp(expectation.rawCategory, "iu").test(row.rawCategory ?? "")
  )
    return false;
  if (expectation.streetAddress) {
    const evidence = row.addressEvidence;
    if (
      row.type !== "address" ||
      !evidence?.source ||
      normalizeSearchTerm(evidence.components.road ?? "") !==
        normalizeSearchTerm(expectation.streetAddress.road) ||
      evidence.components.house_number !== expectation.streetAddress.houseNumber
    )
      return false;
  }
  if (expectation.nearKm !== undefined) {
    if (!row.coordinates) return false;
    const metres = haversineDistance(row.coordinates, expectation.near ?? evalCase.center);
    if (metres > expectation.nearKm * 1000) return false;
  }
  if (expectation.nearRouteKm !== undefined) {
    if (!row.coordinates || !evalCase.route) return false;
    if (distanceToLineMetres(row.coordinates, evalCase.route) > expectation.nearRouteKm * 1000)
      return false;
  }
  return true;
}

/** 1-based rank of the first row meeting the expectation, or null. */
export function rankOf(
  rows: readonly AutocompleteResult[],
  expectation: Expectation,
  evalCase: EvalCase,
): number | null {
  const index = rows.findIndex((row) => matchesExpectation(row, expectation, evalCase));
  return index === -1 ? null : index + 1;
}

/** Whether every expectation of the case is met among the given rows. */
export function expectationsHold(rows: readonly AutocompleteResult[], evalCase: EvalCase): boolean {
  return evalCase.expect.every((expectation) => {
    const rank = rankOf(rows, expectation, evalCase);
    return rank !== null && rank <= expectation.within;
  });
}
