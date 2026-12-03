import { createInterface } from "node:readline/promises";
import { ApiClientError } from "@openmapx/core";
import {
  disableAdminExtension,
  enableAdminExtension,
  installAdminExtension,
  listAdminExtensionCatalog,
  listAdminInstalledExtensions,
  listAdminRetainedExtensions,
  previewAdminExtensionInstall,
  purgeAdminExtension,
  removeAdminExtension,
  retryAdminActivityJobRecovery,
  setAdminExtensionPrereleases,
  unwrapAdminResponse,
  updateAdminExtension,
} from "@openmapx/core/api-admin-sdk";
import { ADVISORY_KEY_PATTERN } from "@openmapx/core/api-contracts";
import type { Command } from "commander";
import { type AdminSessionOptions, withAdminSessionOptions } from "../lib/admin-session";
import {
  collectSettings,
  createExtensionAdminClient,
  EXTENSION_READ_TIMEOUT_MS,
  EXTENSION_RESOLUTION_TIMEOUT_MS,
  printExtensionPreview,
  readSettingFromStandardInput,
  refuseSecretsOnCommandLine,
  repeatable,
  requireReviewedConfirmation,
  retryLifecycleOnRateLimit,
  runExtensionAction,
} from "../lib/extension-admin";
import { log, table } from "../lib/output";
import { disableExtensionOffline } from "./extensions-offline";

type SettingsOptions = { set?: string[]; setFile?: string[] };

const SET_HELP = "A setting of the extension; not for a secret one (repeatable)";
const SET_FILE_HELP =
  "A setting read from a file, which a secret one needs; - reads standard input; exactly one trailing newline is removed (repeatable)";

function selector(idOrUrl: string) {
  return /^https?:\/\//.test(idOrUrl) ? { manifestUrl: idOrUrl } : { id: idOrUrl };
}

/**
 * Disables an extension through the API, as the administrator session in
 * `session`; returns the exit code. The job leaves the extension's
 * integrations out and stops its services.
 */
export async function disableExtensionOnline(
  id: string,
  session?: Partial<AdminSessionOptions>,
): Promise<number> {
  if (!session?.sessionFile) {
    log.err(
      "Pass --session-file to disable the extension through the API, or --offline to disable it without the API.",
    );
    return 1;
  }
  const sessionOptions = { ...session, sessionFile: session.sessionFile };
  let jobId: string | undefined;
  await runExtensionAction(async () => {
    const client = createExtensionAdminClient(sessionOptions);
    jobId = (
      await retryLifecycleOnRateLimit(async () =>
        unwrapAdminResponse(
          await disableAdminExtension(id, undefined, {
            client,
            timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS,
          }),
        ),
      )
    ).jobId;
  });
  if (jobId === undefined) return 1;
  printQueuedJob("Disable", jobId);
  return 0;
}

function printQueuedJob(action: string, jobId: string): void {
  log.ok(`${action} queued (job ${jobId}).`);
  log.info("The job still has to finish. Follow it under Admin → Activity.");
}

/**
 * The validated parts of a refusal's payload a command words itself: the
 * advisory an enable must acknowledge, or the erasures a keep-data uninstall
 * waits for. Anything else is left to `runExtensionAction`.
 */
function conflictPayload(error: unknown): {
  advisory?: { key: string; reason: string; maxVersion: string | null };
  pendingErasures?: number;
} {
  if (!(error instanceof ApiClientError) || error.status !== 409) return {};
  const payload = (error.payload ?? {}) as {
    advisory?: { key?: unknown; reason?: unknown; maxVersion?: unknown };
    pendingErasures?: unknown;
  };
  const advisory = payload.advisory;
  if (
    advisory &&
    typeof advisory.key === "string" &&
    ADVISORY_KEY_PATTERN.test(advisory.key) &&
    typeof advisory.reason === "string" &&
    (advisory.maxVersion === null || typeof advisory.maxVersion === "string")
  )
    return {
      advisory: { key: advisory.key, reason: advisory.reason, maxVersion: advisory.maxVersion },
    };
  if (
    typeof payload.pendingErasures === "number" &&
    Number.isInteger(payload.pendingErasures) &&
    payload.pendingErasures > 0
  )
    return { pendingErasures: payload.pendingErasures };
  return {};
}

