import { savedMatchKeys } from "@openmapx/core/place-ids";

/** A saved place as the import planner compares it. */
interface PlacedName {
  name: string;
  lat: number;
  lng: number;
  placeId?: string | null;
  ids?: Record<string, string> | null;
}

/** Grid cells are 1e-5° wide, so a duplicate is always in a place's cell or a neighbour. */
const DUPLICATE_DEGREES = 1e-5;
const CELL_OFFSET = 33_554_432;
const CELL_STRIDE = 67_108_864;
const EMPTY_MATCH_KEYS: readonly string[] = [];

/** The highest position the integer columns of saved lists and places hold. */
export const MAX_SORT_ORDER = 2_147_483_647;

class NameIndex {
  readonly cells = new Map<number, PlacedName[]>();
  overflow?: Map<string, PlacedName[]>;

  add(place: PlacedName): void {
    const x = Math.floor(place.lat / DUPLICATE_DEGREES);
    const y = Math.floor(place.lng / DUPLICATE_DEGREES);
    const packed = packCell(x, y);
    if (packed !== null) {
      let cell = this.cells.get(packed);
      if (!cell) {
        cell = [];
        this.cells.set(packed, cell);
      }
      cell.push(place);
      return;
    }
    this.overflow ??= new Map();
    const key = JSON.stringify([x, y]);
    let cell = this.overflow.get(key);
    if (!cell) {
      cell = [];
      this.overflow.set(key, cell);
    }
    cell.push(place);
  }
}

function packCell(x: number, y: number): number | null {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x <= -CELL_OFFSET ||
    x >= CELL_OFFSET ||
    y <= -CELL_OFFSET ||
    y >= CELL_OFFSET
  ) {
    return null;
  }
  return (x + CELL_OFFSET) * CELL_STRIDE + (y + CELL_OFFSET);
}

function isDuplicateCandidate(place: PlacedName, other: PlacedName): boolean {
  return (
    (!place.placeId || !other.placeId) &&
    (place.name !== "" || (other.lat === place.lat && other.lng === place.lng)) &&
    Math.abs(other.lat - place.lat) <= DUPLICATE_DEGREES &&
    Math.abs(other.lng - place.lng) <= DUPLICATE_DEGREES
  );
}

function bucketHasDuplicate(bucket: readonly PlacedName[] | undefined, place: PlacedName): boolean {
  if (!bucket) return false;
  for (let i = 0; i < bucket.length; i++) {
    if (isDuplicateCandidate(place, bucket[i] as PlacedName)) return true;
  }
  return false;
}

/**
 * Which incoming places to import into a list and at which sort order. A place
 * is a duplicate when the list, or an earlier place in the same batch, holds one
 * sharing a primary ID, OSM element or GERS feature. If either row lacks an ID, compare the name and
 * coordinates within 1e-5° in both latitude and longitude. Without a name,
 * require identical coordinates. Accepted places are numbered after the list's highest
 * order, in batch order.
 */
export function planSavedImport<T extends PlacedName>(
  existing: ReadonlyArray<PlacedName & { sortOrder: number }>,
  incoming: readonly T[],
): { accepted: Array<{ place: T; sortOrder: number }>; skippedDuplicates: number } {
  const byName = new Map<string, PlacedName | NameIndex>();
  const remember = (place: PlacedName) => {
    const entry = byName.get(place.name);
    if (entry === undefined) {
      byName.set(place.name, place);
      return;
    }
    if (entry instanceof NameIndex) {
      entry.add(place);
      return;
    }
    const index = new NameIndex();
    index.add(entry);
    index.add(place);
    byName.set(place.name, index);
  };

  const placeIds = new Set<string>();
  const matchKeysOf = (place: PlacedName): readonly string[] =>
    place.placeId || place.ids ? savedMatchKeys(place.placeId, place.ids) : EMPTY_MATCH_KEYS;

  let order = -1;
  for (let i = 0; i < existing.length; i++) {
    const place = existing[i] as PlacedName & { sortOrder: number };
    remember(place);
    const keys = matchKeysOf(place);
    for (let j = 0; j < keys.length; j++) placeIds.add(keys[j] as string);
    if (place.sortOrder > order) order = place.sortOrder;
  }

  const accepted: Array<{ place: T; sortOrder: number }> = [];
  for (let i = 0; i < incoming.length; i++) {
    const place = incoming[i] as T;
    const entry = byName.get(place.name);
    let duplicate = false;
    if (entry !== undefined) {
      if (entry instanceof NameIndex) {
        const x = Math.floor(place.lat / DUPLICATE_DEGREES);
        const y = Math.floor(place.lng / DUPLICATE_DEGREES);
        if (place.name === "") {
          const packed = packCell(x, y);
          const bucket =
            packed !== null ? entry.cells.get(packed) : entry.overflow?.get(JSON.stringify([x, y]));
          duplicate = bucketHasDuplicate(bucket, place);
        } else if (
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          x > -CELL_OFFSET + 1 &&
          x < CELL_OFFSET - 1 &&
          y > -CELL_OFFSET + 1 &&
          y < CELL_OFFSET - 1
        ) {
          const base = (x + CELL_OFFSET) * CELL_STRIDE + (y + CELL_OFFSET);
          for (let dx = -1; dx <= 1 && !duplicate; dx++) {
            const row = base + dx * CELL_STRIDE;
            for (let dy = -1; dy <= 1 && !duplicate; dy++) {
              duplicate = bucketHasDuplicate(entry.cells.get(row + dy), place);
            }
          }
        } else {
          for (let dx = -1; dx <= 1 && !duplicate; dx++) {
            for (let dy = -1; dy <= 1 && !duplicate; dy++) {
              const cx = x + dx;
              const cy = y + dy;
              const packed = packCell(cx, cy);
              const bucket =
                packed !== null
                  ? entry.cells.get(packed)
                  : entry.overflow?.get(JSON.stringify([cx, cy]));
              duplicate = bucketHasDuplicate(bucket, place);
            }
          }
        }
      } else if (isDuplicateCandidate(place, entry)) {
        const dx =
          Math.floor(place.lat / DUPLICATE_DEGREES) - Math.floor(entry.lat / DUPLICATE_DEGREES);
        const dy =
          Math.floor(place.lng / DUPLICATE_DEGREES) - Math.floor(entry.lng / DUPLICATE_DEGREES);
        duplicate = dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1;
      }
    }
    if (duplicate) continue;

    const keys = matchKeysOf(place);
    if (keys.length > 0 && placeIds.size > 0) {
      let idMatch = false;
      for (let j = 0; j < keys.length; j++) {
        if (placeIds.has(keys[j] as string)) {
          idMatch = true;
          break;
        }
      }
      if (idMatch) continue;
    }

    remember(place);
    for (let j = 0; j < keys.length; j++) placeIds.add(keys[j] as string);
    order = Math.min(order + 1, MAX_SORT_ORDER);
    accepted.push({ place, sortOrder: order });
  }
  return { accepted, skippedDuplicates: incoming.length - accepted.length };
}

/**
 * The name to try for an imported list on attempt `suffix`: the base name
 * first, then "Name (2)", "Name (3)" and so on, kept within 200 characters
 * without splitting a surrogate pair.
 */
export function suffixedListName(base: string, suffix: number): string {
  const ending = suffix === 1 ? "" : ` (${suffix})`;
  return `${base.slice(0, 200 - ending.length).replace(/[\uD800-\uDBFF]$/, "")}${ending}`;
}
