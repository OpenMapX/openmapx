/** The encoding a byte order mark announces. */
function markedEncoding([first, second, third]: Uint8Array): string | undefined {
  if (first === 0xef && second === 0xbb && third === 0xbf) return "utf-8";
  if (first === 0xff && second === 0xfe) return "utf-16le";
  if (first === 0xfe && second === 0xff) return "utf-16be";
  return undefined;
}

/** The encoding an XML declaration names, unless it is UTF-8 or UTF-16. */
function declaredEncoding(bytes: Uint8Array): string | undefined {
  const start = new TextDecoder("windows-1252").decode(bytes.subarray(0, 256));
  const [, label] = /^<\?xml\s[^>]*?encoding\s*=\s*["']([^"']+)["']/.exec(start) ?? [];
  if (!label) return undefined;
  try {
    const { encoding } = new TextDecoder(label);
    // The bytes are not valid UTF-8, and a declaration readable byte by byte is not UTF-16.
    return encoding.startsWith("utf-") ? undefined : encoding;
  } catch {
    return undefined;
  }
}

/**
 * The text of an imported file. An XML declaration counts only when the bytes
 * are not UTF-8, because converted files often keep the old one. Without any,
 * they are read as Windows-1252, in which Excel saves a plain CSV.
 */
export function decodeImportedText(bytes: Uint8Array): string {
  const marked = markedEncoding(bytes);
  if (marked) return new TextDecoder(marked).decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Letters of other encodings hardly ever form valid UTF-8, so a file with at least as many
    // intact letters as broken ones is UTF-8 that was damaged or cut in a few places. A
    // replacement character already in the file ("ï¿½" byte by byte) counts as neither.
    const text = new TextDecoder().decode(bytes);
    const singleByte = new TextDecoder("windows-1252").decode(bytes);
    const count = (value: string, pattern: RegExp) => value.match(pattern)?.length ?? 0;
    const intact = count(text, /[^\p{ASCII}\uFFFD]/gu);
    const broken = count(text, /\uFFFD/g) - count(singleByte, /ï¿½/g);
    if (intact >= broken) return text;
    const declared = declaredEncoding(bytes);
    return declared ? new TextDecoder(declared).decode(bytes) : singleByte;
  }
}
