import { pipeline, type Readable } from "node:stream";
import { parse as createCsvParser } from "csv-parse";
import { parse as parseCsvSync } from "csv-parse/sync";

export interface CsvRecord {
  [column: string]: string;
}

export interface CsvParseOptions {
  /** Read only these columns, which keeps the records of a wide file small. */
  columns?: readonly string[];
  delimiter?: string;
  relaxColumnCount?: boolean;
  /** Accept quotation marks inside a value that isn't quoted itself, as in `1;Rest. "Krone"`. */
  relaxQuotes?: boolean;
}

function normalizeRecord(record: Record<string, unknown>): CsvRecord {
  const normalized: CsvRecord = {};
  for (const [key, value] of Object.entries(record)) {
    normalized[key] = value == null ? "" : String(value).trim();
  }
  return normalized;
}

function baseOptions({ columns, ...options }: CsvParseOptions = {}) {
  return {
    bom: true,
    columns: columns
      ? (header: string[]) => header.map((name) => (columns.includes(name) ? name : undefined))
      : (true as const),
    delimiter: options.delimiter ?? ",",
    relax_column_count: options.relaxColumnCount ?? true,
    relax_quotes: options.relaxQuotes ?? false,
    skip_empty_lines: true,
    trim: true,
  };
}

/**
 * Parse delimited text into a list of records keyed by the header row.
 * Values are always returned as trimmed strings.
 */
export function parseCsvRecords(content: string, options: CsvParseOptions = {}): CsvRecord[] {
  const parsed = parseCsvSync(content, baseOptions(options)) as Record<string, unknown>[];
  return parsed.map(normalizeRecord);
}

/**
 * Parse delimited text as it arrives, so that a large file is never in memory
 * as a whole and other work goes on meanwhile.
 */
export async function* streamCsvRecords(
  source: Readable,
  options: CsvParseOptions = {},
): AsyncGenerator<CsvRecord> {
  const parser = createCsvParser(baseOptions(options));
  // Unlike `pipe`, this passes a failure of the source on to the reader below.
  pipeline(source, parser, () => {});
  for await (const record of parser) yield normalizeRecord(record as Record<string, unknown>);
}
