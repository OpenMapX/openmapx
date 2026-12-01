import { createHash } from "node:crypto";
import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix, sep } from "node:path";
import type { IntegrationFiles } from "@openmapx/core/api-contracts";
import { WEB_ENTRY_PATH } from "@openmapx/extension-contracts/archive";
import { integrationFileDigests } from "./integration-files";

/**
 * The files of an integration the browser may fetch: its web bundle, its
 * assets and its message catalogues. Everything else (the manifest, backend
 * code, strings, sources) stays on the server.
 */
export const SERVABLE_PREFIXES = ["dist/web/", "assets/", "messages/"] as const;

const MAX_PATH_LENGTH = 512;
const MESSAGE_FILE = /^messages\/([^/]+)\.json$/;

export function isServablePath(path: string): boolean {
  if (path.length > MAX_PATH_LENGTH || path.includes("\\")) return false;
  if (!SERVABLE_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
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
 * The canonical form of `path` when it stays inside `canonicalRoot` once
 * every symbolic link is resolved, as the layer preview check does; null
 * when it escapes or cannot be resolved.
 */
function canonicalInside(canonicalRoot: string, path: string): string | null {
  try {
    const canonical = realpathSync(path);
    return canonical.startsWith(`${canonicalRoot}${sep}`) ? canonical : null;
  } catch {
    return null;
  }
}

/**
 * Regular files below the servable prefixes, hashed. A symbolic link is
 * followed only when its target stays inside the integration directory, so a
 * link cannot pull a file from outside into the set.
 */
function hashServableFiles(directory: string): Map<string, string> {
  const digests = new Map<string, string>();
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(directory);
  } catch {
    return digests;
  }
  const visited = new Set<string>();
  const visit = (relativeDirectory: string) => {
    const canonical = canonicalInside(canonicalRoot, join(directory, relativeDirectory));
    // A link back to a directory already walked would loop.
    if (!canonical || visited.has(canonical)) return;
    visited.add(canonical);
    let entries: Dirent[];
    try {
      entries = readdirSync(canonical, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = `${relativeDirectory}/${entry.name}`;
      let target = join(canonical, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        const resolved = canonicalInside(canonicalRoot, target);
        if (!resolved) continue;
        target = resolved;
        try {
          const stats = statSync(resolved);
          isDirectory = stats.isDirectory();
          isFile = stats.isFile();
        } catch {
          continue;
        }
      }
      if (isDirectory) visit(path);
      else if (isFile && isServablePath(path)) {
        try {
          digests.set(path, sha256Of(readFileSync(target)));
        } catch {
          // An unreadable file is not served either.
        }
      }
    }
  };
  for (const prefix of SERVABLE_PREFIXES) visit(prefix.slice(0, -1));
  return digests;
}

/** The path -> SHA-256 map each description was built from. */
const describedDigests = new WeakMap<IntegrationFiles, ReadonlyMap<string, string>>();

/**
 * The SHA-256 recorded for `path` when `files` was described, or undefined
 * when the path is not part of that set. Only these paths are served under
 * the description's digest, and only while their bytes still match.
 */
export function describedFileSha256(files: IntegrationFiles, path: string): string | undefined {
  return describedDigests.get(files)?.get(path);
}

/**
 * True when `path`, its symbolic links resolved, still names a file inside
 * the integration directory. A link retargeted outside after load is refused
 * even when the bytes there match.
 */
export function servedFileIsInside(directory: string, path: string): boolean {
  try {
    return canonicalInside(realpathSync(directory), join(directory, path)) !== null;
  } catch {
    return false;
  }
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
  describedDigests.set(files, new Map(digests));
  return files;
}
