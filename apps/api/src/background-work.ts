/**
 * Whether this API process runs the background work as well as serving
 * requests. `OPENMAPX_API_SERVE_ONLY=1` makes it serve requests only: it does
 * not recover what an earlier process left running, run admin jobs, schedule
 * integration tasks or run the periodic, retention, privacy and mail loops.
 * Exactly one API process per database must run them; unset or `0` keeps the
 * default, where one process does both. Any other value refuses the start, so
 * a mistyped value cannot start a second process that runs everything.
 */
export function apiRunsBackgroundWork(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env.OPENMAPX_API_SERVE_ONLY?.trim() ?? "";
  if (value === "" || value === "0") return true;
  if (value === "1") return false;
  throw new Error(
    `OPENMAPX_API_SERVE_ONLY must be 1 (serve requests only) or 0 (also run background work), not ${JSON.stringify(value)}`,
  );
}

/** Why a serve-only process cannot answer a request that needs the background work. */
export const SERVE_ONLY_UNAVAILABLE =
  "This API process only serves requests (OPENMAPX_API_SERVE_ONLY=1); the API process that runs background work answers this";
