import { MAX_SAVED_FILE_BYTES } from "@openmapx/core/saved-lists";
import { Unzip, UnzipInflate } from "fflate";
import { decodeImportedText } from "../decodeImportedText";
import { parseCsv, startsTakeoutList } from "./csv";
import { isSavedPlacesJson, parseGeojson } from "./geojson";
import { parseGpx } from "./gpx";
import { parseKml } from "./kml";
import {
  fileList,
  ImportFileError,
  type ImportList,
  type ParsedImport,
  type ParseOptions,
} from "./types";

const MAX_ENTRIES = 10_000;
const READ_SLICE_BYTES = 256 * 1024;
const SKIP_CHUNK_BYTES = 32 * 1024;
const INFLATE_CHUNK_BYTES = 1024;
const YIELD_INTERVAL_MS = 16;

const SAVED_CSV_PATH = /(?:^|\/)(?:saved|gespeichert)\/.*\.csv$/i;
// The folder of the saved lists is named in the language of the Google account, so its lists
// are told from the tables of other products by the header at their start.
const TAKEOUT_CSV_PATH = /^Takeout\/[^/]+\/[^/]+\.csv$/i;
const CSV_START_BYTES = 16 * 1024;
const EXCLUDED_JSON_NAME =
  /(?:^|\/)(?:Labelled places|Labeled places|Reviews|Records|Settings)\.json$/i;
const MEDIA_METADATA_JSON =
  /\.(?:supplemental-metadat(?:a)?|jpe?g|png|heic|heif|webp|gif|mp4|mov|avi|mkv|raw|dng|cr2|nef|arw)\.json$/i;
const EXCLUDED_TAKEOUT_SUBPATH =
  /(?:^|\/)(?:Semantic Location History|Answers to automated questions|My labelled places|My labeled places|Commute|Electric vehicle)\//i;
// Takeout product folders that contain large JSON payloads unrelated to Maps Saved Places.
// Localized Maps/Places folders (e.g. "Maps (your places)", "Meine Orte") are intentionally left
// unmatched so they continue to be inspected by content.
const NON_MAPS_TAKEOUT_PRODUCT =
  /^(?:location history|standortverlauf|historique des positions|historial de ubicaciones|cronologia delle posizioni|histórico de localização|locatiegeschiedenis|timeline|google photos|google fotos|photos|fotos|chrome|youtube|my activity|meine aktivitäten|mon activité|mi actividad|le mie attività|minha atividade|mijn activiteit|drive|google drive|mail|gmail|calendar|kalender|agenda|contacts|kontakte|contactos|keep|google keep|notizen|fit|google fit|google chat|hangouts|chat|google pay|google wallet|wallet|google play|tasks|aufgaben|groups|blogger|classroom|home app|google home|android device configuration|access log activity|profile|profil|google account|google-konto|google workspace|search contributions|shopping|google shopping|street view|voice|google voice|discover|news|google news|newsstand|purchases|recorder|reminders|arts & culture|google arts|assistant|books|business profile|google business|cloud|google cloud|earth|google earth|finance|google finance|google help|google one|google store)/i;

function isRelevantArchiveEntry(path: string, kmz: boolean): boolean {
  if (kmz) return /\.kml$/i.test(path);
  if (SAVED_CSV_PATH.test(path)) return true;
  const takeoutMatch = /^Takeout\/([^/]+)\//i.exec(path);
  if (takeoutMatch?.[1] && NON_MAPS_TAKEOUT_PRODUCT.test(takeoutMatch[1])) return false;
  if (TAKEOUT_CSV_PATH.test(path)) return true;
  return (
    /\.json$/i.test(path) &&
    !EXCLUDED_JSON_NAME.test(path) &&
    !MEDIA_METADATA_JSON.test(path) &&
    !EXCLUDED_TAKEOUT_SUBPATH.test(path)
  );
}

