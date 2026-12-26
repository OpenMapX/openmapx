import Papa from "papaparse";
import { coordinatesFromGoogleUrl, isGoogleMapsUrl, nameFromGoogleUrl } from "./googleUrl";
import {
  fileList,
  ImportFileError,
  type ImportList,
  makePlace,
  type ParseOptions,
  validCoordinates,
} from "./types";

const latitude = ["lat", "latitude", "y"];
const longitude = ["lon", "lng", "long", "longitude", "x"];

function hasCoordinates(headers: string[]): boolean {
  return headers.some((h) => latitude.includes(h)) && headers.some((h) => longitude.includes(h));
}

/** A coordinate as written in the file. Spreadsheets in many languages export a decimal comma. */
function coordinate(value: string): number {
  if (!value) return Number.NaN;
  return Number(/^[^.,]*,[^.,]*$/.test(value) ? value.replace(",", ".") : value);
}

export function parseCsv(
  input: string,
  filename: string,
  options: ParseOptions = {},
  takeoutOnly = false,
): ImportList[] {
  const lines = input.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  let headerIndex = -1;
  let delimiter = "";
  for (const [index, line] of lines.entries()) {
    if (headerIndex >= 0) break;
    for (const candidate of [",", ";", "\t", "|"]) {
      if (!line.includes(candidate)) continue;
      const row = Papa.parse<string[]>(line, { delimiter: candidate }).data[0] || [];
      const headers = row.map((h) => h.trim().toLowerCase());
      if (
        (headers.includes("title") && headers.includes("url")) ||
        (!takeoutOnly && hasCoordinates(headers))
      ) {
        headerIndex = index;
        delimiter = candidate;
        break;
      }
    }
  }
  if (headerIndex < 0) throw new ImportFileError(input.trim() ? "unsupported" : "empty");
  const parsed = Papa.parse<string[]>(lines.slice(headerIndex).join("\n"), {
    delimiter,
    skipEmptyLines: "greedy",
  });
  if (parsed.errors.some((e) => e.type === "Quotes")) throw new ImportFileError("malformed");
  // Parsing starts at the header line found above, so the first row exists.
  const [headerRow] = parsed.data;
  if (!headerRow) throw new ImportFileError("malformed");
  const headers = headerRow.map((h) => h.trim().toLowerCase());
  // A standalone coordinate table can also have Title and URL columns.
  const takeout = takeoutOnly || !hasCoordinates(headers);
  let skippedRows = 0;
  const skip = () => {
    skippedRows++;
    return [];
  };
  const places = parsed.data.slice(1).flatMap((row) => {
    if (row.every((value) => !value.trim())) return [];
    const field = (...names: string[]) =>
      row[headers.findIndex((h) => names.includes(h))]?.trim() || "";
    if (takeout && !isGoogleMapsUrl(field("url"))) return [];
    const coords = takeout
      ? coordinatesFromGoogleUrl(field("url"))
      : {
          lat: coordinate(field(...latitude)),
          lng: coordinate(field(...longitude)),
          status: "exact" as const,
        };
    if (!takeout && !validCoordinates(coords.lat as number, coords.lng as number)) return skip();
    const name =
      field("name", "title") ||
      (takeout ? nameFromGoogleUrl(field("url")) : "") ||
      (coords.status !== "needsLookup" ? options.droppedPin || "Dropped pin" : "");
    if (!name) return skip();
    const tags = field("tags")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    const note = takeout
      ? [
          field("note"),
          field("comment"),
          tags.length ? `${options.tagsLabel || "Tags"}: ${tags.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n\n")
      : field("note", "description", "comment");
    return [makePlace({ name, ...coords, note, address: field("address") })];
  });
  if (!takeout && !places.length && skippedRows) throw new ImportFileError("noCoordinates");
  return [{ ...fileList(filename, places, filename), ...(skippedRows ? { skippedRows } : {}) }];
}
