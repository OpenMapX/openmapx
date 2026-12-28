/**
 * Minimal RFC 4180 CSV parser. Handles quoted fields with embedded commas,
 * embedded newlines, doubled quotes inside quotes, UTF-8 BOM, and CR/LF line
 * endings. Uses index-based slicing so fields are sliced directly out of the
 * source string rather than concatenated character-by-character.
 *
 * Returns records as plain objects keyed by header. Empty fields become "".
 */
export interface CsvRecord {
  [column: string]: string;
}

/**
 * Stream RFC 4180 CSV rows without allocating intermediate row arrays or
 * per-row `CsvRecord` objects.
 *
 * The `fields` array passed to `onRow` is reused across rows; callers that
 * retain values beyond the callback must read or copy the needed elements.
 */
export function parseCsvRows(
  text: string,
  onRow: (fields: readonly string[], headers: readonly string[]) => void,
): void {
  const len = text.length;
  if (len === 0) return;

  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let headers: string[] | null = null;
  const fields: string[] = [];

  while (pos < len) {
    fields.length = 0;

    while (true) {
      if (pos >= len) {
        fields.push("");
        break;
      }

      if (text.charCodeAt(pos) === 34 /* " */) {
        pos++;
        const firstQuote = text.indexOf('"', pos);
        if (firstQuote === -1) {
          fields.push(text.slice(pos));
          pos = len;
        } else if (firstQuote + 1 < len && text.charCodeAt(firstQuote + 1) === 34) {
          let value = "";
          let segStart = pos;
          let q = firstQuote;
          while (q !== -1) {
            if (q + 1 < len && text.charCodeAt(q + 1) === 34) {
              value += text.slice(segStart, q + 1);
              segStart = q + 2;
              q = text.indexOf('"', segStart);
            } else {
              value += text.slice(segStart, q);
              pos = q + 1;
              break;
            }
          }
          if (q === -1) {
            value += text.slice(segStart);
            pos = len;
          }
          fields.push(value);
        } else {
          fields.push(text.slice(pos, firstQuote));
          pos = firstQuote + 1;
        }

        if (pos >= len) break;
        const next = text.charCodeAt(pos);
        if (next === 44 /* , */) {
          pos++;
          continue;
        }
        if (next === 13 /* \r */) {
          pos++;
          if (pos < len && text.charCodeAt(pos) === 10 /* \n */) pos++;
          break;
        }
        if (next === 10 /* \n */) {
          pos++;
          break;
        }
        // Tolerate unquoted trailing characters after a closing quote before the next delimiter.
        const extraStart = pos;
        while (pos < len) {
          const c = text.charCodeAt(pos);
          if (c === 44 || c === 10 || c === 13) break;
          pos++;
        }
        const lastIdx = fields.length - 1;
        fields[lastIdx] = `${fields[lastIdx] ?? ""}${text.slice(extraStart, pos)}`;
        if (pos >= len) break;
        const sep = text.charCodeAt(pos);
        if (sep === 44) {
          pos++;
          continue;
        }
        if (sep === 13) {
          pos++;
          if (pos < len && text.charCodeAt(pos) === 10) pos++;
        } else if (sep === 10) {
          pos++;
        }
        break;
      }

      const start = pos;
      while (pos < len) {
        const ch = text.charCodeAt(pos);
        if (ch === 44 || ch === 10 || ch === 13) break;
        pos++;
      }
      fields.push(text.slice(start, pos));

      if (pos >= len) break;
      const sep = text.charCodeAt(pos);
      if (sep === 44 /* , */) {
        pos++;
        continue;
      }
      if (sep === 13 /* \r */) {
        pos++;
        if (pos < len && text.charCodeAt(pos) === 10 /* \n */) pos++;
        break;
      }
      if (sep === 10 /* \n */) {
        pos++;
        break;
      }
    }

    if (fields.length === 1 && fields[0] === "") continue;
    if (headers === null) {
      headers = fields.slice();
    } else {
      onRow(fields, headers);
    }
  }
}

export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  parseCsvRows(text, (fields, headers) => {
    const rec: CsvRecord = {};
    for (let j = 0; j < headers.length; j++) {
      const header = headers[j];
      if (header !== undefined) {
        rec[header] = fields[j] ?? "";
      }
    }
    records.push(rec);
  });
  return records;
}

export function parseOptionalInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : undefined;
}

export function parseOptionalFloat(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : undefined;
}
