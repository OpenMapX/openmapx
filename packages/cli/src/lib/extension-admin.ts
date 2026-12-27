import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { getSystemErrorMap } from "node:util";
import { ApiClientError, createApiClient, isApiRequestAbortedError } from "@openmapx/core";
import type { AdminExtensionInstallPreview } from "@openmapx/core/api-contracts";
import {
  adminExtensionInstallPreviewSchema,
  EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH,
} from "@openmapx/core/api-contracts";
import { z } from "zod";
import { AdminSessionError, type AdminSessionOptions, adminSessionRequest } from "./admin-session";
import { log } from "./output";
import { launcherReach, resolveInvocationPath } from "./paths";

export const EXTENSION_READ_TIMEOUT_MS = 30_000;

/**
 * A client that acts as the operator's administrator session at the API
 * origin. Each action builds its own after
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

/** No extension request is ever retried by this CLI. */
const NO_AUTOMATIC_RETRY = "No automatic retry was made.";

/** Only fixed local messages and validated status/retry metadata reach stderr. */
export async function runExtensionAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const retryNote = NO_AUTOMATIC_RETRY;
    if (error instanceof AdminSessionError) {
      log.err(error.message);
    } else if (isApiRequestAbortedError(error)) {
      log.err(
        `Extension request ended without a confirmed result. Work may still be running; this does not cancel a host job. Check Admin → Activity before deliberately retrying. ${retryNote}`,
      );
    } else if (error instanceof ApiClientError) {
      const coded = [400, 404, 409].includes(error.status) ? codedRefusal(error.payload) : null;
      log.err(
        error.status === 429
          ? `HTTP 429: Extension request rate limited. Respect Retry-After${error.retryAfterSeconds === null ? "" : ` (${error.retryAfterSeconds}s)`}; review before a deliberate retry. ${retryNote}`
          : coded
            ? `HTTP ${error.status} ${coded}`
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

/**
 * Runs a review, install, update, enable, disable, removal or data removal
 * on the host. Only this CLI's own fixed wording, and what `safeMessage`
 * vouches for, reaches stderr: never a raw error, a setting or other text
 * from the host.
 */
export async function runHostExtensionAction(
  action: () => Promise<void>,
  safeMessage: (error: unknown) => string | null,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    log.err(
      localRefusal(error) ??
        safeMessage(error) ??
        "The extension operation ended without a confirmed result. Check the installation and run openmapx ext recover <id> for an interrupted change.",
    );
    process.exitCode = 1;
  }
}

class ReviewRequired extends Error {
  constructor(readonly problems: readonly string[]) {
    super("review required");
  }
}

/** A setting refused before anything was changed. It names the setting, never its value. */
export class SettingsInputError extends Error {}

/** The words for a refusal this CLI made itself, before anything was changed; else null. */
function localRefusal(error: unknown): string | null {
  if (error instanceof ReviewRequired)
    return error.problems.length > 0
      ? `This extension cannot be installed here: ${error.problems.map(terminalText).join("; ")}`
      : "The confirmation is missing or no longer matches the current review. Run ext preview <idOrUrl>, inspect the complete current review, then deliberately supply --confirmation <fingerprint>. For an update, preview the same extension ID. Review again if the snapshot changed.";
  if (error instanceof SettingsInputError)
    return `${terminalText(error.message)}. Nothing was changed.`;
  return null;
}

class UnvalidatedAnswer extends Error {}

/** C0 and C1 controls, line and paragraph separators and invisible or direction-changing marks. */
const TERMINAL_UNSAFE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it replaces
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/**
 * Text an extension or its manifest wrote, made inert for a terminal: each
 * character that could move the cursor, change the display or reorder what
 * follows is shown as its `\uXXXX` escape instead.
 */
export function terminalText(text: string): string {
  return text.replace(
    TERMINAL_UNSAFE,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

const hostPreviewSchema = adminExtensionInstallPreviewSchema.extend({
  optionalServicesToStart: z.array(z.string()).optional(),
});
type HostPreview = z.infer<typeof hostPreviewSchema>;

/**
 * The host's review, only when it is the complete disclosure the contract
 * describes: nothing of an incomplete or unexpected one is printed or used.
 */
export function validatedPreview(answer: unknown): HostPreview {
  const parsed = hostPreviewSchema.safeParse(answer);
  if (!parsed.success) throw new UnvalidatedAnswer("The review is not a complete disclosure");
  return parsed.data;
}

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
 * the bytes read even when the path is replaced in between. No message names
 * the path: a secret given in its place by mistake would show.
 */
function readSettingFile(key: string, path: string): string {
  const unreadable = (error: unknown) => {
    const { errno, code } = error as NodeJS.ErrnoException;
    const reason = getSystemErrorMap().get(errno ?? 0)?.[1] ?? code ?? "unknown error";
    return new SettingsInputError(`The file for --set-file ${key} cannot be read: ${reason}`);
  };
  const tooLarge = () =>
    new SettingsInputError(
      `The file for --set-file ${key} is larger than ${SETTING_FILE_MAX_BYTES} bytes`,
    );
  let file: string;
  try {
    file = resolveInvocationPath(path);
  } catch {
    throw new SettingsInputError(
      `The launcher cannot reach the file for --set-file ${key}. ${launcherReach()}`,
    );
  }
  let descriptor: number;
  try {
    // Non-blocking, so that opening a FIFO does not wait for a writer before
    // the check below refuses it.
    descriptor = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw unreadable(error);
  }
  try {
    let stats: ReturnType<typeof fstatSync>;
    try {
      stats = fstatSync(descriptor);
    } catch (error) {
      throw unreadable(error);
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
    } catch (error) {
      throw unreadable(error);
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
  preview: { settings: ReadonlyArray<{ key: string; secret?: boolean | undefined }> },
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

/** Only catalogue availability has a named refusal in the remaining commands. */
function codedRefusal(payload: unknown): string | null {
  const { code, error } = (payload ?? {}) as { code?: unknown; error?: unknown };
  if (code !== "EXTENSION_CATALOG_UNAVAILABLE" || typeof error !== "string") return null;
  return `${code}: ${terminalText(JSON.stringify(error))}`;
}

/** Repeatable option values. */
export function repeatable(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function printExtensionPreview(preview: HostPreview): void {
  const t = terminalText;
  const list = (items: readonly string[]) => items.map(t).join(", ");
  log.info("Inspected extension review (may fetch and stage repositories):");
  // Complete validated projection: JSON escapes C0 controls in the manifest's
  // text; each line of it is also made inert for the rest. The only raw line
  // breaks are the ones that indent the projection.
  log.info(JSON.stringify(preview, null, 2).split("\n").map(t).join("\n"));
  if (preview.optionalServicesToStart)
    log.info(`Optional services to start: ${list(preview.optionalServicesToStart) || "none"}`);
  for (const service of preview.services) {
    log.info(
      `Service ${t(service.id)}${service.optional ? " (optional)" : ""}: grants ${list(service.grants.map((grant) => grant.id)) || "none"}; host ports ${list(service.hostPorts.map((port) => `${port.host}/${port.protocol}/${port.bindAddress}`)) || "none"}`,
    );
  }
  if (preview.integrations.some((item) => item.backend))
    log.info(
      "Updating an extension or its configuration invalidates remote approvals. Review the new destination and operations in Admin before resuming remote reads.",
    );
  for (const integration of preview.integrations) {
    if (integration.backend) {
      log.info(
        `Integration ${t(integration.id)} runs code in the API process with full access to this instance, its database, its credentials and its users' data.`,
      );
    }
    if (integration.web) {
      log.info(
        `Integration ${t(integration.id)} runs code in every visitor's browser (and the mobile app's web view) with the page's full access to the visitor's session, account and data.`,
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
    log.info(`Nobody at OpenMapX has reviewed ${t(preview.extension.name)}.`);
  }
  const required = preview.settings.filter((setting) => setting.required && !setting.hasValue);
  log.info(
    `Required settings: ${list(required.map((setting) => setting.key)) || "none"}${required.length > 0 ? " (pass each with --set <key>=<value>, a secret one with --set-file <key>=<path>)" : ""}`,
  );
  if (preview.changes) {
    const added = preview.changes.grants.filter((entry) => entry.added.length > 0);
    log.info(
      `Changes against the installed version: ${
        [
          ...added.map((entry) => `grants for ${t(entry.serviceId)}: ${list(entry.added)}`),
          ...(preview.changes.addedHostPorts.length > 0
            ? [`host ports: ${list(preview.changes.addedHostPorts)}`]
            : []),
          ...(preview.changes.addedRequiredSettings.length > 0
            ? [`required settings: ${list(preview.changes.addedRequiredSettings)}`]
            : []),
          ...(preview.changes.addedIntegrations.length > 0
            ? [`integrations: ${list(preview.changes.addedIntegrations)}`]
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
  for (const warning of preview.warnings) log.info(`Warning: ${t(warning)}`);
  for (const problem of preview.problems) log.info(`Problem: ${t(problem)}`);
  log.info(
    preview.confirmation === null
      ? "Confirmation: none, because of the problems above."
      : `Confirmation: ${preview.confirmation}`,
  );
  log.info(
    "Inspect all fields before install/update, then deliberately supply --confirmation <fingerprint>. A changed snapshot requires a new review.",
  );
}
