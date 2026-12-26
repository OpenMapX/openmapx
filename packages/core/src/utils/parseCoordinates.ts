import type { LngLat } from "../types/geometry";

type Axis = "lat" | "lng";

/** A number and the mark written after it. */
interface Part {
  digits: string;
  mark: string | null;
}

type Item = Part | { letter: string };

interface CoordinateReading {
  value: number;
  axis: Axis | null;
  /** Whether it is one number with decimals, which hardly anything but a coordinate has. */
  decimal: boolean;
}

const MAX_INPUT_LENGTH = 200;

// A number with its optional degree, minute or second mark, or one hemisphere letter.
const ITEM = /(-?\d+(?:\.\d+)?)(?:\s*([°'"]))?|([NSEWO])/gi;
const MARKS = ["°", "'", '"'];

/** The input with the many ways to write a degree, minute, second or minus mark reduced to one each. */
function plainMarks(input: string): string {
  return input
    .replace(/[º˚]/g, "°")
    .replace(/[’‘′´`]/g, "'")
    .replace(/''|[”“″]/g, '"')
    .replace(/−/g, "-");
}

/** The input as it stands and, unless it has points, with the commas inside numbers as points. */
function commaReadings(input: string): string[] {
  const decimal = input.includes(".") ? input : input.replace(/(\d),(?=\d)/g, "$1.");
  return decimal === input ? [input] : [input, decimal];
}

/** The numbers and hemisphere letters of an input in order, or null when it holds anything else. */
function scanItems(input: string): Item[] | null {
  const items: Item[] = [];
  let end = 0;
  for (const match of input.matchAll(ITEM)) {
    if (input.slice(end, match.index).trim() !== "") return null;
    const [text, digits, mark, letter] = match;
    const previous = items.at(-1);
    if (digits !== undefined) {
      // Two numbers need a mark, a letter or a space between them.
      if (previous && "digits" in previous && !previous.mark && end === match.index) return null;
      items.push({ digits, mark: mark ?? null });
    } else if (letter !== undefined) items.push({ letter: letter.toUpperCase() });
    end = match.index + text.length;
  }
  return input.slice(end).trim() === "" ? items : null;
}

/** Degrees with optional minutes and seconds, of which only the last may have decimals. */
function readAngle(parts: Part[], hasLetter: boolean): number | null {
  const [degrees, ...smaller] = parts;
  if (!degrees || parts.length > MARKS.length) return null;
  if (parts.some(({ mark }, index) => mark !== null && mark !== MARKS[index])) return null;
  // Bare numbers in a row are a phone number as often as an angle.
  if (smaller.length > 0 && !hasLetter && !degrees.mark) return null;
  if (parts.slice(0, -1).some(({ digits }) => digits.includes("."))) return null;
  if (smaller.some(({ digits }) => digits.startsWith("-") || Number(digits) >= 60)) return null;
  const size = parts.reduce((sum, { digits }, i) => sum + Math.abs(Number(digits)) / 60 ** i, 0);
  return degrees.digits.startsWith("-") ? -size : size;
}

/** One coordinate with at most one hemisphere letter, which stands before or after the number. */
function readCoordinate(items: Item[], letters: Record<string, Axis>): CoordinateReading | null {
  const parts = items.filter((item) => "digits" in item);
  if (items.length - parts.length > 1) return null;
  const at = items.findIndex((item) => "letter" in item);
  if (at > 0 && at < items.length - 1) return null;
  const value = readAngle(parts, at >= 0);
  if (value === null) return null;
  const decimal = parts.length === 1 && parts.every(({ digits }) => digits.includes("."));
  const item = items[at];
  if (!item || !("letter" in item)) return { value, axis: null, decimal };
  const axis = letters[item.letter];
  // A letter and a minus sign contradict each other.
  if (!axis || value < 0) return null;
  return { value: "SW".includes(item.letter) ? -value : value, axis, decimal };
}

/** Which reading is the latitude, from the letters the two carry, or null when they conflict. */
function placeReadings(
  first: CoordinateReading | null,
  second: CoordinateReading | null,
): { lat: number; lng: number } | null {
  if (!first || !second) return null;
  if (first.axis !== null && first.axis === second.axis) return null;
  // One letter for two numbers is as often a single angle ("N52 30") or an address ("S41, 12").
  if ((first.axis === null) !== (second.axis === null) && !(first.decimal && second.decimal))
    return null;
  return first.axis === "lng" || second.axis === "lat"
    ? { lat: second.value, lng: first.value }
    : { lat: first.value, lng: second.value };
}

/** Every way to read a text as a pair, split at its separator or, without one, anywhere. */
function readPairs(text: string, letters: Record<string, Axis>): { lat: number; lng: number }[] {
  const [first, second, ...more] = text.split(/[,;]/).map(scanItems);
  if (!first || second === null || more.length > 0) return [];
  const pairs = second
    ? [[first, second]]
    : first.map((_, index) => [first.slice(0, index), first.slice(index)]);
  return pairs
    .map(([a = [], b = []]) =>
      placeReadings(readCoordinate(a, letters), readCoordinate(b, letters)),
    )
    .filter((reading) => reading !== null);
}

/**
 * Reads a pair of coordinates the way maps, GPS devices, encyclopedias and
 * spreadsheets write them:
 *   "51.396216, 6.758663"             — decimal degrees with a comma or a space
 *   "51,396216; 6,758663"             — with decimal commas
 *   "N51.396216, E6.758663"           — with N/S/E/W before or after the number
 *   "-33.8688, 151.2093"              — negative values
 *   "51°23'46.4\"N 6°45'31.9\"E"      — degrees, minutes and seconds
 *   "N 51° 23.773 E 006° 45.532"      — degrees and decimal minutes
 * Without hemisphere letters the first number is the latitude. With them the
 * letters decide which number is which. In German an O (Ost) is the east; in
 * several other languages it is the west, so elsewhere it is refused. Input is
 * also refused when its letters name the same axis twice, when a letter sits
 * beside a minus sign, when a value is out of range, or when it can be read as
 * two coordinates in ways that differ.
 */
export function parseCoordinateInput(
  input: string,
  locale?: string,
): { lngLat: LngLat; label: string } | null {
  // Coordinate input is short; refusing long text keeps parsing cheap.
  if (input.length > MAX_INPUT_LENGTH) return null;
  // A comma left at the end, as when the pair is pasted from a list, is not a separator.
  const text = plainMarks(input).trim().replace(/,$/, "");
  const letters: Record<string, Axis> = {
    N: "lat",
    S: "lat",
    E: "lng",
    W: "lng",
    ...(locale?.startsWith("de") ? { O: "lng" } : {}),
  };
  const [placed, ...others] = commaReadings(text).flatMap((written) => readPairs(written, letters));
  if (!placed || others.some(({ lat, lng }) => lat !== placed.lat || lng !== placed.lng))
    return null;

  const { lat, lng } = placed;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  const short = (value: number) => Number(value.toFixed(6));
  return { lngLat: [lng, lat], label: `${short(lat)}, ${short(lng)}` };
}