function concatChunks(chunks: readonly Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function parseImportText(
  filename: string,
  input: string,
  options: ParseOptions = {},
  takeoutOnly = false,
): ImportList[] {
  const extension = filename.split(".").pop()?.toLowerCase();
  let lists: ImportList[];
  try {
    if (extension === "csv") lists = parseCsv(input, filename, options, takeoutOnly);
    else if (extension === "json" || extension === "geojson") {
      const data: unknown = JSON.parse(input.replace(/^\uFEFF/, ""));
      lists = takeoutOnly && !isSavedPlacesJson(data) ? [] : parseGeojson(data, filename, options);
    } else if (extension === "kml") lists = parseKml(input, filename, options);
    else if (extension === "gpx") lists = parseGpx(input, filename, options);
    else throw new ImportFileError("unsupported");
  } catch (error) {
    throw error instanceof ImportFileError ? error : new ImportFileError("malformed");
  }
  const nonempty = lists.filter((list) => list.places.length > 0);
  if (!nonempty.length && (!takeoutOnly || extension === "csv")) throw new ImportFileError("empty");
  return nonempty;
}
async function archive(file: File, options: ParseOptions): Promise<ParsedImport> {
  let total = 0;
  let count = 0;
  let failure: Error | undefined;
  let activeInflate = false;
  const kmz = file.name.toLowerCase().endsWith(".kmz");
  let takeout = false;
  let hasSavedContent = false;
  const result: ParsedImport = { lists: [], errors: [], skippedLists: [] };
  const ready: { path: string; chunks: Uint8Array[]; size: number }[] = [];

  const flushReady = () => {
    for (const entry of ready) {
      const { path, chunks, size } = entry;
      const bytes = concatChunks(chunks, size);
      // Drop chunk references immediately so parsed entries can be collected before the ZIP ends.
      entry.chunks = [];
      options.signal?.throwIfAborted();
      const source = `${file.name}/${path}`;
      try {
        result.lists.push(
          ...parseImportText(path, decodeImportedText(bytes), options, !kmz).map((list) => ({
            ...list,
            source,
          })),
        );
      } catch (error) {
        const code = error instanceof ImportFileError ? error.code : "malformed";
        const csv = /\.csv$/i.test(path);
        if (csv && code === "empty") {
          result.skippedLists.push(fileList(path, [], path).name);
          continue;
        }
        // Other Takeout products also contain JSON; only recognized saved content is relevant.
        if (kmz || csv || /saved places|saved\/|gespeichert\//i.test(path))
          result.errors.push({ file: source, code });
      }
    }
    ready.length = 0;
  };

  const unzip = new Unzip((entry) => {
    if (++count > MAX_ENTRIES) failure = new ImportFileError("tooLarge");
    takeout ||= /^Takeout\//i.test(entry.name);
    hasSavedContent ||=
      SAVED_CSV_PATH.test(entry.name) || /(?:^|\/)Saved Places\.json$/i.test(entry.name);
    if (failure || !isRelevantArchiveEntry(entry.name, kmz)) return;
    const extracted = { path: entry.name, chunks: [] as Uint8Array[], size: 0 };
    // Undefined until the start of a table has been read.
    let relevant =
      TAKEOUT_CSV_PATH.test(entry.name) && !SAVED_CSV_PATH.test(entry.name) ? undefined : true;
    activeInflate = true;
    entry.ondata = (error, chunk, final) => {
      if (failure) return;
      if (error) {
        activeInflate = false;
        failure = error;
        return;
      }
      if (final) activeInflate = false;
      if (relevant === false) return;
      total += chunk.byteLength;
      if (total > MAX_SAVED_FILE_BYTES) {
        activeInflate = false;
        failure = new ImportFileError("tooLarge");
        entry.terminate();
        return;
      }
      if (chunk.byteLength > 0) {
        extracted.chunks.push(chunk);
        extracted.size += chunk.byteLength;
      }
      if (relevant === undefined && (final || extracted.size >= CSV_START_BYTES)) {
        const start = concatChunks(extracted.chunks, extracted.size);
        relevant = startsTakeoutList(decodeImportedText(start));
        if (!relevant) extracted.chunks = [];
      }
      if (final && relevant) ready.push(extracted);
    };
    entry.start();
  });
  unzip.register(UnzipInflate);
  // Stream the archive in bounded slices without buffering the full file in RAM.
  // Use small sub-chunks while inflating an active entry to bound each inflate call
  // regardless of ZIP size headers, and larger steps while skipping irrelevant entries.
  let lastYield = performance.now();
  if (file.size === 0) {
    unzip.push(new Uint8Array(0), true);
  } else {
    for (let fileOffset = 0; fileOffset < file.size; fileOffset += READ_SLICE_BYTES) {
      options.signal?.throwIfAborted();
      const sliceEnd = Math.min(fileOffset + READ_SLICE_BYTES, file.size);
      const isLastSlice = sliceEnd >= file.size;
      const slice = new Uint8Array(await file.slice(fileOffset, sliceEnd).arrayBuffer());
      options.signal?.throwIfAborted();

      let pos = 0;
      while (pos < slice.length) {
        const step = activeInflate ? INFLATE_CHUNK_BYTES : SKIP_CHUNK_BYTES;
        const nextPos = Math.min(pos + step, slice.length);
        const final = isLastSlice && nextPos >= slice.length;
        unzip.push(slice.subarray(pos, nextPos), final);
        if (failure) throw failure;
        if (ready.length > 0) flushReady();
        pos = nextPos;
        if (performance.now() - lastYield >= YIELD_INTERVAL_MS) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          options.signal?.throwIfAborted();
          lastYield = performance.now();
        }
      }
    }
  }
  if (failure) throw failure;
  if (ready.length > 0) flushReady();
  if (!result.lists.length && !result.errors.length && !result.skippedLists.length)
    result.errors.push({
      file: file.name,
      code: !kmz && takeout && !hasSavedContent ? "takeoutNoSaved" : "empty",
    });
  return result;
}
export async function parseImportFiles(
  files: readonly File[],
  options: ParseOptions = {},
): Promise<ParsedImport> {
  const result: ParsedImport = { lists: [], errors: [], skippedLists: [] };
  for (const [i, file] of files.entries()) {
    options.signal?.throwIfAborted();
    try {
      if (file.size > MAX_SAVED_FILE_BYTES) throw new ImportFileError("tooLarge");
      if (/\.(zip|kmz)$/i.test(file.name)) {
        const parsed = await archive(file, options);
        result.lists.push(...parsed.lists);
        result.errors.push(...parsed.errors);
        result.skippedLists.push(...parsed.skippedLists);
      } else {
        const input = decodeImportedText(new Uint8Array(await file.arrayBuffer()));
        options.signal?.throwIfAborted();
        result.lists.push(...parseImportText(file.name, input, options));
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      result.errors.push({
        file: file.name,
        code: error instanceof ImportFileError ? error.code : "malformed",
      });
    }
    options.onProgress?.(i + 1, files.length);
  }
  return result;
}