/** The versions an advisory covers, in the platform's words. */
function advisoryBound(maxVersion: string | null): string {
  return maxVersion === null
    ? " Affects every version."
    : ` Affects version ${maxVersion} and earlier; update to a later version.`;
}

/**
 * A data deletion goes ahead with --yes, or after a "yes" typed at a
 * terminal. Without a terminal nobody can answer, so it is refused with the
 * flag that confirms it.
 */
async function confirmDeletion(question: string, yes: boolean | undefined): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    log.err("This deletes data and cannot be undone. Re-run with --yes to confirm.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

/** The state column of `extensions list`. */
function stateOf(extension: {
  enabled: boolean;
  disabledReason: string | null;
  advisoryKey?: string | null;
  advisoryAcknowledged?: boolean;
}): string {
  if (extension.enabled) {
    if (extension.advisoryKey !== null && extension.advisoryKey !== undefined) {
      return extension.advisoryAcknowledged
        ? "enabled (advisory acknowledged)"
        : "enabled (advisory)";
    }
    return "enabled";
  }
  if (extension.disabledReason === "advisory") return "disabled (advisory)";
  if (extension.disabledReason === "incompatible") return "disabled (incompatible)";
  return "disabled";
}

export function registerExtCommands(program: Command): void {
  const ext = program
    .command("extensions")
    .alias("ext")
    .description("Browse and manage extensions (the unified store: integrations + services)");

  ext
    .command("disable <id>")
    .description(
      "Disable an installed extension so the API leaves its integrations out at the next start",
    )
    .option(
      "--offline",
      "Write the database directly, without the API (host only); restart the api service afterwards",
    )
    // The session options of the other actions, optional here: --offline needs none.
    .option(
      "--session-file <path>",
      "Operator-provided mode-0600 Better Auth session-cookie file (not with --offline)",
    )
    .option("--api-origin <origin>", "HTTPS API origin (default: https://DOMAIN)")
    .option("--allow-loopback-http", "Allow HTTP only to a loopback origin for development")
    .action(async (id: string, opts: Partial<AdminSessionOptions> & { offline?: boolean }) => {
      const { offline, ...session } = opts;
      process.exitCode = offline
        ? await disableExtensionOffline(id)
        : await disableExtensionOnline(id, session);
    });

  withAdminSessionOptions(ext.command("enable <id>"))
    .description(
      "Queue enabling an installed extension; under a security advisory, only with --acknowledge-advisory",
    )
    .option(
      "--acknowledge-advisory <key>",
      "Enable despite the security advisory with this key, which a refused enable prints",
    )
    .action((id: string, opts: AdminSessionOptions & { acknowledgeAdvisory?: string }) =>
      runExtensionAction(async () => {
        const key = opts.acknowledgeAdvisory;
        if (key !== undefined && !ADVISORY_KEY_PATTERN.test(key)) {
          log.err(
            "An advisory key is 64 lower-case hexadecimal characters, as a refused enable prints it.",
          );
          process.exitCode = 1;
          return;
        }
        const client = createExtensionAdminClient(opts);
        let jobId: string;
        try {
          jobId = (
            await retryLifecycleOnRateLimit(async () =>
              unwrapAdminResponse(
                await enableAdminExtension(id, key ? { acknowledgeAdvisory: key } : undefined, {
                  client,
                  timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS,
                }),
              ),
            )
          ).jobId;
        } catch (error) {
          const { advisory } = conflictPayload(error);
          if (!advisory) throw error;
          log.err(
            `Security advisory: ${JSON.stringify(advisory.reason).slice(1, -1)}${advisoryBound(advisory.maxVersion)}`,
          );
          log.err(`Re-run with --acknowledge-advisory ${advisory.key} to enable it anyway.`);
          process.exitCode = 1;
          return;
        }
        printQueuedJob("Enable", jobId);
      }),
    );

  withAdminSessionOptions(ext.command("browse"))
    .description("List catalog extensions")
    .option("-q, --query <text>", "Filter by text")
    .option("--trust <tier>", "Filter by trust (verified|community)")
    .option("--type <kind>", "Filter by component type (service|integration)")
    .action((opts: AdminSessionOptions & { query?: string; trust?: string; type?: string }) =>
      runExtensionAction(async () => {
        const client = createExtensionAdminClient(opts);
        const { entries, revocationDataStale } = unwrapAdminResponse(
          await listAdminExtensionCatalog(
            { q: opts.query, trust: opts.trust, type: opts.type },
            { client, timeoutMs: EXTENSION_READ_TIMEOUT_MS },
          ),
        );
        if (revocationDataStale) {
          log.info(
            "Warning: revocation data is stale; advisories published recently may be missing.",
          );
        }
        if (entries.length === 0) return log.info("(catalog is empty)");
        console.log(
          table(
            [
              { key: "id", header: "ID" },
              { key: "name", header: "Name" },
              { key: "version", header: "Version" },
              { key: "trust", header: "Trust" },
              { key: "parts", header: "Components" },
              { key: "state", header: "State" },
            ],
            entries.map((e) => ({
              id: e.id,
              name: e.name,
              version:
                e.version === undefined
                  ? "Version unknown"
                  : e.prerelease
                    ? `${e.version} (pre-release)`
                    : e.version,
              trust: e.trust ?? "—",
              parts: `${e.components.services}s/${e.components.integrations}i`,
              state:
                e.status === "revoked"
                  ? "revoked"
                  : e.installed
                    ? e.hasUpdate
                      ? "update"
                      : "installed"
                    : "—",
            })),
          ),
        );
      }),
    );

  withAdminSessionOptions(ext.command("list"))
    .description("List installed extensions")
    .action((opts: AdminSessionOptions) =>
      runExtensionAction(async () => {
        const client = createExtensionAdminClient(opts);
        const { extensions } = unwrapAdminResponse(
          await listAdminInstalledExtensions({ client, timeoutMs: EXTENSION_READ_TIMEOUT_MS }),
        );
        if (extensions.length === 0) return log.info("(no extensions installed)");
        console.log(
          table(
            [
              { key: "id", header: "ID" },
              { key: "version", header: "Version" },
              { key: "trust", header: "Trust" },
              { key: "parts", header: "Components" },
              { key: "state", header: "State" },
              { key: "update", header: "Update" },
            ],
            extensions.map((e) => ({
              id: e.id,
              version: e.installedVersion,
              trust: e.sourceTrust,
              state: stateOf(e),
              parts: e.components.map((c) => `${c.kind[0]}:${c.componentId}`).join(", "),
              update:
                e.hasUpdate === null
                  ? "Update status unavailable"
                  : e.hasUpdate
                    ? `→ ${e.latestVersion ?? "Version unknown"}`
                    : "—",
            })),
          ),
        );
      }),
    );

  withAdminSessionOptions(ext.command("retained"))
    .description("List uninstalled extensions whose data was kept on this server")
    .action((opts: AdminSessionOptions) =>
      runExtensionAction(async () => {
        const client = createExtensionAdminClient(opts);
        const { retained } = unwrapAdminResponse(
          await listAdminRetainedExtensions({ client, timeoutMs: EXTENSION_READ_TIMEOUT_MS }),
        );
        if (retained.length === 0) return log.info("(no kept data from uninstalled extensions)");
        console.log(
          table(
            [{ key: "extensionId", header: "ID" }],
            retained.map((entry) => ({ extensionId: entry.extensionId })),
          ),
        );
      }),
    );

  withAdminSessionOptions(ext.command("preview <idOrUrl>"))
    .description(
      "Review the current extension snapshot: grants, host ports, required settings, changes and the confirmation fingerprint",
    )
    .action((idOrUrl: string, opts: AdminSessionOptions) =>
      runExtensionAction(async () => {
        const client = createExtensionAdminClient(opts);
        printExtensionPreview(
          unwrapAdminResponse(
            await previewAdminExtensionInstall(selector(idOrUrl), {
              client,
              timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS,
            }),
          ),
        );
      }),
    );

  withAdminSessionOptions(ext.command("install <idOrUrl>"))
    .description(
      "Check the review is still current, then queue an extension install by catalog id or extension.json URL",
    )
    .requiredOption(
      "--confirmation <fingerprint>",
      "The confirmation of the review you inspected with ext preview",
    )
    .option("--set <key=value>", SET_HELP, repeatable)
    .option("--set-file <key=path>", SET_FILE_HELP, repeatable)
    .action(
      (idOrUrl: string, opts: AdminSessionOptions & SettingsOptions & { confirmation: string }) =>
        runExtensionAction(async () => {
          const collected = collectSettings(opts.set, opts.setFile);
          const client = createExtensionAdminClient(opts);
          const options = { client, timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS };
          if (collected.fromStandardInput) await readSettingFromStandardInput(collected);
          const { settings } = collected;
          const target = selector(idOrUrl);
          const preview = unwrapAdminResponse(await previewAdminExtensionInstall(target, options));
          const confirmation = requireReviewedConfirmation(preview, opts.confirmation);
          refuseSecretsOnCommandLine(preview, collected);
          const { jobId } = await retryLifecycleOnRateLimit(async () =>
            unwrapAdminResponse(
              await installAdminExtension(
                { ...target, confirmation, ...(settings ? { settings } : {}) },
                options,
              ),
            ),
          );
          printQueuedJob("Install", jobId);
        }),
    );

  withAdminSessionOptions(ext.command("update <id>"))
    .description(
      "Queue an installed extension update to the catalog's current version; one that asks for anything new needs --confirmation of a fresh review",
    )
    .option(
      "--confirmation <fingerprint>",
      "The confirmation of the review you inspected with ext preview",
    )
    .option("--set <key=value>", SET_HELP, repeatable)
    .option("--set-file <key=path>", SET_FILE_HELP, repeatable)
    .action((id: string, opts: AdminSessionOptions & SettingsOptions & { confirmation?: string }) =>
      runExtensionAction(async () => {
        const collected = collectSettings(opts.set, opts.setFile);
        const client = createExtensionAdminClient(opts);
        const options = { client, timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS };
        if (collected.fromStandardInput) await readSettingFromStandardInput(collected);
        const { settings } = collected;
        // Without a confirmation, the job compares the update with what is
        // approved and refuses one that asks for anything new; the review is
        // still read when --set is given, to know which settings are secret.
        const preview =
          opts.confirmation !== undefined || collected.onCommandLine.length > 0
            ? unwrapAdminResponse(await previewAdminExtensionInstall({ id }, options))
            : undefined;
        const confirmation =
          opts.confirmation === undefined || !preview
            ? undefined
            : requireReviewedConfirmation(preview, opts.confirmation);
        if (preview) refuseSecretsOnCommandLine(preview, collected);
        const body = {
          ...(confirmation ? { confirmation } : {}),
          ...(settings ? { settings } : {}),
        };
        const { jobId } = await retryLifecycleOnRateLimit(async () =>
          unwrapAdminResponse(
            await updateAdminExtension(
              id,
              Object.keys(body).length > 0 ? body : undefined,
              options,
            ),
          ),
        );
        printQueuedJob("Update", jobId);
      }),
    );

  withAdminSessionOptions(ext.command("remove <id>"))
    .description(
      "Uninstall an extension: its containers always go; --keep-data keeps its data for a later install, --remove-data deletes it",
    )
    .option("--keep-data", "Keep volumes, settings, credentials, database schemas and roles")
    .option(
      "--remove-data",
      "Delete its volumes, settings, generated secrets, database roles and schemas; cannot be undone",
    )
    .option("--yes", "Confirm --remove-data without the interactive prompt")
    .action(
      (
        id: string,
        opts: AdminSessionOptions & { keepData?: boolean; removeData?: boolean; yes?: boolean },
      ) =>
        runExtensionAction(async () => {
          if (Boolean(opts.keepData) === Boolean(opts.removeData)) {
            log.err("Choose --keep-data or --remove-data.");
            process.exitCode = 1;
            return;
          }
          const data = opts.removeData ? "remove" : "keep";
          if (
            data === "remove" &&
            !(await confirmDeletion(`Uninstall ${id} and delete its data?`, opts.yes))
          ) {
            process.exitCode = 1;
            return;
          }
          const client = createExtensionAdminClient(opts);
          let jobId: string;
          try {
            jobId = (
              await retryLifecycleOnRateLimit(async () =>
                unwrapAdminResponse(
                  await removeAdminExtension(
                    id,
                    { data },
                    { client, timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS },
                  ),
                ),
              )
            ).jobId;
          } catch (error) {
            const { pendingErasures } = conflictPayload(error);
            if (pendingErasures === undefined) throw error;
            log.err(
              `${pendingErasures} erasure request(s) are pending; enable the extension so they can run, or use --remove-data.`,
            );
            process.exitCode = 1;
            return;
          }
          printQueuedJob("Remove", jobId);
        }),
    );

  withAdminSessionOptions(ext.command("purge <id>"))
    .description(
      "Delete the data an uninstalled extension left behind (volumes, settings, generated secrets, database roles and schemas); cannot be undone",
    )
    .option("--yes", "Confirm without the interactive prompt")
    .action((id: string, opts: AdminSessionOptions & { yes?: boolean }) =>
      runExtensionAction(async () => {
        if (!(await confirmDeletion(`Delete the kept data of ${id}?`, opts.yes))) {
          process.exitCode = 1;
          return;
        }
        const client = createExtensionAdminClient(opts);
        const { jobId } = await retryLifecycleOnRateLimit(async () =>
          unwrapAdminResponse(
            await purgeAdminExtension(id, undefined, {
              client,
              timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS,
            }),
          ),
        );
        printQueuedJob("Data removal", jobId);
      }),
    );

  withAdminSessionOptions(ext.command("prereleases <id> <choice>"))
    .description("Offer an extension's pre-releases in the store (on) or not (off)")
    .action((id: string, choice: string, opts: AdminSessionOptions) =>
      runExtensionAction(async () => {
        if (choice !== "on" && choice !== "off") {
          log.err("Choose on or off.");
          process.exitCode = 1;
          return;
        }
        const client = createExtensionAdminClient(opts);
        unwrapAdminResponse(
          await setAdminExtensionPrereleases(
            id,
            { show: choice === "on" },
            { client, timeoutMs: EXTENSION_READ_TIMEOUT_MS },
          ),
        );
        log.ok(
          choice === "on"
            ? `The store offers the pre-releases of ${id}.`
            : `The store no longer offers the pre-releases of ${id}.`,
        );
      }),
    );

  withAdminSessionOptions(ext.command("recover <jobId>"))
    .description(
      "Retry the rollback of an extension job that is pending recovery, once what blocked it is resolved",
    )
    .action((jobId: string, opts: AdminSessionOptions) =>
      runExtensionAction(async () => {
        if (!JOB_ID.test(jobId)) {
          log.err("A job id is a UUID, as Admin → Activity shows it.");
          process.exitCode = 1;
          return;
        }
        const client = createExtensionAdminClient(opts);
        try {
          unwrapAdminResponse(
            await retryAdminActivityJobRecovery(jobId, {
              client,
              timeoutMs: EXTENSION_READ_TIMEOUT_MS,
            }),
          );
        } catch (error) {
          const refusal =
            error instanceof ApiClientError ? RECOVERY_REFUSALS[error.status] : undefined;
          if (!refusal) throw error;
          log.err(refusal(jobId));
          process.exitCode = 1;
          return;
        }
        log.ok(
          `The rollback of job ${jobId} is tried again within a minute. Follow it in Admin → Activity.`,
        );
      }),
    );
}

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fixed words for the refusals the retry route answers; no server text reaches the terminal. */
const RECOVERY_REFUSALS: Record<number, (jobId: string) => string> = {
  404: (jobId) => `There is no job ${jobId}.`,
  409: (jobId) =>
    `Job ${jobId} is not waiting to finish its rollback, or a run of it is in progress right now. Check Admin → Activity.`,
};
