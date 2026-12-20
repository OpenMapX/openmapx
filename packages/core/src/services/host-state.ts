import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWrite } from "../release-files";

/** Replaces a host state file atomically, creating its directory (0700) first. */
export function writeHostStateFile(infraDir: string, name: string, contents: string): void {
  const { directory } = hostStatePaths(infraDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  atomicWrite(join(directory, name), contents);
}

/**
 * Keep private host records outside data/, which Data Manager mounts read-write as the same uid.
 */
export interface HostStatePaths {
  directory: string;
  /** Host extension decisions, mounted read-only by the API. */
  extensions: string;
  /** The community service repositories installed on the host. */
  community: string;
  /** The integrations installed on the host; the API mounts it read-only. */
  customIntegrations: string;
  /** Traefik's dynamic configuration, which Traefik mounts read-only and watches. */
  traefikDynamic: string;
  /** One file per provisioned extension database role, holding its password (0700). */
  extensionDatabase: string;
}

export function hostStatePaths(infraDir: string): HostStatePaths {
  const directory = join(infraDir, "state", "host");
  return {
    directory,
    extensions: join(directory, "extensions"),
    community: join(directory, "community"),
    customIntegrations: join(directory, "custom-integrations"),
    traefikDynamic: join(directory, "traefik", "dynamic"),
    extensionDatabase: join(directory, "extension-database"),
  };
}

function entryKind(path: string): "missing" | "directory" | "other" {
  try {
    const metadata = lstatSync(path);
    return metadata.isDirectory() && !metadata.isSymbolicLink() ? "directory" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

/** Prepare the protected state and Traefik routes under the configuration writer lock. */
export function prepareHostStateDirectories(infraDir: string): void {
  mkdirSync(hostStatePaths(infraDir).directory, { recursive: true, mode: 0o700 });
  ensureTraefikDynamicDirectory(infraDir);
}

/**
 * Traefik's dynamic directory, which Traefik mounts read-only: in place,
 * owner-only, before a generation mounts it, so Docker never creates it as
 * root. Refuses one that is a link or not the instance owner's own.
 */
export function ensureTraefikDynamicDirectory(infraDir: string): string {
  const paths = hostStatePaths(infraDir);
  const parent = dirname(paths.traefikDynamic);
  mkdirSync(dirname(parent), { recursive: true, mode: 0o700 });
  for (const directory of [parent, paths.traefikDynamic]) {
    if (entryKind(directory) === "missing") mkdirSync(directory, { mode: 0o700 });
    const stats = lstatSync(directory);
    if (!stats.isDirectory() || stats.uid !== process.geteuid?.()) {
      throw new Error(
        `Traefik's dynamic directory at ${directory} is not the instance owner's own directory`,
      );
    }
    chmodSync(directory, 0o700);
  }
  return paths.traefikDynamic;
}
