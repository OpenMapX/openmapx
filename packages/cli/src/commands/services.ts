import { services as coreServices } from "@openmapx/core/server";
import type { Command } from "commander";
import kleur from "kleur";
import { cliControlContext, completeCliCommand } from "../lib/control-context";

import { dockerComposeStream } from "../lib/docker";
import { applyGeneratedHardlinks, buildLinkTypes, logAppliedHardlinks } from "../lib/hardlinks";
import { leasedHostEffect, withHostTargets } from "../lib/host-effect";
import { log, table } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { expandPresets, PRESET_HELP, UnknownPresetError } from "../lib/presets";
import {
  type BuildServicesOptions,
  buildServices,
  consumersBlockingBuild,
  planServiceBuilds,
} from "../lib/service-builds";
import { runCliServiceLifecycle, ServiceLifecycleCommandError } from "../lib/service-lifecycle";
import { hostRecoveryDeps, recoverDueServices } from "../lib/service-recovery";
import {
  applyServiceSelection,
  disableSelectedServices,
  enableSelectedServices,
  getServiceSelectionSummary,
  SERVICE_SELECTION_FILE,
} from "../lib/service-selection";
import { renderComposeForRepo } from "./compose";

const {
  checkCapabilityName,
  formatServiceIdList,
  getProvidedCapabilityNames,
  normalizeProvides,
  ServiceRegistry,
  SERVICE_SELECTION_ENV,
  WELL_KNOWN_CAPABILITIES,
  WELL_KNOWN_DATA_TYPES,
} = coreServices;
type LoadedService = coreServices.LoadedService;

export interface ListOptions {
  rootDir?: string;
  capability?: string;
  quality?: "built-in" | "community";
  enabledOnly?: boolean;
}

export async function listServices(opts: ListOptions = {}): Promise<LoadedService[]> {
  const paths = repoPaths(opts.rootDir);
  const registry = new ServiceRegistry({ rootDir: paths.root });
  await registry.load();
  applyServiceSelection(registry, { rootDir: paths.root });
  let list = registry.list();
  if (opts.capability) {
    const cap = opts.capability;
    list = list.filter((s) => getProvidedCapabilityNames(s.manifest.provides).includes(cap));
  }
  if (opts.quality) {
    list = list.filter((s) => s.manifest.quality === opts.quality);
  }
  if (opts.enabledOnly) {
    list = list.filter((s) => s.enabled);
  }
  return list.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
}

export function formatServicesTable(list: LoadedService[]): string {
  if (list.length === 0) return "(no services found)";
  return table(
    [
      { key: "id", header: "ID" },
      { key: "version", header: "Version" },
      { key: "quality", header: "Quality" },
      { key: "provides", header: "Provides" },
      { key: "enabled", header: "Enabled" },
    ],
    list.map((s) => ({
      id: s.manifest.id,
      version: s.manifest.version,
      quality: s.manifest.quality,
      provides: getProvidedCapabilityNames(s.manifest.provides).join(", "),
      enabled: s.enabled ? "yes" : "no",
    })),
  );
}

interface CapabilityInventoryRow {
  name: string;
  kind: "capability" | "data-type";
  wellKnown: boolean;
  namespaced: boolean;
  providers: string[];
  consumers?: string[];
}

/**
 * Walk the service registry and group every capability + data-type string by
 * which services declare it. Used by `pnpm openmapx services capabilities`.
 */
