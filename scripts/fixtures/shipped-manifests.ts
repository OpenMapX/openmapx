import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Always inspect this checkout, regardless of deployment root overrides.
export const repositoryRoot = join(import.meta.dirname, "../..");

/** The shipped files only. Each guard owns its schema assumptions and error handling. */
export function manifestPaths(): string[] {
  const paths: string[] = [];
  for (const [directory, file] of [
    ["integrations", "manifest.json"],
    ["services", "service.json"],
  ] as const) {
    const base = join(repositoryRoot, directory);
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith("."))
        continue;
      const path = join(base, entry.name, file);
      if (existsSync(path)) paths.push(path);
    }
  }
  return paths;
}
