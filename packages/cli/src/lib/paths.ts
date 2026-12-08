import { isAbsolute, resolve } from "node:path";

// Re-exported from `@openmapx/core` so CLI consumers can keep importing from
// the local `lib/paths` path. The implementation lives in core because
// apps/api also depends on it — single source of truth for repo-root
// detection.
export { findRepoRoot, type RepoPaths, repoPaths } from "@openmapx/core/server";

/**
 * Resolve a path the operator typed. `pnpm openmapx` runs the CLI from
 * `packages/cli`, so relative paths are taken against the directory the
 * command was invoked from (`INIT_CWD`), not the process cwd. The openmapx
 * launcher runs the CLI in the instance directory and passes the operator's
 * directory the same way; it passes none when that directory is not reachable
 * in its container, and a relative path is then refused.
 */
export function resolveInvocationPath(path: string): string {
  const base = process.env.INIT_CWD;
  if (
    base === undefined &&
    process.env.OPENMAPX_LAUNCHER_VERSION !== undefined &&
    !isAbsolute(path)
  )
    throw new Error(
      `The working directory is not reachable inside the launcher's container (it is / or a directory the image uses), so the relative path ${path} cannot be resolved. Give an absolute path under the instance directory, or run openmapx from another directory.`,
    );
  return resolve(base ?? process.cwd(), path);
}
