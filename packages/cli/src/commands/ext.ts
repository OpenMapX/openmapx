import { ApiClientError } from "@openmapx/core";
import {
  installAdminExtension,
  listAdminExtensionCatalog,
  listAdminInstalledExtensions,
  previewAdminExtensionInstall,
  removeAdminExtension,
  retryAdminActivityJobRecovery,
  unwrapAdminResponse,
  updateAdminExtension,
} from "@openmapx/core/api-admin-sdk";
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

/** Disables an extension through the API; returns the exit code. */
export async function disableExtensionOnline(_id: string): Promise<number> {
  log.err("Pass --offline to disable an extension without the API");
  return 1;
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
    .action(async (id: string, opts: { offline?: boolean }) => {
      process.exitCode = opts.offline
        ? await disableExtensionOffline(id)
        : await disableExtensionOnline(id);
    });

  withAdminSessionOptions(ext.command("browse"))
    .description("List catalog extensions")
    .option("-q, --query <text>", "Filter by text")
    .option("--trust <tier>", "Filter by trust (verified|community)")
    .option("--type <kind>", "Filter by component type (service|integration)")
    .action((opts: AdminSessionOptions & { query?: string; trust?: string; type?: string }) =>
      runExtensionAction(async () => {
        const client = createExtensionAdminClient(opts);
        const { entries } = unwrapAdminResponse(
          await listAdminExtensionCatalog(
            { q: opts.query, trust: opts.trust, type: opts.type },
            { client, timeoutMs: EXTENSION_READ_TIMEOUT_MS },
          ),
        );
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
              version: e.version ?? "Version unknown",
              trust: e.trust ?? "—",
              parts: `${e.components.services}s/${e.components.integrations}i`,
              state: e.installed ? (e.hasUpdate ? "update" : "installed") : "—",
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
              { key: "update", header: "Update" },
            ],
            extensions.map((e) => ({
              id: e.id,
              version: e.installedVersion,
              trust: e.sourceTrust,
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
          const { jobId } = unwrapAdminResponse(
            await installAdminExtension(
              { ...target, confirmation, ...(settings ? { settings } : {}) },
              options,
            ),
          );
          log.ok(`Install queued (job ${jobId}). Track it under Admin → Activity.`);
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
        const { jobId } = unwrapAdminResponse(
          await updateAdminExtension(id, Object.keys(body).length > 0 ? body : undefined, options),
        );
        log.ok(`Update queued (job ${jobId}). Track it under Admin → Activity.`);
      }),
    );

  withAdminSessionOptions(ext.command("remove <id>"))
    .description("Uninstall an extension (removes its services and integrations, keeps its data)")
    .action((id: string, opts: AdminSessionOptions) =>
      runExtensionAction(async () => {
        const client = createExtensionAdminClient(opts);
        // Keeping the data is the choice that can still be undone: a purge removes it later.
        const { jobId } = unwrapAdminResponse(
          await removeAdminExtension(
            id,
            { data: "keep" },
            {
              client,
              timeoutMs: EXTENSION_RESOLUTION_TIMEOUT_MS,
            },
          ),
        );
        log.ok(`Remove queued (job ${jobId}).`);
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