export function inventoryCapabilities(services: LoadedService[]): CapabilityInventoryRow[] {
  const caps = new Map<string, CapabilityInventoryRow>();
  const types = new Map<string, CapabilityInventoryRow>();

  function ensure(
    map: Map<string, CapabilityInventoryRow>,
    name: string,
    kind: "capability" | "data-type",
  ) {
    let row = map.get(name);
    if (!row) {
      const check = checkCapabilityName(name, kind);
      row = {
        name,
        kind,
        wellKnown: check.wellKnown,
        namespaced: check.namespaced,
        providers: [],
        ...(kind === "data-type" ? { consumers: [] } : {}),
      };
      map.set(name, row);
    }
    return row;
  }

  for (const s of services) {
    for (const entry of normalizeProvides(s.manifest.provides)) {
      ensure(caps, entry.capability, "capability").providers.push(s.manifest.id);
    }
    for (const p of s.manifest.produces ?? []) {
      ensure(types, p.type, "data-type").providers.push(s.manifest.id);
    }
    for (const c of s.manifest.consumes ?? []) {
      ensure(types, c.type, "data-type").consumers?.push(s.manifest.id);
    }
  }

  // Add unused well-known names so operators see the full vocabulary.
  for (const name of WELL_KNOWN_CAPABILITIES) {
    if (!caps.has(name)) ensure(caps, name, "capability");
  }
  for (const name of WELL_KNOWN_DATA_TYPES) {
    if (!types.has(name)) ensure(types, name, "data-type");
  }

  return [
    ...[...caps.values()].sort((a, b) => a.name.localeCompare(b.name)),
    ...[...types.values()].sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

function statusBadge(row: CapabilityInventoryRow): string {
  if (row.wellKnown) return kleur.green("well-known");
  if (row.namespaced) return kleur.cyan("namespaced");
  return kleur.yellow("unrecognised");
}

export function formatCapabilityInventory(rows: CapabilityInventoryRow[]): string {
  if (rows.length === 0) return "(no capabilities or data types declared)";
  return table(
    [
      { key: "name", header: "Name" },
      { key: "kind", header: "Kind" },
      { key: "status", header: "Status" },
      { key: "providers", header: "Providers" },
      { key: "consumers", header: "Consumers" },
    ],
    rows.map((r) => ({
      name: r.name,
      kind: r.kind,
      status: statusBadge(r),
      providers: r.providers.join(", ") || "—",
      consumers: r.consumers?.join(", ") ?? "—",
    })),
  );
}

/**
 * Merge a positional `ids` list with `--preset` expansions, exiting non-zero
 * with the available preset list when an unknown preset is requested.
 */
function mergeIdsWithPresets(ids: string[], preset: string | undefined): string[] {
  if (!preset) return ids;
  try {
    return [...ids, ...expandPresets([preset])];
  } catch (err) {
    if (err instanceof UnknownPresetError) {
      log.err(err.message);
      completeCliCommand(1);
    }
    throw err;
  }
}

async function buildAndLink(options: BuildServicesOptions) {
  const ids = (await planServiceBuilds(options)).map((item) => item.id);
  const targets = [...new Set(["data-manager", ...ids, ...consumersBlockingBuild(ids)])];
  const run = async () => {
    const result = await buildServices({ ...options, mode: "explicit", serviceIds: ids });
    if (result.completedIds.length && !result.failures.length) {
      const rendered = await renderComposeForRepo({});
      for (const warning of rendered.selectionWarnings) log.warn(warning);
      logAppliedHardlinks(
        await applyGeneratedHardlinks({ requirePlan: true, refreshTypes: buildLinkTypes(ids) }),
      );
    }
    return result;
  };
  const fixed = cliControlContext();
  if (fixed) {
    if (!targets.every((id) => fixed.lease?.serviceIds.includes(id)))
      throw Error("Build requires the selected service leases");
    return run();
  }
  return withHostTargets(
    {
      kind: options.mode === "all" ? "services.build-all" : "services.build",
      targets,
      budgetMs: 24 * 3600_000,
      outcomeOf: (result) => (result.failures.length ? "contained" : "committed"),
    },
    run,
  );
}
export function registerServicesCommands(program: Command): void {
  const services = program.command("services").description("Manage services");

  services
    .command("selected")
    .description("Show requested and effective selected services")
    .action(async () => {
      try {
        const applied = await getServiceSelectionSummary();
        console.log(`Source: ${applied.source}`);
        console.log(`Requested: ${applied.requestedIds.join(", ") || "(none)"}`);
        console.log(`Effective: ${applied.selection.enabledIdsOrdered.join(", ") || "(none)"}`);
        for (const warning of applied.selection.warnings) log.warn(warning);
      } catch (err) {
        log.err((err as Error).message);
        completeCliCommand(1);
      }
    });

  services
    .command("enable <ids...>")
    .description(`Persistently add services to ${SERVICE_SELECTION_FILE}`)
    .action(async (ids: string[]) => {
      try {
        const state = await enableSelectedServices(ids);
        const applied = await getServiceSelectionSummary();
        log.ok(`Selected roots → ${formatServiceIdList(state.selected) || "(none)"}`);
        log.dim(`Effective services → ${formatServiceIdList(applied.selection.enabledIdsOrdered)}`);
        for (const warning of applied.selection.warnings) log.warn(warning);
      } catch (err) {
        log.err((err as Error).message);
        if ((err as Error).message.includes(SERVICE_SELECTION_ENV)) {
          log.dim(`Selection file was not changed.`);
        }
        completeCliCommand(1);
      }
    });

  services
    .command("disable <ids...>")
    .description(`Persistently remove services from ${SERVICE_SELECTION_FILE}`)
    .action(async (ids: string[]) => {
      try {
        const state = await disableSelectedServices(ids);
        const applied = await getServiceSelectionSummary();
        log.ok(`Selected roots → ${formatServiceIdList(state.selected) || "(none)"}`);
        log.dim(`Effective services → ${formatServiceIdList(applied.selection.enabledIdsOrdered)}`);
        for (const warning of applied.selection.warnings) log.warn(warning);
      } catch (err) {
        log.err((err as Error).message);
        if ((err as Error).message.includes(SERVICE_SELECTION_ENV)) {
          log.dim(`Selection file was not changed.`);
        }
        completeCliCommand(1);
      }
    });

  services
    .command("list")
    .description("List discovered services")
    .option("--capability <cap>", "Filter by provided capability")
    .option("--quality <q>", "Filter by quality (built-in, community)")
    .option("--enabled", "Show only enabled services")
    .action(
      async (options: {
        capability?: string;
        quality?: ListOptions["quality"];
        enabled?: boolean;
      }) => {
        const list = await listServices({
          capability: options.capability,
          quality: options.quality,
          enabledOnly: options.enabled,
        });
        console.log(formatServicesTable(list));
      },
    );

  services
    .command("get <id>")
    .description("Show full manifest for a service")
    .action(async (id: string) => {
      const list = await listServices();
      const svc = list.find((s) => s.manifest.id === id);
      if (!svc) {
        log.err(`Service not found: ${id}`);
        completeCliCommand(1);
      }
      console.log(JSON.stringify(svc.manifest, null, 2));
    });

  services
    .command("build-all")
    .description("Build prepared artifacts for every installed service that declares buildCommand")
    .option(
      "--region <region>",
      "Region selector passed through to build handlers (overrides service-specific env defaults)",
    )
    .option("--preview", "List all installed builds and consumers to stop without running them")
    .option("--fail-fast", "Stop after the first build failure")
    .action(async (options: { region?: string; failFast?: boolean; preview?: boolean }) => {
      try {
        if (options.preview) {
          const builds = (await planServiceBuilds({ mode: "all" })).map((item) => item.id);
          log.info(
            JSON.stringify({ builds, stopBeforeBuild: consumersBlockingBuild(builds) }, null, 2),
          );
          return;
        }
        const result = await buildAndLink({
          mode: "all",
          region: options.region,
          continueOnError: options.failFast !== true,
        });
        if (result.failures.length > 0) {
          log.err(
            `build-all completed with ${result.failures.length} failure${result.failures.length === 1 ? "" : "s"}`,
          );
          completeCliCommand(1);
        }
      } catch (err) {
        log.err(`build-all failed: ${(err as Error).message}`);
        completeCliCommand(1);
      }
    });

  services
    .command("build <ids...>")
    .description("Build prepared artifacts for one or more services that declare buildCommand")
    .option(
      "--region <region>",
      "Region selector passed through to build handlers (overrides service-specific env defaults)",
    )
    .option("--continue-on-error", "Keep building later services after a failure")
    .action(async (ids: string[], options: { region?: string; continueOnError?: boolean }) => {
      try {
        const result = await buildAndLink({
          mode: "explicit",
          serviceIds: ids,
          region: options.region,
          continueOnError: options.continueOnError,
        });
        if (result.failures.length > 0) {
          log.err(
            `build completed with ${result.failures.length} failure${result.failures.length === 1 ? "" : "s"}`,
          );
          completeCliCommand(1);
        }
      } catch (err) {
        log.err(`build failed: ${(err as Error).message}`);
        completeCliCommand(1);
      }
    });

  services
    .command("start [ids...]")
    .description(
      "Render compose, auto-apply/prune hardlinks, start their dependencies without replacing them, then start one or more services (docker compose up -d --no-deps)",
    )
    .option("--preset <names>", PRESET_HELP)
    .option(
      "--expected-configuration-revision <revision>",
      "Require this applied configuration generation",
    )
    .action(
      async (
        ids: string[],
        options: { preset?: string; expectedConfigurationRevision?: string },
      ) => {
        const allIds = mergeIdsWithPresets(ids, options.preset);
        if (allIds.length === 0) {
          log.err("No services selected. Pass <ids...> or --preset.");
          completeCliCommand(1);
        }
        try {
          coreServices.assertNoRestoreInProgress(repoPaths().infraDir);
        } catch (error) {
          log.err((error as Error).message);
          completeCliCommand(1);
        }
        try {
          await runCliServiceLifecycle({
            action: "start",
            serviceIds: allIds,
            expectedConfigurationRevisionId: options.expectedConfigurationRevision,
          });
        } catch (error) {
          log.err(
            cliControlContext()
              ? "Service Start failed; inspect the original operation status."
              : `prepare/start failed: ${(error as Error).message}`,
          );
          completeCliCommand(error instanceof ServiceLifecycleCommandError ? error.exitCode : 1);
        }
        completeCliCommand(0);
      },
    );

  services
    .command("stop [ids...]")
    .description("Stop one or more services (docker compose stop)")
    .option("--preset <names>", PRESET_HELP)
    .action(async (ids: string[], options: { preset?: string }) => {
      const allIds = mergeIdsWithPresets(ids, options.preset);
      if (allIds.length === 0) {
        log.err("No services selected. Pass <ids...> or --preset.");
        completeCliCommand(1);
      }
      completeCliCommand(
        await leasedHostEffect("services.stop", allIds, () =>
          dockerComposeStream(["stop", ...allIds]),
        ),
      );
    });

  services
    .command("restart [ids...]")
    .description(
      "In-place reboot of one or more services (docker compose restart — use `start` to pick up compose-file changes)",
    )
    .option("--preset <names>", PRESET_HELP)
    .action(async (ids: string[], options: { preset?: string }) => {
      const allIds = mergeIdsWithPresets(ids, options.preset);
      if (allIds.length === 0) {
        log.err("No services selected. Pass <ids...> or --preset.");
        completeCliCommand(1);
      }
      // A restart starts containers again, so it waits for an open restore-instance run as start does.
      try {
        coreServices.assertNoRestoreInProgress(repoPaths().infraDir);
      } catch (error) {
        log.err((error as Error).message);
        completeCliCommand(1);
      }
      completeCliCommand(
        await leasedHostEffect("services.restart", allIds, () =>
          dockerComposeStream(["restart", ...allIds]),
        ),
      );
    });

  services
    .command("recover-due")
    .description(
      "Restart services that stay unhealthy, within the watchdog's limits. Run every minute on the host",
    )
    .action(async () => {
      try {
        const root = repoPaths().root;
        const result = await recoverDueServices(root, hostRecoveryDeps(root));
        if (result === "busy")
          log.info(
            "Service recovery deferred: another run, an update, a restore or a backup holds the host.",
          );
        else for (const id of result) log.info(`The watchdog restarted ${id}.`);
      } catch (error) {
        log.err((error as Error).message);
        completeCliCommand(1);
      }
    });

  services
    .command("update [ids...]")
    .description(
      "Pull selected release/local images and replace one or more services (render + hardlinks, start their dependencies without replacing them, then docker compose up -d --force-recreate --no-deps). For api, the database migration's one-off container may still start or replace its dependencies",
    )
    .option("--preset <names>", PRESET_HELP)
    .option("--no-deps", "Skip starting the dependencies of the selected services")
    .option(
      "--expected-configuration-revision <revision>",
      "Require this applied configuration generation",
    )
    .action(
      async (
        ids: string[],
        options: { preset?: string; deps?: boolean; expectedConfigurationRevision?: string },
      ) => {
        const allIds = mergeIdsWithPresets(ids, options.preset);
        if (allIds.length === 0) {
          log.err("No services selected. Pass <ids...> or --preset.");
          completeCliCommand(1);
        }

        try {
          await runCliServiceLifecycle({
            action: "update",
            serviceIds: allIds,
            noDeps: options.deps === false,
            expectedConfigurationRevisionId: options.expectedConfigurationRevision,
          });
        } catch (error) {
          log.err(
            cliControlContext()
              ? "Service Update failed; inspect the original operation status."
              : `prepare/update failed: ${(error as Error).message}`,
          );
          completeCliCommand(error instanceof ServiceLifecycleCommandError ? error.exitCode : 1);
        }
        completeCliCommand(0);
      },
    );

  services
    .command("status [id]")
    .description("Show container status, stopped ones included (one or all services)")
    .action(async (id?: string) => {
      const args = ["ps", "--all", ...(id ? [id] : [])];
      const code = await dockerComposeStream(args);
      completeCliCommand(code);
    });

  services
    .command("logs <id>")
    .description("Stream service logs")
    .option("--tail <n>", "Number of recent lines", "100")
    .option("--follow", "Follow log output")
    .action(async (id: string, options: { tail: string; follow?: boolean }) => {
      const args = ["logs", `--tail=${options.tail}`];
      if (options.follow) args.push("-f");
      args.push(id);
      const code = await dockerComposeStream(args);
      completeCliCommand(code);
    });

  services
    .command("capabilities")
    .description(
      "Show the capability + data-type vocabulary across the service registry, with which services provide / consume each",
    )
    .option("--unrecognised", "Show only entries that are neither well-known nor namespaced")
    .action(async (options: { unrecognised?: boolean }) => {
      const list = await listServices();
      let rows = inventoryCapabilities(list);
      if (options.unrecognised) {
        rows = rows.filter((r) => !r.wellKnown && !r.namespaced);
        if (rows.length === 0) {
          log.ok("No unrecognised capability / data-type strings declared.");
          return;
        }
      }
      console.log(formatCapabilityInventory(rows));
      const unrecognised = rows.filter((r) => !r.wellKnown && !r.namespaced);
      if (unrecognised.length > 0 && !options.unrecognised) {
        log.warn(
          `${unrecognised.length} entr${unrecognised.length === 1 ? "y is" : "ies are"} neither well-known nor namespaced (e.g. "<vendor>/<name>").`,
        );
      }
    });
}
