import { createHash } from "node:crypto";
import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { IntegrationFiles } from "@openmapx/core/api-contracts";
import { MESSAGE_FILE_PATTERN, WEB_ENTRY_PATH } from "@openmapx/extension-contracts/archive";
import { integrationFileCache } from "./integration-file-cache";
import { integrationFileDigests } from "./integration-files";

/**
 * The files of an integration the browser may fetch: its web bundle, its
 * assets and its message catalogues. Everything else (the manifest, backend
 * code, strings, sources) stays on the server.
 */
export const SERVABLE_PREFIXES = ["dist/web/", "assets/", "messages/"] as const;

const MAX_PATH_LENGTH = 512;
const MESSAGE_FILE = /^messages\/([^/]+)\.json$/;

/**
 * True for a path the route may serve: below `dist/web/` only the entry, below
 * `messages/` only message files, and files below `assets/`. The installer admits nothing else there; checking again keeps a
 * directory installed under looser rules, or a built-in, to the same set.
 */
export function isServablePath(path: string): boolean {
  if (path.length > MAX_PATH_LENGTH || path.includes("\\")) return false;
  if (!SERVABLE_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  if (path.startsWith("dist/web/") && path !== WEB_ENTRY_PATH) return false;
  if (path.startsWith("messages/") && !MESSAGE_FILE_PATTERN.test(path)) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".geojson": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".glb": "model/gltf-binary",
  ".pbf": "application/x-protobuf",
};

/** Any other type, HTML and WebAssembly included, is sent as an opaque download. */
export const OPAQUE_CONTENT_TYPE = "application/octet-stream";

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[posix.extname(path).toLowerCase()] ?? OPAQUE_CONTENT_TYPE;
}

function sha256Of(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Regular files below the servable prefixes, hashed. A symbolic link is never
 * followed, wherever its target lies: a link inside the directory could
 * otherwise publish the manifest or backend code under a servable path.
 */
function hashServableFiles(directory: string): Map<string, string> {
  const digests = new Map<string, string>();
  const visit = (relativeDirectory: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(directory, relativeDirectory), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && isServablePath(path)) {
        try {
          digests.set(path, sha256Of(readFileSync(join(directory, path))));
        } catch {
          // An unreadable file is not served either.
        }
      }
    }
  };
  for (const prefix of SERVABLE_PREFIXES) {
    const name = prefix.slice(0, -1);
    if (isUnlinkedDirectory(directory, name)) visit(name);
  }
  return digests;
}

/**
 * True when `path` below `directory` is a directory reached without passing a
 * symbolic link. Every component is checked: a prefix such as `dist/web`
 * reached through a linked `dist` would otherwise be recorded, although the
 * route refuses every file below it.
 */
function isUnlinkedDirectory(directory: string, path: string): boolean {
  const segments = path.split("/");
  try {
    for (let index = 1; index <= segments.length; index++) {
      const stats = lstatSync(join(directory, ...segments.slice(0, index)));
      if (!stats.isDirectory()) return false;
    }
  } catch {
    // A prefix the integration does not ship.
    return false;
  }
  return true;
}

/** One file of a recorded set: its path as the description recorded it, and its SHA-256. */
export interface DescribedFile {
  readonly path: string;
  readonly sha256: string;
}

/**
 * The files each description was built from, by path, keyed by the directory
 * and the digest rather than by the description object, so a copy of a loaded
 * record's `files` still finds its recorded set.
 */
const describedDigests = new Map<string, ReadonlyMap<string, DescribedFile>>();

const describedKey = (directory: string, digest: string) => `${directory}\0${digest}`;

/**
 * Keeps only the recorded sets of the given integrations' current
 * descriptions. Called whenever integrations are loaded or reloaded, so the
 * sets of superseded digests do not accumulate for the life of the process.
 * Their files held in memory go with them, so a superseded digest is never
 * served from there either.
 */
export function retainDescribedFileSets(
  integrations: Iterable<{ directory: string; files?: IntegrationFiles }>,
): void {
  const current = new Set<string>();
  for (const { directory, files } of integrations)
    if (files) current.add(describedKey(directory, files.digest));
  for (const key of describedDigests.keys()) if (!current.has(key)) describedDigests.delete(key);
  integrationFileCache.retain((directory, digest) => current.has(describedKey(directory, digest)));
}

/**
 * The file recorded under `requestedPath` when `directory` was described under
 * `digest`, or undefined when the path is not part of that set. Only these
 * files are served under the digest, and only while their bytes still match.
 * The requested path is only a lookup key: callers touch the file system with
 * the recorded entry's own path.
 */
export function describedFile(
  directory: string,
  digest: string,
  requestedPath: string,
): DescribedFile | undefined {
  return describedDigests.get(describedKey(directory, digest))?.get(requestedPath);
}

/**
 * True when no component of `path` below `directory` is a symbolic link and
 * the path names a regular file. Checked whenever the route reads a file, so
 * a file swapped for a link after load is refused whatever the link points
 * at; bytes already held in memory were verified before the swap.
 */
export function servedPathHasNoLink(directory: string, path: string): boolean {
  const segments = path.split("/");
  try {
    for (let index = 1; index <= segments.length; index++) {
      const stats = lstatSync(join(directory, ...segments.slice(0, index)));
      if (stats.isSymbolicLink()) return false;
      if (index === segments.length) return stats.isFile();
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * The servable files of an integration directory and one digest over all of
 * them: SHA-256 over `<path>\0<file sha256>\n` lines sorted by path. Any
 * changed byte changes the digest, so every URL that carries it can be cached
 * for good. A directory the operations agent verified is described from its
 * recorded digests without reading a file; any other one is hashed.
 */
export function describeIntegrationFiles(
  directory: string,
  manifest: { frontend?: { entry?: string } },
): IntegrationFiles | undefined {
  const recorded = integrationFileDigests(directory);
  const digests = recorded
    ? [...recorded].filter(([path]) => isServablePath(path))
    : [...hashServableFiles(directory)];
  if (digests.length === 0) return undefined;
  digests.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const [path, sha256] of digests) hash.update(`${path}\0${sha256}\n`);
  const paths = new Set(digests.map(([path]) => path));
  const entry = manifest.frontend?.entry;
  const messageLocales = digests
    .map(([path]) => MESSAGE_FILE.exec(path)?.[1])
    .filter((locale): locale is string => locale !== undefined)
    .sort();
  const files: IntegrationFiles = {
    digest: hash.digest("hex"),
    ...(entry === WEB_ENTRY_PATH && paths.has(entry) ? { webEntry: entry } : {}),
    messageLocales,
  };
  describedDigests.set(
    describedKey(directory, files.digest),
    new Map(digests.map(([path, sha256]) => [path, { path, sha256 }])),
  );
  return files;
}
