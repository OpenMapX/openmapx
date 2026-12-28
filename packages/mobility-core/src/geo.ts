import type { BoundingBox } from "./types/geometry.js";

const EARTH_RADIUS_M = 6_371_000;

export function bboxContains(bbox: BoundingBox, lat: number, lng: number): boolean {
  return lat >= bbox.south && lat <= bbox.north && lng >= bbox.west && lng <= bbox.east;
}

function sortedBigrams(value: string): Uint32Array {
  const count = value.length - 1;
  const out = new Uint32Array(count);
  let prev = value.charCodeAt(0);
  for (let i = 0; i < count; i++) {
    const next = value.charCodeAt(i + 1);
    out[i] = (prev << 16) | next;
    prev = next;
  }
  if (count <= 32) {
    for (let i = 1; i < count; i++) {
      const key = out[i] ?? 0;
      let j = i - 1;
      while (j >= 0 && (out[j] ?? 0) > key) {
        out[j + 1] = out[j] ?? 0;
        j--;
      }
      out[j + 1] = key;
    }
  } else {
    out.sort();
  }
  return out;
}

export function diceSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;

  const leftCount = left.length - 1;
  const rightCount = right.length - 1;
  if (leftCount === 1) {
    if (rightCount === 1) return 0;
    const c0 = left.charCodeAt(0);
    const c1 = left.charCodeAt(1);
    for (let i = 0; i < rightCount; i++) {
      if (right.charCodeAt(i) === c0 && right.charCodeAt(i + 1) === c1) {
        return 2 / (1 + rightCount);
      }
    }
    return 0;
  }
  if (rightCount === 1) {
    const c0 = right.charCodeAt(0);
    const c1 = right.charCodeAt(1);
    for (let i = 0; i < leftCount; i++) {
      if (left.charCodeAt(i) === c0 && left.charCodeAt(i + 1) === c1) {
        return 2 / (leftCount + 1);
      }
    }
    return 0;
  }

  const leftBigrams = sortedBigrams(left);
  const rightBigrams = sortedBigrams(right);
  let i = 0;
  let j = 0;
  let intersection = 0;
  while (i < leftCount && j < rightCount) {
    const a = leftBigrams[i] ?? 0;
    const b = rightBigrams[j] ?? 0;
    if (a === b) {
      intersection++;
      i++;
      j++;
    } else if (a < b) {
      i++;
    } else {
      j++;
    }
  }
  return (2 * intersection) / (leftCount + rightCount);
}

export function haversineMeters(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): number {
  const toRadians = Math.PI / 180;
  const latitudeDelta = (toLat - fromLat) * toRadians;
  const longitudeDelta = (toLng - fromLng) * toRadians;
  const arc =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(fromLat * toRadians) * Math.cos(toLat * toRadians) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(arc));
}
