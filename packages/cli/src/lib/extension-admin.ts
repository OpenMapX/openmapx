import { readFileSync } from "node:fs";
import { ApiClientError, createApiClient, isApiRequestAbortedError } from "@openmapx/core";
import type { AdminExtensionInstallPreview } from "@openmapx/core/api-admin-sdk";
import { AdminSessionError, type AdminSessionOptions, adminSessionRequest } from "./admin-session";
import { log } from "./output";

export const EXTENSION_READ_TIMEOUT_MS = 30_000;
export const EXTENSION_RESOLUTION_TIMEOUT_MS = 180_000;

/**
 * A client that acts as the operator's administrator session at the API
 * origin, exactly as `system update` does. Each action builds its own after
 * `infra/docker/.env` is loaded, reads the session file once, and keeps the
 * same origin and cookie for all of its requests.
 */
export function createExtensionAdminClient(session: AdminSessionOptions) {
  const { origin, headers } = adminSessionRequest(session);
  return createApiClient({
    baseUrl: origin,
    credentials: "omit",
    redirect: "error",
    headerInterceptor: () => ({ ...headers }),
  });
}

/** Only fixed local messages and validated status/retry metadata reach stderr. */
export async function runExtensionAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (error instanceof AdminSessionError) {
      log.err(error.message);
    } else if (error instanceof ReviewRequired) {
      log.err(
        error.problems.length > 0
          ? `This extension cannot be installed here: ${error.problems.join("; ")}`
          : "The confirmation is missing or no longer matches the current review. Run ext preview <idOrUrl>, inspect the complete current review, then deliberately supply --confirmation <fingerprint>. For an update, preview the same catalog ID. Review again if the snapshot changed.",
      );
    } else if (error instanceof SettingsInputError) {
      log.err(error.message);
    } else if (isApiRequestAbortedError(error)) {
      log.err(
        "Extension request ended without a confirmed result. Work may still be running; this does not cancel a host job. Check Admin → Activity before deliberately retrying. No automatic retry was made.",
      );
    } else if (error instanceof ApiClientError) {
      log.err(
        error.status === 429
          ? `HTTP 429: Extension request rate limited. Respect Retry-After${error.retryAfterSeconds === null ? "" : ` (${error.retryAfterSeconds}s)`}; review before a deliberate retry. No automatic retry was made.`
          : `HTTP ${error.status}: Extension request rejected. Check administrator access, extension policy and the requested action.`,
      );
    } else {
      log.err(
        "Extension request failed without a validated result. Check API availability and Admin → Activity before deliberately retrying. No automatic retry was made.",
      );
    }
    process.exitCode = 1;
  }
}

class ReviewRequired extends Error {
  constructor(readonly problems: readonly string[]) {
    super("review required");
  }
}

class SettingsInputError extends Error {}

/** A fresh preview is a check, never consent. Worker enforcement remains authoritative. */
export function requireReviewedConfirmation(
  preview: AdminExtensionInstallPreview,
  supplied: string | undefined,
): string {
  if (preview.confirmation === null) throw new ReviewRequired(preview.problems);
  if (supplied !== preview.confirmation) throw new ReviewRequired([]);
  return supplied;
}

/**
 * The settings given as `--set key=value` and `--set-file key=path`, by key.
 * A file's content is read as it is, without one trailing newline.
 */
export function collectSettings(
  set: readonly string[] = [],
  setFile: readonly string[] = [],
): Record<string, string> | undefined {
  const settings: Record<string, string> = {};
  const add = (pair: string, option: string, read: (value: string) => string) => {
    const separator = pair.indexOf("=");
    const key = pair.slice(0, separator);
    if (separator < 1) throw new SettingsInputError(`${option} takes <key>=<value>`);
    if (Object.hasOwn(settings, key))
      throw new SettingsInputError(`Setting "${key}" is given more than once`);
    settings[key] = read(pair.slice(separator + 1));
  };
  for (const pair of set) add(pair, "--set", (value) => value);
  for (const pair of setFile)
    add(pair, "--set-file", (path) => {
      try {
        return readFileSync(path, "utf8").replace(/\r?\n$/, "");
      } catch {
        throw new SettingsInputError(
          `The file for --set-file ${pair.split("=")[0]} cannot be read`,
        );
      }
    });
  return Object.keys(settings).length > 0 ? settings : undefined;
}

/** Repeatable option values. */
export function repeatable(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function printExtensionPreview(preview: AdminExtensionInstallPreview): void {
  log.info("Inspected extension review (may fetch and stage repositories):");
  // Complete validated projection, with JSON-escaped manifest text for the terminal.
  log.info(JSON.stringify(preview, null, 2));
  for (const service of preview.services) {
    log.info(
      `Service ${service.id}${service.optional ? " (optional)" : ""}: grants ${service.grants.map((grant) => grant.id).join(", ") || "none"}; host ports ${service.hostPorts.map((port) => `${port.host}/${port.protocol}/${port.bindAddress}`).join(", ") || "none"}`,
    );
  }
  const required = preview.settings.filter((setting) => setting.required && !setting.hasValue);
  log.info(
    `Required settings: ${required.map((setting) => setting.key).join(", ") || "none"}${required.length > 0 ? " (pass each with --set <key>=<value> or --set-file <key>=<path>)" : ""}`,
  );
  if (preview.changes) {
    const added = preview.changes.grants.filter((entry) => entry.added.length > 0);
    log.info(
      `Changes against the installed version: ${
        [
          ...added.map((entry) => `grants for ${entry.serviceId}: ${entry.added.join(", ")}`),
          ...(preview.changes.addedHostPorts.length > 0
            ? [`host ports: ${preview.changes.addedHostPorts.join(", ")}`]
            : []),
          ...(preview.changes.addedRequiredSettings.length > 0
            ? [`required settings: ${preview.changes.addedRequiredSettings.join(", ")}`]
            : []),
          ...(preview.changes.addedIntegrations.length > 0
            ? [`integrations: ${preview.changes.addedIntegrations.join(", ")}`]
            : []),
          ...(preview.changes.addedCode.backend ? ["code that runs in the API"] : []),
          ...(preview.changes.addedCode.web ? ["code that runs in the browser"] : []),
          ...(preview.changes.trustChange
            ? [`trust: ${preview.changes.trustChange.from} to ${preview.changes.trustChange.to}`]
            : []),
        ].join("; ") || "nothing new to approve"
      }`,
    );
  }
  for (const warning of preview.warnings) log.info(`Warning: ${warning}`);
  for (const problem of preview.problems) log.info(`Problem: ${problem}`);
  log.info(
    preview.confirmation === null
      ? "Confirmation: none, because of the problems above."
      : `Confirmation: ${preview.confirmation}`,
  );
  log.info(
    "Inspect all fields before install/update, then deliberately supply --confirmation <fingerprint>. A changed snapshot requires a new review. Acceptance is queued; check Admin → Activity for completion.",
  );
}
