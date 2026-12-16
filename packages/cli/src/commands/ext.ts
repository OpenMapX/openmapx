import { createInterface } from "node:readline/promises";
import { ApiClientError } from "@openmapx/core";
import {
  listAdminExtensionCatalog,
  listAdminInstalledExtensions,
  listAdminRetainedExtensions,
  retryAdminActivityJobRecovery,
  setAdminExtensionPrereleases,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type { AdminExtensionPreviewRequest } from "@openmapx/core/api-contracts";
import type { Command } from "commander";
import { type AdminSessionOptions, withAdminSessionOptions } from "../lib/admin-session";
import {
  collectSettings,
  createExtensionAdminClient,
  EXTENSION_READ_TIMEOUT_MS,
  printExtensionPreview,
  queuedJobId,
  readSettingFromStandardInput,
  refuseSecretsOnCommandLine,
  repeatable,
  requireReviewedConfirmation,
  runExtensionAction,
  runHostExtensionAction,
  terminalText,
  validatedPreview,
} from "../lib/extension-admin";
import {
  changeHostExtension,
  HostExtensionError,
  installHostExtension,
  previewHostExtension,
  updateHostExtension,
} from "../lib/extension-host";
import { refuseInAgent } from "../lib/host-only";
import { log, table } from "../lib/output";
import { createPreExtensionUpdateBackup } from "./backup";
import { disableExtensionOffline } from "./extensions-offline";

type SettingsOptions = { set?: string[]; setFile?: string[] };

const SET_HELP = "A setting of the extension; not for a secret one (repeatable)";
const SET_FILE_HELP =
  "A setting read from a file, which a secret one needs; - reads standard input; exactly one trailing newline is removed (repeatable)";

function selector(idOrUrl: string): AdminExtensionPreviewRequest {
  return /^https?:\/\//.test(idOrUrl) ? { manifestUrl: idOrUrl } : { id: idOrUrl };
}

/** Of a failed host operation, only the transport's operator-facing refusal is printed. */
const hostRefusal = (error: unknown) =>
  error instanceof HostExtensionError ? error.message : null;

/**
 * Reads the settings, takes a fresh review of `target` and checks the
 * reviewed confirmation against it and that no secret came with `--set`,
 * all before any setting is sent. The review is a check, never consent.
 */
async function reviewedChange(
  target: AdminExtensionPreviewRequest,
  opts: SettingsOptions & { confirmation: string },
) {
  const collected = collectSettings(opts.set, opts.setFile);
  if (collected.fromStandardInput) await readSettingFromStandardInput(collected);
  const preview = validatedPreview(await previewHostExtension(target));
  const confirmation = requireReviewedConfirmation(preview, opts.confirmation);
  refuseSecretsOnCommandLine(preview, collected);
  const { settings } = collected;
  return { confirmation, ...(settings ? { settings } : {}) };
}

function printQueuedJob(action: string, jobId: string): void {
  log.ok(`${action} queued (job ${jobId}).`);
  log.info("The job still has to finish. Follow it under Admin → Activity.");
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

/** Queues an enable, disable, removal or data removal on the host and says so. */
async function changeOnHost(
  request: Parameters<typeof changeHostExtension>[0],
  action: string,
): Promise<void> {
  printQueuedJob(action, queuedJobId(await changeHostExtension(request)));
}

/** The state column of `extensions list`. */
function stateOf(extension: {
  enabled: boolean;
  disabledReason: string | null;
  advisoryKey?: string | null;
}): string {
  if (extension.enabled)
    return extension.advisoryKey === null || extension.advisoryKey === undefined
      ? "enabled"
      : "enabled (advisory)";
  if (extension.disabledReason === "incompatible") return "disabled (incompatible)";
  return extension.advisoryKey ? "disabled (advisory)" : "disabled";
}

export function registerExtCommands(program: Command): void {
  const ext = program
    .command("extensions")
    .alias("ext")
    .description("Browse and manage extensions (the unified store: integrations + services)");

  // Enable, disable, remove and purge run on the host, through its own
  // transport: no administrator session, API origin or HTTP request is involved.
  ext
    .command("disable <id>")
    .description(
      "Queue disabling an installed extension on this host: its integrations are left out and its services stop",
    )
    .option(
      "--offline",
      "Disable through PostgreSQL and stop the extension's services without the API. Restart the API afterward",
    )
    .action(async (id: string, opts: { offline?: boolean }) => {
      refuseInAgent("ext disable");
      if (opts.offline) {
        process.exitCode = await disableExtensionOffline(id);
        return;
      }
      await runHostExtensionAction(
        () => changeOnHost({ action: "disable", target: { id } }, "Disable"),
        hostRefusal,
      );
    });

  ext
    .command("enable <id>")
    .description("Queue enabling an installed extension on this host")
    .action(async (id: string) => {
      refuseInAgent("ext enable");
      await runHostExtensionAction(
        () => changeOnHost({ action: "enable", target: { id } }, "Enable"),
        hostRefusal,
      );
    });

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

  // Review, install and update run on the host, through its own transport:
  // no administrator session, API origin or HTTP request is involved.
  ext
    .command("preview <idOrUrl>")
    .description(
      "Review the current extension snapshot on this host: grants, host ports, required settings, changes and the confirmation fingerprint",
    )
    .action(async (idOrUrl: string) => {
      refuseInAgent("ext preview");
      await runHostExtensionAction(async () => {
        printExtensionPreview(validatedPreview(await previewHostExtension(selector(idOrUrl))));
      }, hostRefusal);
    });

  ext
    .command("install <idOrUrl>")
    .description(
      "Check a fresh review against --confirmation, then queue an extension install by catalog id or extension.json URL",
    )
    .requiredOption(
      "--confirmation <fingerprint>",
      "The confirmation of the review you inspected with ext preview",
    )
    .option("--set <key=value>", SET_HELP, repeatable)
    .option("--set-file <key=path>", SET_FILE_HELP, repeatable)
    .action(async (idOrUrl: string, opts: SettingsOptions & { confirmation: string }) => {
      refuseInAgent("ext install");
      await runHostExtensionAction(async () => {
        const target = selector(idOrUrl);
        const reviewed = await reviewedChange(target, opts);
        const jobId = queuedJobId(await installHostExtension({ ...target, ...reviewed }));
        printQueuedJob("Install", jobId);
      }, hostRefusal);
    });

  ext
    .command("update <id>")
    .description(
      "Check a fresh review of the same id against --confirmation, back up the database and the extension's volumes on this host, then queue the installed extension's update to the catalog's current version",
    )
    .requiredOption(
      "--confirmation <fingerprint>",
      "The confirmation of the review you inspected with ext preview <id>",
    )
    .option("--set <key=value>", SET_HELP, repeatable)
    .option("--set-file <key=path>", SET_FILE_HELP, repeatable)
    .action(async (id: string, opts: SettingsOptions & { confirmation: string }) => {
      refuseInAgent("ext update");
      await runHostExtensionAction(async () => {
        const reviewed = await reviewedChange({ id }, opts);
        // The update's safety net, before it is asked for: a failed backup
        // leaves the installed version untouched.
        let backup: string;
        try {
          backup = (await createPreExtensionUpdateBackup(id)).name;
        } catch (error) {
          // The cause is this host's own: a busy store, an open update, no room.
          const cause = terminalText(error instanceof Error ? error.message : String(error));
          throw new HostExtensionError(
            `The backup before the update failed, so the update was not asked for. Nothing was changed. ${cause}`,
          );
        }
        log.ok(`Created the backup ${backup} before the update.`);
        const jobId = queuedJobId(await updateHostExtension({ id, ...reviewed }));
        printQueuedJob("Update", jobId);
      }, hostRefusal);
    });

  ext
    .command("remove <id>")
    .description(
      "Uninstall an extension on this host: its containers always go; --keep-data keeps its data for a later install, --remove-data deletes it",
    )
    .option("--keep-data", "Keep volumes, settings, credentials, database schemas and roles")
    .option(
      "--remove-data",
      "Delete its volumes, settings, generated secrets, database roles and schemas; cannot be undone",
    )
    .option("--yes", "Confirm --remove-data without the interactive prompt")
    .action(
      async (id: string, opts: { keepData?: boolean; removeData?: boolean; yes?: boolean }) => {
        refuseInAgent("ext remove");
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
        await runHostExtensionAction(
          () => changeOnHost({ action: "remove", target: { id, data } }, "Remove"),
          hostRefusal,
        );
      },
    );

  ext
    .command("purge <id>")
    .description(
      "Delete on this host the data an uninstalled extension left behind (volumes, settings, generated secrets, database roles and schemas); cannot be undone",
    )
    .option("--yes", "Confirm without the interactive prompt")
    .action(async (id: string, opts: { yes?: boolean }) => {
      refuseInAgent("ext purge");
      if (!(await confirmDeletion(`Delete the kept data of ${id}?`, opts.yes))) {
        process.exitCode = 1;
        return;
      }
      await runHostExtensionAction(
        () => changeOnHost({ action: "purge", target: { id } }, "Data removal"),
        hostRefusal,
      );
    });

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
