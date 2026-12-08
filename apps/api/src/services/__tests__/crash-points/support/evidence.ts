/** What a failed scenario keeps of its host, for CI to upload. */
import { cpSync, lstatSync } from "node:fs";
import { relative, sep } from "node:path";

/**
 * Whether a file of a failed host's copy is kept, by its path relative to the
 * copy (`work/...` for the roles' directory, `state/...` for the agent's state
 * directory): the roles' logs, the Docker trace, the release update records
 * and the marker of a directory that could not be read. The roles' environment
 * files, the agent's control records and the generations carry the run's
 * tokens and passwords, so they are not kept.
 */
export function keptEvidence(path: string): boolean {
  const parts = path.split(sep);
  const [area, name] = parts;
  if (parts.length === 1) return path.endsWith(".unreadable");
  if (area === "work")
    return parts.length === 2 && (name?.endsWith(".log") === true || name === "docker-trace.jsonl");
  return (
    area === "state" &&
    parts[1] === "ops-agent" &&
    parts[2] === "release-updates" &&
    parts.length > 3 &&
    path.endsWith(".json")
  );
}

/** Copies the kept files of `source` (a copy of a failed host) to `target`;
 * a link is never followed or kept. */
export function copyKeptEvidence(source: string, target: string): void {
  cpSync(source, target, {
    recursive: true,
    filter: (file) => {
      const path = relative(source, file);
      if (path === "") return true;
      const stat = lstatSync(file);
      return stat.isDirectory() || (stat.isFile() && keptEvidence(path));
    },
  });
}
