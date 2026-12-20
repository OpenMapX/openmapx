import { createInterface } from "node:readline/promises";
import {
  listAdminExtensionCatalog,
  listAdminInstalledExtensions,
  listAdminRetainedExtensions,
  setAdminExtensionPrereleases,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type { AdminExtensionPreviewRequest } from "@openmapx/core/api-contracts";
import { isComponentId } from "@openmapx/core/component-id";
import { services } from "@openmapx/core/server";
import type { Command } from "commander";
import { type AdminSessionOptions, withAdminSessionOptions } from "../lib/admin-session";
import {
  createExtensionAdminClient,
  EXTENSION_READ_TIMEOUT_MS,
  printExtensionPreview,
  repeatable,
  runExtensionAction,
  runHostExtensionAction,
  terminalText,
  validatedPreview,
} from "../lib/extension-admin";
import { ExtensionChangeError, executeExtensionChange } from "../lib/extension-execution";
import { HostExtensionError, previewHostExtension, sendHostExtension } from "../lib/extension-host";
import { ExtensionSelectionError } from "../lib/extension-runtime";
import { DormantSecretError } from "../lib/extension-values";
import { withInstalledCommandSignals } from "../lib/installed-command-container";
import { log, table } from "../lib/output";
import { repoPaths } from "../lib/paths";

type SettingsOptions = { set?: string[]; setFile?: string[] };

function withSkipService(command: Command) {
  return command.option(
    "--skip-service <id>",
    "Leave a default-on optional service off at install (repeatable)",
    repeatable,
  );
}

const SET_HELP = "A setting of the extension; not for a secret one (repeatable)";
const SET_FILE_HELP =
  "A setting read from a file, which a secret one needs; - reads standard input; exactly one trailing newline is removed (repeatable)";

function selector(idOrUrl: string): AdminExtensionPreviewRequest {
  return /^https?:\/\//.test(idOrUrl) ? { manifestUrl: idOrUrl } : { id: idOrUrl };
}

function hostRefusal(error: unknown) {
  if (error instanceof ExtensionChangeError) return terminalText(error.operatorMessage);
  if (error instanceof services.LockBusyError) {
    const lock = services.backupStoreLockPath(repoPaths().infraDir);
    if (error.path === lock || error.path === `${lock}.reclaim`)
      return "The backup store is locked. Run openmapx control status. Wait for the holder to finish. Only if you have verified that the holder is gone, run openmapx control clear --lock backups and retry.";
  }
  return error instanceof HostExtensionError ||
    error instanceof ExtensionSelectionError ||
    error instanceof DormantSecretError
    ? terminalText(error.message)
    : null;
}

function change(input: Parameters<typeof executeExtensionChange>[0]) {
  return runHostExtensionAction(async () => {
    if (input.action === "install" && input.manifestUrl) {
      // A retry can recover a published direct install even if the source is down.
      const prior = services
        .extensionRecords(repoPaths().infraDir)
        .find(
          (r) =>
            r.pending?.action === "install" &&
            !r.next.catalogUrl &&
            r.next.sourceUrl === input.manifestUrl,
        );
      if (prior) input.id = prior.id;
      else {
        const response = await sendHostExtension({
          action: "resolve",
          target: { manifestUrl: input.manifestUrl },
        });
        if (response.outcome !== "resolved")
          throw new HostExtensionError("Could not resolve the extension.");
        input.id = response.manifest.id;
      }
    }
    if (!isComponentId(input.id)) throw new HostExtensionError("Expected an extension id.");
    await withInstalledCommandSignals(AbortSignal.timeout(2 * 3600_000), (signal) =>
      executeExtensionChange(input, signal),
    );
    if (input.action === "disable" && input.offline) {
      log.info(
        `Restart the API to unload integrations. Run openmapx ext recover ${input.id} when the API is available.`,
      );
    } else {
      log.ok(`Extension ${input.id} · ${input.action} complete.`);
      log.info("Restart any serve-only API processes to pick up the change.");
    }
  }, hostRefusal);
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

  ext
    .command("disable <id>")
    .description("Disable the extension and stop its services")
    .option("--offline", "Disable without the API, then restart it and recover online")
    .option(
      "--deselect <root>",
      "Deselect a named root blocking an unfinished disable or removal (repeatable)",
      repeatable,
    )
    .action((id: string, opts: { offline?: boolean; deselect?: string[] }) =>
      change({ action: "disable", id, ...opts }),
    );

  for (const [action, description] of [
    ["enable", "Enable an installed extension"],
    ["remove", "Uninstall an extension and keep its data for reinstall or purge"],
    ["recover", "Finish or undo an interrupted extension change"],
  ] as const) {
    ext
      .command(`${action} <id>`)
      .description(description)
      .action((id: string) => change({ action, id }));
  }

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
  withSkipService(ext.command("preview <idOrUrl>"))
    .description(
      "Review the current extension snapshot on this host: grants, host ports, required settings, changes and the confirmation fingerprint",
    )
    .action(async (idOrUrl: string, opts: { skipService?: string[] }) => {
      await runHostExtensionAction(async () => {
        printExtensionPreview(
          validatedPreview(await previewHostExtension(selector(idOrUrl), opts.skipService)),
        );
      }, hostRefusal);
    });

  for (const action of ["install", "update"] as const) {
    const command =
      action === "install"
        ? withSkipService(ext.command("install <idOrUrl>"))
        : ext.command("update <id>");
    command
      .description(
        action === "install"
          ? "Install a reviewed extension by catalog id or manifest URL"
          : "Back up the extension data and install the reviewed catalog version",
      )
      .requiredOption(
        "--confirmation <fingerprint>",
        "The confirmation you inspected with ext preview",
      )
      .option("--set <key=value>", SET_HELP, repeatable)
      .option("--set-file <key=path>", SET_FILE_HELP, repeatable)
      .action((target: string, opts: SettingsOptions & { confirmation: string }) =>
        change({
          id: target,
          action,
          ...(action === "install" ? selector(target) : {}),
          ...opts,
        }),
      );
  }

  ext
    .command("purge <id>")
    .description(
      "Delete on this host the data an uninstalled extension left behind (volumes, settings, generated secrets, database roles and schemas); cannot be undone",
    )
    .option("--yes", "Confirm without the interactive prompt")
    .action(async (id: string, opts: { yes?: boolean }) => {
      if (!(await confirmDeletion(`Delete the kept data of ${id}?`, opts.yes))) {
        process.exitCode = 1;
        return;
      }
      await change({ action: "purge", id, confirmed: true });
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

  ext
    .command("settings <id>")
    .description("Change extension settings that supply a service or platform capability")
    .option("--set <key=value>", SET_HELP, repeatable)
    .option("--set-file <key=path>", SET_FILE_HELP, repeatable)
    .action((id: string, opts: SettingsOptions) => change({ action: "settings", id, ...opts }));
}
