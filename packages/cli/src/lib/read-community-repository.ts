import { join, resolve } from "node:path";
import { services as coreServices } from "@openmapx/core/server";

type TrustedAuthorityFilesystem = InstanceType<typeof coreServices.TrustedAuthorityFilesystem>;

const MAX_DIRECTORIES = 4_096;
const MAX_DIRECTORY_ENTRIES = 2_048;
const MAX_MANIFESTS = 256;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_TOTAL_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_DEPTH = 4;
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "vendor",
  "__pycache__",
]);

interface CommunityRepositoryService {
  service: coreServices.LoadedService;
  bytes: Uint8Array;
  /** Directory holding the manifest, relative to the repository root ("" for the root). */
  path: string;
}

/** The services a repository checkout provides, and why any of it would be rejected. */
interface CommunityRepositoryReading {
  services: CommunityRepositoryService[];
  problems: string[];
}

/** Limits for a staged checkout. */
interface CommunityReadBudget {
  directories: number;
  manifests: number;
  totalBytes: number;
}

function createCommunityReadBudget(): CommunityReadBudget {
  return { directories: 0, manifests: 0, totalBytes: 0 };
}

/**
 * Walk one repository checkout the way the authority snapshot does and read
 * every service manifest in it. A directory holding `service.json` is a
 * service; the walk does not descend below it. Problems are collected rather
 * than thrown, so a preview can explain them; the authority loader rejects a
 * checkout with any problem. With `only`, a manifest that does not parse or
 * names another service is skipped without a problem: an extension answers
 * only for the services it declares. Each of these that no manifest names is a
 * problem.
 */
export function readCommunityRepository(
  filesystem: TrustedAuthorityFilesystem,
  repositoryDirectory: string,
  budget: CommunityReadBudget = createCommunityReadBudget(),
  only?: ReadonlySet<string>,
): CommunityRepositoryReading {
  const services: CommunityRepositoryService[] = [];
  const problems: string[] = [];
  const ids = new Set<string>();
  const named = new Set<string>();
  const walk = (directory: string, path: string, depth: number): boolean => {
    budget.directories += 1;
    if (budget.directories > MAX_DIRECTORIES) {
      problems.push(`The repository has more than ${MAX_DIRECTORIES} directories to search`);
      return false;
    }
    filesystem.openDirectory(directory);
    const entries = filesystem.listDirectory(directory);
    if (entries.length > MAX_DIRECTORY_ENTRIES) {
      problems.push(
        `${path || "The repository root"} has more than ${MAX_DIRECTORY_ENTRIES} entries`,
      );
      return false;
    }
    if (entries.some((entry) => entry.name === "service.json")) {
      const label = path ? `${path}/service.json` : "service.json";
      let bytes: Uint8Array;
      try {
        bytes = filesystem.readManifest(
          join(directory, "service.json"),
          "service",
          MAX_MANIFEST_BYTES,
        );
      } catch {
        problems.push(`${label} is not a regular file of at most ${MAX_MANIFEST_BYTES} bytes`);
        return true;
      }
      budget.manifests += 1;
      budget.totalBytes += bytes.byteLength;
      if (budget.manifests > MAX_MANIFESTS || budget.totalBytes > MAX_TOTAL_MANIFEST_BYTES) {
        problems.push(
          `Community services exceed ${MAX_MANIFESTS} manifests or ${MAX_TOTAL_MANIFEST_BYTES} bytes`,
        );
        return false;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        if (!only) problems.push(`${label} is not valid UTF-8 JSON`);
        return true;
      }
      if (only) {
        const id = (raw as { id?: unknown } | null)?.id;
        if (typeof id !== "string" || !only.has(id)) return true;
        named.add(id);
      }
      const manifestProblems = coreServices.communityServiceManifestProblems(raw);
      if (manifestProblems.length > 0) {
        for (const problem of manifestProblems) problems.push(`${label}: ${problem}`);
        return true;
      }
      const manifest = raw as coreServices.ServiceManifest;
      if (ids.has(manifest.id)) {
        problems.push(`${label}: service id "${manifest.id}" is declared more than once`);
        return true;
      }
      ids.add(manifest.id);
      services.push({
        service: { manifest, directory: resolve(directory), isBuiltIn: false, enabled: true },
        bytes,
        path,
      });
      return true;
    }
    if (depth === MAX_DEPTH) return true;
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRECTORIES.has(entry.name))
        continue;
      if (
        !walk(join(directory, entry.name), path ? `${path}/${entry.name}` : entry.name, depth + 1)
      )
        return false;
    }
    return true;
  };
  // A search that stopped early cannot tell what is missing.
  if (walk(repositoryDirectory, "", 0))
    for (const id of only ?? [])
      if (!named.has(id))
        problems.push(`No readable service.json in the repository declares service "${id}"`);
  return { services, problems };
}
