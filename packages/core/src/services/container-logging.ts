// Docker's default `json-file` log driver never rotates, so a chatty container
// can fill the disk. Every rendered container therefore gets the `local`
// driver with a size and file cap, unless its manifest sets `logging` itself
// or the operator hands the choice to the Docker daemon's own default with
// `OPENMAPX_CONTAINER_LOGGING=daemon` (for a host that ships logs through
// `journald`, `syslog` or a logging plugin configured in `daemon.json`).
//
// The setting comes from `infra/docker/.env`. A container picks up a change
// when Compose recreates it.

export const CONTAINER_LOGGING_ENV = "OPENMAPX_CONTAINER_LOGGING";

export const DEFAULT_CONTAINER_LOGGING = {
  driver: "local",
  options: { "max-size": "20m", "max-file": "5" },
} as const;

/**
 * The values this release knows. They only grow: an operator's `.env` written
 * for one release must render the same with every later one.
 */
export const KNOWN_CONTAINER_LOGGING_VALUES = ["", "daemon"] as const;

export type ContainerLoggingMode = "local" | "daemon";

/** The variable's value, trimmed, or null when it is unset or blank. */
export function readContainerLoggingValue(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): string | null {
  const value = env[CONTAINER_LOGGING_ENV]?.trim();
  return value ? value : null;
}

/** Whether this release knows `value`, the variable as `readContainerLoggingValue` reads it. */
export function isKnownContainerLoggingValue(value: string | null): boolean {
  return (KNOWN_CONTAINER_LOGGING_VALUES as readonly string[]).includes(value ?? "");
}

/**
 * Unset or blank renders the rotating default; `daemon` leaves the driver to
 * the Docker daemon. Any other value also leaves it to the daemon and never
 * throws: a value a later release adds must not stop this release from
 * rendering, as a revert or a rollback renders with the older renderer.
 */
export function readContainerLoggingMode(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): ContainerLoggingMode {
  return readContainerLoggingValue(env) === null ? "local" : "daemon";
}
