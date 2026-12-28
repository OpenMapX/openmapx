import { isAbsolute, resolve } from "node:path";

// Re-exported from `@openmapx/core` so CLI consumers can keep importing from
// the local `lib/paths` path. The implementation lives in core because
// apps/api also depends on it — single source of truth for repo-root
// detection.
export { findRepoRoot, type RepoPaths, repoPaths } from "@openmapx/core/server";

/**
 * Resolve a path the operator typed, without checking where it lies.
 * `pnpm openmapx` runs the CLI from `packages/cli`, so relative paths are taken
 * against the directory the command was invoked from (`INIT_CWD`), not the
 * process cwd. The openmapx launcher runs the CLI in the instance directory
 * and passes the operator's directory the same way; it passes none when that
 * directory is not reachable in its container, and a relative path is then
 * refused.
 */
export function invocationPath(path: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.INIT_CWD;
  if (base === undefined && env.OPENMAPX_LAUNCHER_VERSION !== undefined && !isAbsolute(path))
    throw new Error(
      `The working directory is not reachable inside the launcher's container (it is / or a directory the image uses), so the relative path ${path} cannot be resolved. Give an absolute path under the instance directory, or run openmapx from another directory.`,
    );
  return resolve(base ?? process.cwd(), path);
}

/**
 * Whether the launcher's container holds `path`: true outside the launcher;
 * under it, when `path` lies in the instance directory or the working
 * directory, the two it mounts.
 */
export function reachableUnderLauncher(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.OPENMAPX_LAUNCHER_VERSION === undefined) return true;
  return [env.OPENMAPX_ROOT_DIR, env.INIT_CWD].some((mounted) => {
    if (mounted === undefined || !isAbsolute(mounted)) return false;
    const directory = resolve(mounted);
    return path === directory || path.startsWith(`${directory.replace(/\/+$/, "")}/`);
  });
}

/** Which files the launcher reaches, for a refusal that must not repeat the path. */
export function launcherReach(env: NodeJS.ProcessEnv = process.env): string {
  return env.INIT_CWD === undefined
    ? "It reaches only files in the instance directory. Give an absolute path there, or run the command from another directory"
    : "It reaches only files in the instance directory and in the directory you run it from";
}

/**
 * Resolve a path the operator typed (see `invocationPath`). Under the
 * launcher, a path outside the instance directory and the working directory
 * is refused: the container does not hold it.
 */
export function resolveInvocationPath(path: string, env: NodeJS.ProcessEnv = process.env): string {
  const resolved = invocationPath(path, env);
  if (!reachableUnderLauncher(resolved, env))
    throw new Error(
      `${resolved} is outside the instance directory and the current directory, which the launcher mounts.`,
    );
  return resolved;
}
