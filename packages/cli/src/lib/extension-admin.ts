import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { ApiClientError, createApiClient, isApiRequestAbortedError } from "@openmapx/core";
import type { AdminExtensionInstallPreview } from "@openmapx/core/api-admin-sdk";
import { EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH } from "@openmapx/core/api-contracts";
import { AdminSessionError, type AdminSessionOptions, adminSessionRequest } from "./admin-session";
import { log } from "./output";

export const EXTENSION_READ_TIMEOUT_MS = 30_000;
export const EXTENSION_RESOLUTION_TIMEOUT_MS = 180_000;
const MAX_RATE_LIMIT_WAIT_SECONDS = 60;
const retriedAfterRateLimit = new WeakSet<object>();

/**
 * Honours a 429 `Retry-After` once for extension lifecycle mutations, capped
 * at 60 seconds, then retries once. Without a valid wait, or if the retry also
 * fails, rethrows so the caller reports it safely.
 */
export async function retryLifecycleOnRateLimit<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      !(error instanceof ApiClientError) ||
      error.status !== 429 ||
      error.retryAfterSeconds === null ||
      error.retryAfterSeconds < 0
    )
      throw error;
    const waitSeconds = Math.min(error.retryAfterSeconds, MAX_RATE_LIMIT_WAIT_SECONDS);
    log.info(`Rate limited; waiting ${waitSeconds}s before retrying once...`);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, waitSeconds * 1_000);
    });
    try {
      return await call();
    } catch (retryError) {
      if (typeof retryError === "object" && retryError !== null)
        retriedAfterRateLimit.add(retryError);
      throw retryError;
    }
  }
}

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
    const retryNote =
      typeof error === "object" && error !== null && retriedAfterRateLimit.has(error)
        ? "One automatic retry was made."
        : "No automatic retry was made.";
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
        `Extension request ended without a confirmed result. Work may still be running; this does not cancel a host job. Check Admin → Activity before deliberately retrying. ${retryNote}`,
      );
    } else if (error instanceof ApiClientError) {
      const coded = [400, 404, 409].includes(error.status) ? codedRefusal(error.payload) : null;
      const refusal = error.status === 400 ? settingRefusal(error.payload) : null;
      log.err(
        error.status === 429
          ? `HTTP 429: Extension request rate limited. Respect Retry-After${error.retryAfterSeconds === null ? "" : ` (${error.retryAfterSeconds}s)`}; review before a deliberate retry. ${retryNote}`
          : coded
            ? `HTTP ${error.status} ${coded}`
            : refusal
              ? `HTTP 400: ${refusal}`
              : `HTTP ${error.status}: Extension request rejected. Check administrator access, extension policy and the requested action.`,
      );
    } else {
      log.err(
        `Extension request failed without a validated result. Check API availability and Admin → Activity before deliberately retrying. ${retryNote}`,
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
 * The most a `--set-file` file may hold: the longest value the API accepts,
 * 16,384 characters, at four bytes each.
 */
export const SETTING_FILE_MAX_BYTES = 4 * EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH;

/** The settings given on the command line and in files, by key. */
export interface CollectedSettings {
  settings: Record<string, string> | undefined;
  /** The keys given with `--set`, whose value is in the process list and shell history. */
  onCommandLine: readonly string[];
  /** The key `--set-file <key>=-` reads from standard input, still to be read. */
  fromStandardInput?: string;
}

const withoutTrailingNewline = (text: string) => text.replace(/\r?\n$/, "");

/** Reads the value `--set-file <key>=-` names from standard input, bounded like a file. */
export async function readSettingFromStandardInput(collected: CollectedSettings): Promise<void> {
  const key = collected.fromStandardInput;
  if (!key) return;
  // On a terminal the read would otherwise wait without a word; stderr keeps
  // standard output for the command's result.
  if (process.stdin.isTTY) console.error(`Reading ${key} from standard input; end it with Ctrl-D.`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > SETTING_FILE_MAX_BYTES)
      throw new SettingsInputError(
        `Standard input for --set-file ${key} is larger than ${SETTING_FILE_MAX_BYTES} bytes`,
      );
    chunks.push(bytes);
  }
  collected.settings = {
    ...collected.settings,
    [key]: withoutTrailingNewline(Buffer.concat(chunks).toString("utf8")),
  };
  delete collected.fromStandardInput;
}

/**
 * Checks and reads the file through one descriptor, so the checks hold for
 * the bytes read even when the path is replaced in between.
 */
function readSettingFile(key: string, path: string): string {
  const unreadable = () => new SettingsInputError(`The file for --set-file ${key} cannot be read`);
  const tooLarge = () =>
    new SettingsInputError(
      `The file for --set-file ${key} is larger than ${SETTING_FILE_MAX_BYTES} bytes`,
    );
  let descriptor: number;
  try {
    // Non-blocking, so that opening a FIFO does not wait for a writer before
    // the check below refuses it.
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw unreadable();
  }
  try {
    let stats: ReturnType<typeof fstatSync>;
    try {
      stats = fstatSync(descriptor);
    } catch {
      throw unreadable();
    }
    if (!stats.isFile())
      throw new SettingsInputError(`The file for --set-file ${key} is not a regular file`);
    if (stats.size > SETTING_FILE_MAX_BYTES) throw tooLarge();
    // The file can still grow after the check: one byte past the limit is
    // read at most, which is enough to refuse it.
    const buffer = Buffer.alloc(SETTING_FILE_MAX_BYTES + 1);
    let length = 0;
    try {
      while (length < buffer.length) {
        const read = readSync(descriptor, buffer, length, buffer.length - length, null);
        if (read === 0) break;
        length += read;
      }
    } catch {
      throw unreadable();
    }
    if (length > SETTING_FILE_MAX_BYTES) throw tooLarge();
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The settings given as `--set key=value` and `--set-file key=path`, by key.
 * `--set-file key=-` names standard input, which one setting at most can use
 * and `readSettingFromStandardInput` reads. A file's content is used as it
 * is, except that exactly one trailing newline (`\n` or `\r\n`) is removed.
 */
export function collectSettings(
  set: readonly string[] = [],
  setFile: readonly string[] = [],
): CollectedSettings {
  const settings: Record<string, string> = {};
  let fromStandardInput: string | undefined;
  const split = (pair: string, option: string) => {
    const separator = pair.indexOf("=");
    const key = pair.slice(0, separator);
    if (separator < 1) throw new SettingsInputError(`${option} takes <key>=<value>`);
    if (Object.hasOwn(settings, key) || key === fromStandardInput)
      throw new SettingsInputError(`Setting "${key}" is given more than once`);
    return { key, value: pair.slice(separator + 1) };
  };
  const onCommandLine: string[] = [];
  for (const pair of set) {
    const { key, value } = split(pair, "--set");
    settings[key] = value;
    onCommandLine.push(key);
  }
  for (const pair of setFile) {
    const { key, value: path } = split(pair, "--set-file");
    if (path !== "-") {
      settings[key] = withoutTrailingNewline(readSettingFile(key, path));
      continue;
    }
    if (fromStandardInput !== undefined)
      throw new SettingsInputError("Only one --set-file can read standard input");
    fromStandardInput = key;
  }
  return {
    settings: Object.keys(settings).length > 0 ? settings : undefined,
    onCommandLine,
    ...(fromStandardInput === undefined ? {} : { fromStandardInput }),
  };
}

/**
 * Refuses a secret setting given with `--set`, before anything is written:
 * the review says which settings are secret.
 */
export function refuseSecretsOnCommandLine(
  preview: AdminExtensionInstallPreview,
  collected: CollectedSettings,
): void {
  const secret = new Set(
    preview.settings.filter((setting) => setting.secret).map((setting) => setting.key),
  );
  const key = collected.onCommandLine.find((candidate) => secret.has(candidate));
  if (key)
    throw new SettingsInputError(
      `Setting "${key}" is secret; pass it with --set-file ${key}=<path>, or --set-file ${key}=- to read it from standard input, so it stays out of the process list and shell history`,
    );
}

const SETTING_KEY = /^[a-z][A-Za-z0-9]{0,63}$/;
const SAFE_SETTING_REFUSALS = [
  /^may hold at most \d+ characters$/,
  /^has no value$/,
  /^is generated by the platform and cannot be set$/,
];

/**
 * What a 400 answer says about the settings, rebuilt from validated keys and
 * fixed wording, so no other text of the answer reaches the terminal; null
 * when it is about something else.
 */
function settingRefusal(payload: unknown): string | null {
  const reason = (payload as { error?: unknown } | null)?.error;
  if (typeof reason !== "string") return null;
  const missing = /^Required settings are missing: (.+)$/.exec(reason)?.[1]?.split(", ");
  if (missing?.every((key) => SETTING_KEY.test(key)))
    return `Required settings are missing: ${missing.join(", ")}`;
  const unknown = /^Extension "[^"]*" has no setting "([^"]+)"$/.exec(reason)?.[1];
  if (unknown && SETTING_KEY.test(unknown)) return `The extension has no setting "${unknown}"`;
  const refused = /^Setting "([^"]+)":? ?(.*)$/.exec(reason);
  if (refused?.[1] && SETTING_KEY.test(refused[1])) {
    const detail = refused[2] ?? "";
    return SAFE_SETTING_REFUSALS.some((pattern) => pattern.test(detail))
      ? `Setting "${refused[1]}" ${detail}`
      : `Setting "${refused[1]}" was refused`;
  }
  return null;
}

/**
 * The refusals the platform names with a code: its reason is written for an
 * administrator (the extension's id and names, the rules a repository or
 * archive breaks, the field a setting goes to), so it is shown, JSON-escaped
 * like the review, so no control character reaches the terminal.
 */
const NAMED_REFUSALS = new Set([
  "EXTENSION_ID_RESERVED",
  "EXTENSION_PLATFORM_UNSUPPORTED",
  "EXTENSION_REVOKED",
  "EXTENSION_REVOCATION_UNVERIFIED",
  "EXTENSION_MANIFEST_INVALID",
  "EXTENSION_NAME_OWNED",
  "EXTENSION_REPOSITORY_REJECTED",
  "EXTENSION_INTEGRATION_REJECTED",
  "EXTENSION_REFUSED",
  "EXTENSION_REVIEW_PROBLEMS",
  "EXTENSION_REVIEW_STALE",
  "INVALID_EXTENSION_SETTING",
  "EXTENSION_NOT_INSTALLED",
  "EXTENSION_ALREADY_ENABLED",
  "EXTENSION_ALREADY_DISABLED",
  "EXTENSION_RECOVERY_PENDING",
  "EXTENSION_INSTALLED",
  "EXTENSION_JOB_ACTIVE",
  "EXTENSION_NOT_RETAINED",
  "EXTENSION_CATALOG_UNAVAILABLE",
  "EXTENSION_ADVISORY_UNACKNOWLEDGED",
  "EXTENSION_ERASURES_PENDING",
]);

function codedRefusal(payload: unknown): string | null {
  const { code, error } = (payload ?? {}) as { code?: unknown; error?: unknown };
  if (typeof code !== "string" || !NAMED_REFUSALS.has(code) || typeof error !== "string")
    return null;
  return `${code}: ${JSON.stringify(error)}`;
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
  for (const integration of preview.integrations) {
    if (integration.backend) {
      log.info(
        `Integration ${integration.id} runs code in the API process with full access to this instance, its database, its credentials and its users' data.`,
      );
    }
    if (integration.web) {
      log.info(
        `Integration ${integration.id} runs code in every visitor's browser (and the mobile app's web view) with the page's full access to the visitor's session, account and data.`,
      );
    }
  }
  if (preview.code.backend && !preview.integrations.some((integration) => integration.backend)) {
    log.info(
      "Code in this extension runs in the API process with full access to this instance, its database, its credentials and its users' data.",
    );
  }
  if (preview.code.web && !preview.integrations.some((integration) => integration.web)) {
    log.info(
      "Code in this extension runs in every visitor's browser (and the mobile app's web view) with the page's full access to the visitor's session, account and data.",
    );
  }
  if (preview.sourceTrust === "community") {
    log.info(`Nobody at OpenMapX has reviewed ${preview.extension.name}.`);
  }
  const required = preview.settings.filter((setting) => setting.required && !setting.hasValue);
  log.info(
    `Required settings: ${required.map((setting) => setting.key).join(", ") || "none"}${required.length > 0 ? " (pass each with --set <key>=<value>, a secret one with --set-file <key>=<path>)" : ""}`,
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
