/**
 * Files the page hands to the installed app, which asks the user where to save
 * them. They cross the bridge in the frames of the offline archives.
 */
export const MAX_SAVED_FILE_BYTES = 50 * 1024 * 1024;

/** File systems count bytes and stop at 255. */
const MAX_NAME_BYTES = 200;
const MAX_EXTENSION_LENGTH = 16;

const utf8Length = (text: string) => new TextEncoder().encode(text).byteLength;

/** Control characters, and marks that turn or hide the text around them. */
function isInvisible(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0xfeff
  );
}

/** What a name neither starts nor ends with. */
const isEdge = (char: string | undefined) => char === "." || char?.trim() === "";

/**
 * A name every phone can store: no path, nothing invisible, and short enough,
 * with its extension kept. The page and the app both apply it.
 */
export function savedFileName(name: string): string {
  const chars = Array.from(name).filter((char) => !isInvisible(char));
  while (isEdge(chars.at(-1))) chars.pop();
  const first = chars.findIndex((char) => !isEdge(char));
  const clean = chars
    .slice(Math.max(first, 0))
    .join("")
    .replace(/[\\/:*?"<>|]/g, "_");
  const dot = clean.lastIndexOf(".");
  const extension = dot > 0 && clean.length - dot <= MAX_EXTENSION_LENGTH ? clean.slice(dot) : "";
  let stem = "";
  let bytes = utf8Length(extension);
  for (const char of clean.slice(0, clean.length - extension.length)) {
    bytes += utf8Length(char);
    if (bytes > MAX_NAME_BYTES) break;
    stem += char;
  }
  return stem.trimEnd() + extension || "openmapx";
}
