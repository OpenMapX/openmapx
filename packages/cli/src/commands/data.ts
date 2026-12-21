import { statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { DatasetMetadata } from "@openmapx/core/data-manager-contracts";
import * as dm from "@openmapx/core/data-manager-sdk";
import { services as coreServices } from "@openmapx/core/server";
import type { Command } from "commander";
import {
  ArtifactImportCommittedError,
  BUILD_ARTIFACTS,
  buildArtifactSpec,
  exportBuildBundle,
  importBuildBundle,
  rollbackBuild,
} from "../lib/build-artifacts";
import { confirmDeletion } from "../lib/confirm-deletion";
import { completeCliCommand } from "../lib/control-context";
import { runCliDataStep } from "../lib/data-execution";
import {
  applyDataCleanup,
  collectOfflineDataStatus,
  planDataCleanup,
  pruneDataManagerStateForCleanup,
} from "../lib/data-local";
import { cliDataManagerToken } from "../lib/data-manager-token";
import { dataManagerUrl } from "../lib/data-manager-url";
import { previewCliDataUpdate, runCliDataUpdate } from "../lib/data-update-command";
import { runningComposeServicesStrict } from "../lib/docker";
import {
  OPENMAPX_REGION_ENV,
  resolveOsmRegion,
  resolveOverpassRegion,
  resolveTransitousCountries,
  TRANSITOUS_COUNTRIES_ENV,
} from "../lib/env-defaults";
import { cliAcquisitionOptions, constrainCliDataManagerTransport } from "../lib/execution-deadline";
import { applyGeneratedHardlinks, logAppliedHardlinks } from "../lib/hardlinks";
import { HostTargetsBusyError, withHostTargets } from "../lib/host-effect";
import { openUpdateRefusal } from "../lib/open-update-guard";
import { activeWorld, manageWorld, worldFile, worldHealth, worldState } from "../lib/openfreemap";
import { availableBytes, resolvePlanetRelease } from "../lib/openfreemap-download";
import { formatBytes, log, routeLogsToStderr, table } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { changeTachyon, tachyonStatus } from "../lib/tachyon";
import { generateTransitousApiKeys } from "../lib/transitous-api-keys";
import { registerValhallaActivation } from "../lib/valhalla-activation";
import { renderComposeForRepo } from "./compose";

function createCliTransport() {
  return constrainCliDataManagerTransport(
    dm.createDataManagerTransport({
      ...cliAcquisitionOptions(),
      baseUrl: dataManagerUrl(),
      authToken: cliDataManagerToken(),
    }),
  );
}

function printDataManagerStatusTable(datasets: DatasetMetadata[]): void {
  if (datasets.length === 0) {
    log.info("(no datasets downloaded yet)");
    return;
  }
  console.log(
    table(
      [
        { key: "type", header: "Type" },
        { key: "id", header: "ID" },
        { key: "size", header: "Size" },
        { key: "downloadedAt", header: "Downloaded" },
      ],
      datasets.map((d) => ({
        type: d.type,
        id: d.id,
        size: `${(d.sizeBytes / 1e9).toFixed(2)} GB`,
        downloadedAt: d.downloadedAt,
      })),
    ),
  );
}

function printOfflineStatus(): void {
  const snapshot = collectOfflineDataStatus();

  log.info(`Offline status scan from ${snapshot.dataRoot}`);

  if (snapshot.totalFiles === 0) {
    log.info("(no local data found)");
    return;
  }

  console.log("\nOSM PBF:");
  if (snapshot.osmPbfFiles.length === 0) {
    console.log("  (none)");
  } else {
    for (const file of snapshot.osmPbfFiles) {
      const planetHint = file.sizeBytes > 50_000_000_000 ? "  [planet-scale]" : "";
      console.log(`  ${file.name}  ${formatBytes(file.sizeBytes)}${planetHint}`);
    }
  }

  console.log("\nGTFS:");
  if (snapshot.gtfsZipFiles.length === 0) {
    console.log("  (none)");
  } else {
    const totalGtfs = snapshot.gtfsZipFiles.reduce((sum, feed) => sum + feed.sizeBytes, 0);
    console.log(`  ${snapshot.gtfsZipFiles.length} feed(s), ${formatBytes(totalGtfs)} total`);
    for (const feed of snapshot.gtfsZipFiles.slice(0, 10)) {
      console.log(`  ${feed.name}  ${formatBytes(feed.sizeBytes)}`);
    }
    if (snapshot.gtfsZipFiles.length > 10) {
      console.log(`  ... and ${snapshot.gtfsZipFiles.length - 10} more`);
    }
  }

  console.log("\nDirectory Usage:");
  if (snapshot.directories.length === 0) {
    console.log("  (no data directories)");
  } else {
    console.log(
      table(
        [
          { key: "name", header: "Dir" },
          { key: "files", header: "Files" },
          { key: "size", header: "Size" },
        ],
        snapshot.directories.map((dir) => ({
          name: `${dir.name}/`,
          files: String(dir.files),
          size: formatBytes(dir.sizeBytes),
        })),
      ),
    );
  }

  console.log(`\nTotal: ${snapshot.totalFiles} file(s), ${formatBytes(snapshot.totalBytes)}`);
}

async function runOsmDownload(
  transport: ReturnType<typeof createCliTransport>,
  region: string | undefined,
): Promise<string> {
  const resolvedRegion = resolveOsmRegion(region);
  if (resolvedRegion.sourceEnv) {
    log.dim(`using region "${resolvedRegion.value}" from $${resolvedRegion.sourceEnv}`);
  }
  if (!resolvedRegion.value) {
    throw new Error(
      `region required (e.g. 'planet', 'europe/germany') or set $${OPENMAPX_REGION_ENV}`,
    );
  }

  const status = await runCliDataStep(
    { kind: "download-osm", region: resolvedRegion.value },
    transport,
  );
  if (status.result?.kind !== "download-osm") throw Error("OSM execution result is unavailable");
  log.ok(
    `Downloaded ${resolvedRegion.value} (${(status.result.sizeBytes / 1e9).toFixed(2)} GB); execution ${status.id}`,
  );
  return resolvedRegion.value;
}

async function runTransitSync(
  transport: ReturnType<typeof createCliTransport>,
  options: { countries?: string },
): Promise<string> {
  const resolvedCountries = resolveTransitousCountries(options.countries);
  if (resolvedCountries.sourceEnv) {
    log.dim(
      `using GTFS country filter from $${resolvedCountries.sourceEnv}: ${resolvedCountries.values.join(", ")}`,
    );
  }

  const result = dm.unwrapDataManagerResponse(
    await dm.syncTransit({ countries: resolvedCountries.values }, { transport }),
  );
  log.info(
    `Transit sync queued: ${result.jobId}; inspect this execution in Activity or GET /executions/${result.jobId}`,
  );
  return result.jobId;
}

async function runFontDownload(transport: ReturnType<typeof createCliTransport>): Promise<void> {
  await runCliDataStep({ kind: "download-fonts" }, transport);
  log.ok("Downloaded map glyphs");
}

function dataManagerHint(): void {
  log.dim(`(is data-manager running? expected at ${dataManagerUrl()})`);
}

export function registerDataCommands(program: Command): void {
  const data = program.command("data").description("Manage source data");
  registerValhallaActivation(data);

  const world = data
    .command("openfreemap")
    .description("Manage the local worldwide PMTiles basemap");
  for (const name of [
    "status",
    "download",
    "refresh",
    "activate",
    "rollback",
    "recover",
    "prune",
  ] as const) {
    const command = world.command(name);
    if (name === "download")
      command.option("--dry-run", "Report the release size without downloading");
    if (name === "prune")
      command
        .option("--yes", "Confirm without the interactive prompt")
        .option("--previous", "Remove the rollback copy")
        .option("--staged", "Remove a pending or rejected archive");
    type WorldOptions = { dryRun?: boolean; previous?: boolean; staged?: boolean; yes?: boolean };
    command.action(async (options: WorldOptions) => {
      try {
        if (name === "prune" && !!options.previous === !!options.staged)
          throw Error("Select exactly one of --previous or --staged");
        if (
          name === "prune" &&
          !(await confirmDeletion(
            options.previous ? "Delete the rollback basemap?" : "Delete the staged basemap?",
            options.yes,
          ))
        )
          return;
        const { infraDir } = repoPaths();
        const dataDir = join(infraDir, "data");
        const signal = cliAcquisitionOptions().signal;
        const state = worldState(dataDir);
        const available = () =>
          availableBytes(statSync(dataDir, { throwIfNoEntry: false }) ? dataDir : infraDir);
        if (name === "status" || options.dryRun) {
          if (state.switching)
            log.warn("Interrupted switch: run openmapx data openfreemap recover");
          const latest = options.dryRun
            ? state.other?.kind === "partial"
              ? state.other.release
              : await resolvePlanetRelease(signal)
            : undefined;
          for (const [label, pin] of [
            ["active on disk", state.active],
            [state.other?.kind, state.other?.release],
            ["download", latest],
          ] as const) {
            if (!pin) continue;
            const size = statSync(worldFile(dataDir, pin), { throwIfNoEntry: false })?.size ?? 0;
            log.info(
              `${label}: ${pin.run}, OSM ${pin.osmDate}, ${size}/${pin.bytes} bytes, SHA-256 ${pin.sha256}`,
            );
          }
          log.info(`Available: ${formatBytes(available())}. Downloads reserve 5 GiB.`);
          if (state.active && !state.switching) activeWorld(dataDir);
          return;
        }
        if (
          name === "refresh" &&
          process.env.TILESERVER_BASEMAP?.trim().toLowerCase() !== "openfreemap"
        )
          throw Error("Select TILESERVER_BASEMAP=openfreemap first");
        const guard = () => {
          coreServices.assertNoRestoreInProgress(infraDir);
          const reason = openUpdateRefusal(infraDir, `data openfreemap ${name}`);
          if (reason) throw Error(reason);
        };
        guard();
        log.info(
          await withHostTargets(
            { kind: "data.openfreemap." + name, targets: ["tileserver"], budgetMs: 24 * 3600_000 },
            () =>
              manageWorld(
                dataDir,
                name === "prune" ? (options.previous ? "previous" : "staged") : name,
                {
                  guard,
                  signal,
                  health: worldHealth(Number(process.env.TILESERVER_HOST_PORT || 8080)),
                },
              ),
          ),
        );
      } catch (error) {
        log.err((error as Error).message);
        completeCliCommand(1);
      }
    });
  }

  const tachyon = data.command("tachyon").description("Manage local Tachyon indexes");
  tachyon
    .command("status")
    .description("Show installed and previous indexes on disk")
    .action(() => {
      if (!tachyonStatus(repoPaths().infraDir)) completeCliCommand(1);
    });
  tachyon
    .command("refresh")
    .description("Check for new releases of CLI-managed Tachyon indexes from a host timer")
    .action(async () => {
      try {
        await withHostTargets(
          { kind: "data.tachyon.refresh", targets: ["tachyon"], budgetMs: 24 * 3600_000 },
          () => changeTachyon(repoPaths().infraDir, "refresh", []),
        );
      } catch (error) {
        if (error instanceof HostTargetsBusyError) {
          log.info("Tachyon refresh deferred during host maintenance.");
          return;
        }
        log.err((error as Error).message);
        completeCliCommand(1);
      }
    });
  for (const action of ["download", "rollback"] as const) {
    const command =
      action === "download"
        ? tachyon
            .command("download [indexes...]")
            .description(
              "Install worldwide on first use or refresh installed indexes. Use planet for all, or codes for a region (e.g. de nl world).",
            )
            .option("--dry-run", "Show the download size without fetching index files")
        : tachyon
            .command("rollback <indexes...>")
            .description("Restore previous files for the given codes");
    command.action(async (indexes: string[], options: { dryRun?: boolean }) => {
      try {
        const run = () => changeTachyon(repoPaths().infraDir, action, indexes, options.dryRun);
        if (options.dryRun) await run();
        else
          await withHostTargets(
            { kind: "data.tachyon." + action, targets: ["tachyon"], budgetMs: 24 * 3600_000 },
            run,
          );
      } catch (error) {
        log.err((error as Error).message);
        completeCliCommand(1);
      }
    });
  }

  data
    .command("download <kind> [region]")
    .description("Download source data (osm <region> | fonts) or start a transactional GTFS sync")
    .option(
      "--countries <list>",
      `Comma-separated GTFS country codes (gtfs only; default: $${TRANSITOUS_COUNTRIES_ENV})`,
    )
    .action(async (kind: string, region: string | undefined, options: { countries?: string }) => {
      const transport = createCliTransport();
      try {
        if (kind === "osm") {
          await runOsmDownload(transport, region);
        } else if (kind === "gtfs") {
          await runTransitSync(transport, options);
        } else if (kind === "fonts") {
          await runFontDownload(transport);
        } else {
          log.err(`Unknown kind: ${kind} (use osm | gtfs | fonts)`);
          completeCliCommand(1);
        }
      } catch (err) {
        log.err(`download failed: ${(err as Error).message}`);
        if (!(err as Error).message.startsWith("region required")) {
          dataManagerHint();
        }
        completeCliCommand(1);
      }
    });

  data
    .command("export <service> <bundle>")
    .description(
      `Write a service's built artifact and a checksummed manifest as a tar bundle for another host (\`-\` streams to stdout; service: ${Object.keys(BUILD_ARTIFACTS).join(" | ")})`,
    )
    .action(async (serviceId: string, bundle: string) => {
      if (bundle === "-") routeLogsToStderr();
      try {
        const running = await runningComposeServicesStrict(buildArtifactSpec(serviceId).consumers);
        if (running.length > 0) {
          throw new Error(
            `${running.join(", ")} ${running.length === 1 ? "is" : "are"} running and may be writing the artifact; stop first with \`openmapx services stop ${running.join(" ")}\``,
          );
        }
        log.dim(`Hashing ${serviceId} artifact…`);
        const manifest = await exportBuildBundle({
          serviceId,
          bundle,
          runningServices: runningComposeServicesStrict,
        });
        log.info(`SHA-256: ${manifest.archiveSha256}`);
        const bytes = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
        log.ok(
          `Exported ${serviceId} (${manifest.files.length} files, ${formatBytes(bytes)}, region ${manifest.region ?? "unknown"}) → ${bundle === "-" ? "stdout" : bundle}`,
        );
      } catch (err) {
        log.err(`export failed: ${(err as Error).message}`);
        completeCliCommand(1);
      }
    });

  data
    .command("import <bundle>")
    .description(
      "Verify and journal-publish prepared data under its original target lease, then apply the current configuration's hardlinks without starting consumers; the replaced data is kept as the previous generation (`-` reads stdin)",
    )
    .option("--sha256 <hex>", "Verify the bundle against the publisher's SHA-256")
    .option("--yes", "Confirm OSRM publication without prompting")
    .action(async (bundle: string, options: { sha256?: string; yes?: boolean }) => {
      let manifest: Awaited<ReturnType<typeof importBuildBundle>>;
      try {
        manifest = await importBuildBundle({
          bundle,
          sha256: options.sha256,
          confirm: async (metadata, digest) => {
            log.info(
              `OSRM driving graph from ${metadata.publisher.instance} (release ${metadata.publisher.release})`,
            );
            for (const source of metadata.sources)
              log.info(
                `${source.id} — ${source.attribution} (${source.licence}) ${source.url} — data as of ${source.dataTimestamp}`,
              );
            log.info(`Bounds (west, south, east, north): ${metadata.bbox.join(", ")}`);
            log.info(`Graph format: ${metadata.formatVersion}`);
            log.info(`Graph and one retained generation: ${metadata.requiredBytes} bytes`);
            log.info(`SHA-256: ${digest}`);
            if (!options.sha256)
              log.warn(
                "No publisher digest supplied. Verify this SHA-256 through a trusted channel.",
              );
            if (options.yes) return true;
            if (!process.stdin.isTTY || !process.stdout.isTTY)
              throw Error("OSRM import requires a terminal or --yes");
            const prompt = createInterface({ input: process.stdin, output: process.stdout });
            try {
              return (
                (await prompt.question("Publish this OSRM graph? Type yes to continue: "))
                  .trim()
                  .toLowerCase() === "yes"
              );
            } finally {
              prompt.close();
            }
          },
          runningServices: runningComposeServicesStrict,
        });
      } catch (err) {
        log.err(
          err instanceof ArtifactImportCommittedError
            ? err.message
            : `import failed: ${(err as Error).message}`,
        );
        completeCliCommand(1);
      }
      log.ok(
        `Imported ${manifest.service} (${manifest.files.length} files, built ${manifest.builtAt}${typeof manifest.release === "string" ? ` with release ${manifest.release.slice(0, 128)}` : ""}${manifest.revision ? ` at ${manifest.revision.slice(0, 12)}` : ""})`,
      );
      log.info(
        `Start the consumers with \`openmapx services start ${buildArtifactSpec(manifest.service).consumers.join(" ")}\``,
      );
      log.info(
        `If the new data does not serve, stop the consumers and run \`openmapx data rollback ${manifest.service}\``,
      );
    });

  data
    .command("rollback <service>")
    .description(
      `Publish the service's kept previous generation again, like an import, and keep the replaced data as the previous generation (service: ${Object.keys(
        BUILD_ARTIFACTS,
      ).join(" | ")})`,
    )
    .action(async (serviceId: string) => {
      let manifest: Awaited<ReturnType<typeof rollbackBuild>>;
      try {
        manifest = await rollbackBuild({
          serviceId,
          runningServices: runningComposeServicesStrict,
        });
      } catch (err) {
        log.err(
          err instanceof ArtifactImportCommittedError
            ? err.message
            : `rollback failed: ${(err as Error).message}`,
        );
        completeCliCommand(1);
      }
      log.ok(`Restored the previous ${manifest.service} data, built ${manifest.builtAt}`);
      log.info(
        `Start the consumers with \`openmapx services start ${buildArtifactSpec(manifest.service).consumers.join(" ")}\``,
      );
    });

  data
    .command("update [region]")
    .description("Refresh source data and prepared artifacts for the applied service selection")
    .option(
      "--countries <list>",
      `Comma-separated GTFS country codes (default: $${TRANSITOUS_COUNTRIES_ENV})`,
    )
    .option("--allow-transit-restart", "Allow timetable promotion to restart the live MOTIS server")
    .option("--preview", "Show selected inputs, builds and follow-up without changing data")
    .option("--fail-fast", "Stop after the first build failure")
    .action(
      async (
        region: string | undefined,
        options: {
          countries?: string;
          failFast?: boolean;
          preview?: boolean;
          allowTransitRestart?: boolean;
        },
      ) => {
        try {
          const countries =
            options.countries === undefined
              ? undefined
              : resolveTransitousCountries(options.countries).values;
          if (options.preview) {
            const plan = previewCliDataUpdate({ region, countries });
            log.info(JSON.stringify(plan, null, 2));
            return;
          }
          const receipt = await runCliDataUpdate({
            region,
            countries,
            allowTransitRestart: options.allowTransitRestart,
            failFast: options.failFast === true,
            transport: createCliTransport(),
          });
          if (receipt.phase === "empty") log.info("No source data or prepared builds selected.");
          else if (receipt.phase === "complete")
            log.ok(
              "Data prepared and linked. Run openmapx check to verify serving engines. For changed Valhalla inputs, review openmapx data activate-valhalla during maintenance. Tachyon refreshes separately.",
            );
          else log.info("Source data complete; preparing graph builds");
        } catch (error) {
          log.err(`update failed: ${(error as Error).message}`);
          completeCliCommand(1);
        }
      },
    );

  data
    .command("convert <kind> [region]")
    .description(
      "Derive a secondary format from an existing download (kind: overpass — converts OSM PBF → OSM BZ2 for Overpass)",
    )
    .action(async (kind: string, region: string | undefined) => {
      const transport = createCliTransport();
      try {
        if (kind === "overpass") {
          const resolvedRegion = resolveOverpassRegion(region);
          if (resolvedRegion.sourceEnv) {
            log.dim(`using region "${resolvedRegion.value}" from $${resolvedRegion.sourceEnv}`);
          }
          if (!resolvedRegion.value)
            throw Error("Overpass conversion requires a configured region");
          const status = await runCliDataStep(
            { kind: "convert-overpass", region: resolvedRegion.value },
            transport,
          );
          if (status.result?.kind !== "convert-overpass")
            throw Error("Conversion execution result is unavailable");
          log.ok(
            `Converted ${(status.result.sizeBytes / 1e9).toFixed(2)} GB; execution ${status.id}`,
          );
        } else {
          log.err(`Unknown kind: ${kind} (use: overpass)`);
          completeCliCommand(1);
        }
      } catch (err) {
        log.err(`convert failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("link")
    .description(
      "Re-render the compose plan from the current service selection, then apply + prune the hardlink plan (keeps consumer dirs in sync with producer data)",
    )
    .action(async () => {
      try {
        // Always render first so the plan file reflects the current
        // service-selection. Running against a stale plan silently links
        // dirs the operator no longer wants.
        const rendered = await renderComposeForRepo({});
        for (const warning of rendered.selectionWarnings) log.warn(warning);
        logAppliedHardlinks(await applyGeneratedHardlinks({ prune: true, requirePlan: true }));
      } catch (err) {
        log.err(`link failed: ${(err as Error).message}`);
        completeCliCommand(1);
      }
    });

  data
    .command("sync")
    .description("Start a transactional transit-source sync")
    .option(
      "--countries <list>",
      `Comma-separated country codes (default: $${TRANSITOUS_COUNTRIES_ENV})`,
    )
    .action(async (options: { countries?: string }) => {
      try {
        await runTransitSync(createCliTransport(), options);
      } catch (err) {
        log.err(`sync failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  const searchIndex = data
    .command("search-index")
    .description("Build and inspect the local OSM alias/acronym search index");

  searchIndex
    .command("build [region]")
    .description(`Build the OSM search index (region defaults to $${OPENMAPX_REGION_ENV})`)
    .action(async (region: string | undefined) => {
      const resolvedRegion = resolveOsmRegion(region);
      if (resolvedRegion.sourceEnv) {
        log.dim(`using region "${resolvedRegion.value}" from $${resolvedRegion.sourceEnv}`);
      }
      if (!resolvedRegion.value) {
        log.err(
          `search-index build requires a region (for example europe/germany) or $${OPENMAPX_REGION_ENV}`,
        );
        completeCliCommand(1);
        return;
      }
      try {
        const status = await runCliDataStep(
          { kind: "search-index-build", region: resolvedRegion.value },
          createCliTransport(),
        );
        log.ok(`Search index published for ${resolvedRegion.value}; execution ${status.id}`);
      } catch (err) {
        log.err(`search-index build failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  searchIndex
    .command("status")
    .description("Show the active OSM search-index snapshot")
    .action(async () => {
      try {
        const status = dm.unwrapDataManagerResponse(
          await dm.getSearchIndexStatus({ transport: createCliTransport() }),
        );
        console.log(
          table(
            [
              { key: "field", header: "Field" },
              { key: "value", header: "Value" },
            ],
            [
              { field: "Region", value: status.region },
              { field: "Status", value: status.status },
              { field: "Stale", value: status.stale ? "yes" : "no" },
              { field: "Building", value: status.building ? "yes" : "no" },
              { field: "Epoch", value: status.epoch ?? "—" },
              { field: "Places", value: String(status.placeCount) },
              { field: "Terms", value: String(status.termCount) },
              { field: "Source fingerprint", value: status.sourceFingerprint ?? "—" },
              { field: "Started", value: status.startedAt ?? "—" },
              { field: "Published", value: status.publishedAt ?? "—" },
              { field: "Last error", value: status.lastError ?? "—" },
            ],
          ),
        );
      } catch (err) {
        log.err(`search-index status failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  const notablePlaces = data
    .command("notable-places")
    .description("Build and inspect the Wikidata index of places known beyond their town");

  notablePlaces
    .command("build")
    .description("Fetch the notable places from Wikidata and publish them for search")
    .action(async () => {
      try {
        const status = await runCliDataStep({ kind: "notable-places-build" }, createCliTransport());
        log.ok(`Notable places published; execution ${status.id}`);
      } catch (err) {
        log.err(`notable-places build failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  notablePlaces
    .command("status")
    .description("Show the published notable-places snapshot")
    .action(async () => {
      try {
        const status = dm.unwrapDataManagerResponse(
          await dm.getNotablePlacesStatus({ transport: createCliTransport() }),
        );
        console.log(
          table(
            [
              { key: "field", header: "Field" },
              { key: "value", header: "Value" },
            ],
            [
              { field: "Status", value: status.status },
              { field: "Building", value: status.building ? "yes" : "no" },
              { field: "Places", value: String(status.placeCount) },
              { field: "Names", value: String(status.nameCount) },
              { field: "Min sitelinks", value: String(status.minSitelinks ?? "—") },
              { field: "Source", value: status.source ?? "—" },
              { field: "Epoch", value: status.epoch ?? "—" },
              { field: "Published", value: status.publishedAt ?? "—" },
              { field: "Last error", value: status.lastError ?? "—" },
            ],
          ),
        );
      } catch (err) {
        log.err(`notable-places status failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  const source = data.command("source").description("Manage desired transit source state");

  source
    .command("list")
    .description("List requested and active transit sources")
    .action(async () => {
      try {
        const result = dm.unwrapDataManagerResponse(
          await dm.getTransitSources(
            {
              limit: 500,
            },
            { transport: createCliTransport() },
          ),
        );
        console.log(
          table(
            [
              { key: "id", header: "Source" },
              { key: "origin", header: "Origin" },
              { key: "region", header: "Region" },
              { key: "state", header: "State" },
            ],
            result.sources.map((entry) => ({
              id: entry.id,
              origin: entry.origin,
              region: entry.region,
              state: `${entry.requested ? "requested" : "disabled"}/${entry.active ? "active" : "inactive"} (${entry.lifecycle})`,
            })),
          ),
        );
      } catch (err) {
        log.err(`source list failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  source
    .command("add <url>")
    .description("Add an operator source and start a transactional sync")
    .requiredOption("--name <name>", "Safe display name")
    .requiredOption("--region <region>", "Source region (for example de-be)")
    .requiredOption("--attribution <text>", "Required attribution text")
    .option("--license-spdx <id>", "SPDX license identifier")
    .option("--license-url <url>", "License URL")
    .action(
      async (
        url: string,
        options: {
          name: string;
          region: string;
          attribution: string;
          licenseSpdx?: string;
          licenseUrl?: string;
        },
      ) => {
        if (!options.licenseSpdx && !options.licenseUrl) {
          log.err("source add requires --license-spdx or --license-url");
          completeCliCommand(1);
        }
        try {
          const result = dm.unwrapDataManagerResponse(
            await dm.addTransitSource(
              {
                expectedSourceRevision: dm.unwrapDataManagerResponse(
                  await dm.getTransitSources(undefined, { transport: createCliTransport() }),
                ).sourceRevision,
                url,
                name: options.name,
                region: options.region,
                license: {
                  attribution: options.attribution,
                  ...(options.licenseSpdx ? { spdxIdentifier: options.licenseSpdx } : {}),
                  ...(options.licenseUrl ? { url: options.licenseUrl } : {}),
                },
              },
              { transport: createCliTransport() },
            ),
          );
          log.ok(`Source ${result.sourceId} queued: jobId=${result.jobId}`);
        } catch (err) {
          log.err(`source add failed: ${(err as Error).message}`);
          dataManagerHint();
          completeCliCommand(1);
        }
      },
    );

  source
    .command("remove <sourceId>")
    .description("Remove operator source metadata and start a transactional sync")
    .option("--yes", "Confirm without the interactive prompt")
    .action(async (sourceId: string, options: { yes?: boolean }) => {
      if (
        !(await confirmDeletion(
          `Delete the saved metadata of transit source ${sourceId}?`,
          options.yes,
        ))
      )
        return;
      try {
        const result = dm.unwrapDataManagerResponse(
          await dm.removeTransitSource(
            sourceId,
            {
              expectedSourceRevision: dm.unwrapDataManagerResponse(
                await dm.getTransitSources(undefined, { transport: createCliTransport() }),
              ).sourceRevision,
            },
            { transport: createCliTransport() },
          ),
        );
        log.ok(`Source ${result.sourceId} removal queued: jobId=${result.jobId}`);
      } catch (err) {
        log.err(`source remove failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  source
    .command("disable <sourceId>")
    .description("Reversibly disable a source and start a transactional sync")
    .action(async (sourceId: string) => {
      try {
        const expectedSourceRevision = dm.unwrapDataManagerResponse(
          await dm.getTransitSources(undefined, { transport: createCliTransport() }),
        ).sourceRevision;
        const result = dm.unwrapDataManagerResponse(
          await dm.disableTransitSource(
            sourceId,
            { expectedSourceRevision },
            { transport: createCliTransport() },
          ),
        );
        log.ok(`Source ${result.sourceId} disable queued: jobId=${result.jobId}`);
      } catch (err) {
        log.err(`source disable failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  source
    .command("enable <sourceId>")
    .description("Re-enable a retained source and start a transactional sync")
    .action(async (sourceId: string) => {
      try {
        const result = dm.unwrapDataManagerResponse(
          await dm.enableTransitSource(
            sourceId,
            {
              expectedSourceRevision: dm.unwrapDataManagerResponse(
                await dm.getTransitSources(undefined, { transport: createCliTransport() }),
              ).sourceRevision,
            },
            { transport: createCliTransport() },
          ),
        );
        log.ok(`Source ${result.sourceId} enable queued: jobId=${result.jobId}`);
      } catch (err) {
        log.err(`source enable failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("clean <target>")
    .description(
      "Remove producer and consumer files for a data type, alias (e.g. osm, fonts) or all known types",
    )
    .option("--yes", "Confirm without the interactive prompt")
    .action(async (target: string, options: { yes?: boolean }) => {
      if (!(await confirmDeletion(`Delete local data for ${target}?`, options.yes))) return;
      try {
        const { plan, statePrune, result } = await withHostTargets(
          { kind: "data.clean", targets: "all" },
          async () => {
            const plan = await planDataCleanup(target);
            const statePrune = pruneDataManagerStateForCleanup(plan);
            const result = applyDataCleanup(plan);
            return { plan, statePrune, result };
          },
        );
        const shouldReloadDatasets = statePrune.updated || (plan.all && result.removedPaths > 0);

        if (result.removedPaths === 0 && !statePrune.updated) {
          log.info(`Nothing to clean for ${target}`);
          return;
        }

        if (result.removedPaths > 0) {
          const label = plan.all ? "all known data types" : plan.normalizedTypes.join(", ");
          log.ok(
            `Cleaned ${label}: removed ${result.removedPaths} path(s), ${result.removedFiles} file(s), ${formatBytes(result.removedBytes)}`,
          );
        } else {
          log.ok(`No files removed for ${target}; pruned stale dataset metadata`);
        }

        if (result.removedPaths > 0) {
          for (const path of plan.paths.slice(0, 6)) {
            log.dim(`target: ${path}`);
          }
          if (plan.paths.length > 6) {
            log.dim(`... plus ${plan.paths.length - 6} more path(s)`);
          }
        }
        if (shouldReloadDatasets) {
          try {
            const transport = createCliTransport();
            const reloaded = dm.unwrapDataManagerResponse(await dm.reloadDatasets({ transport }));
            log.dim(
              `Reloaded data-manager dataset cache (${reloaded.datasets} dataset${reloaded.datasets === 1 ? "" : "s"})`,
            );
          } catch {
            log.dim(
              "Local datasets were cleaned. If data-manager is running, restart it to refresh in-memory /datasets.",
            );
          }
        }
        if (statePrune.updated) {
          log.dim(
            `Pruned ${statePrune.removedDatasets} dataset entr${statePrune.removedDatasets === 1 ? "y" : "ies"} from ${statePrune.statePath}`,
          );
        }
      } catch (err) {
        log.err(`clean failed: ${(err as Error).message}`);
        completeCliCommand(1);
      }
    });

  data
    .command("overture-sync [region]")
    .description("Atomically refresh Overture places and rebuild regional OSM links")
    .action(async (region: string | undefined) => {
      const transport = createCliTransport();
      const resolvedRegion = region || process.env.OPENMAPX_REGION || "europe/germany/berlin";
      try {
        log.dim(`Refreshing Overture places for "${resolvedRegion}"…`);
        const status = await runCliDataStep(
          { kind: "overture-sync", region: resolvedRegion },
          transport,
        );
        log.ok(`Overture active for ${resolvedRegion}; execution ${status.id}`);
      } catch (err) {
        log.err(`overture-sync failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("overture-pull [region]")
    .description("Pull Overture Maps places parquet for a region from S3")
    .action(async (region: string | undefined) => {
      const transport = createCliTransport();
      const resolvedRegion = region || process.env.OPENMAPX_REGION || "europe/germany/berlin";
      try {
        log.dim(`Pulling Overture places for "${resolvedRegion}"…`);
        await runCliDataStep({ kind: "overture-pull", region: resolvedRegion }, transport);
        log.ok(`Overture pull complete for "${resolvedRegion}"`);
      } catch (err) {
        log.err(`overture-pull failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("overture-ingest [region]")
    .description("Ingest the latest completed local Overture partition into PostGIS for a region")
    .action(async (region: string | undefined) => {
      const transport = createCliTransport();
      const resolvedRegion = region || process.env.OPENMAPX_REGION || "europe/germany/berlin";
      try {
        log.dim(`Ingesting Overture places for "${resolvedRegion}"…`);
        await runCliDataStep({ kind: "overture-ingest", region: resolvedRegion }, transport);
        log.ok(`Overture ingest complete for "${resolvedRegion}"`);
      } catch (err) {
        log.err(`overture-ingest failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("overture-conflate [region]")
    .description("Resume the durable OSM extraction and Overture link rebuild")
    .option("--restart", "Discard saved phases and restart from OSM extraction")
    .action(async (region: string | undefined, options: { restart?: boolean }) => {
      const transport = createCliTransport();
      const resolvedRegion = region || process.env.OPENMAPX_REGION || "europe/germany/berlin";
      try {
        log.dim(`Running Overture conflation for "${resolvedRegion}"…`);
        const status = await runCliDataStep(
          { kind: "overture-conflate", region: resolvedRegion, restart: options.restart === true },
          transport,
        );
        log.ok(`Overture conflation complete for ${resolvedRegion}; execution ${status.id}`);
      } catch (err) {
        log.err(`overture-conflate failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("overture-status")
    .description("Show the installed Overture release and durable conflation phase")
    .action(async () => {
      const transport = createCliTransport();
      try {
        const result = dm.unwrapDataManagerResponse(await dm.getOvertureStatus({ transport }));
        console.log(JSON.stringify(result, null, 2));
      } catch (err) {
        log.err(`overture-status failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("overture-extract [region]")
    .description("Extract OSM POIs from the local PBF and write them to overture_places.osm_pois")
    .action(async (region: string | undefined) => {
      const transport = createCliTransport();
      const resolvedRegion = region || process.env.OPENMAPX_REGION || "europe/germany/berlin";
      try {
        log.dim(`Extracting OSM POIs for "${resolvedRegion}"…`);
        await runCliDataStep({ kind: "overture-extract", region: resolvedRegion }, transport);
        log.ok(`OSM POI extraction complete for "${resolvedRegion}"`);
      } catch (err) {
        log.err(`overture-extract failed: ${(err as Error).message}`);
        dataManagerHint();
        completeCliCommand(1);
      }
    });

  data
    .command("generate-api-keys")
    .description(
      "Generate the Transitous API-key template at infra/docker/secrets/transitous-api-keys/api-keys.json",
    )
    .option(
      "--output <path>",
      "Override output path (default: infra/docker/secrets/transitous-api-keys/api-keys.json)",
    )
    .option("--proposal <id>", "Use this retained paired proposal instead of active pins")
    .action(async (options: { output?: string; proposal?: string }) => {
      try {
        log.dim("Reading pinned Transitous catalog and scanning feeds that require API keys...");
        const result = await generateTransitousApiKeys({
          outputPath: options.output,
          proposalId: options.proposal,
        });
        const preserved =
          result.preservedCount > 0
            ? ` (${result.preservedCount} existing value${result.preservedCount === 1 ? "" : "s"} preserved)`
            : "";
        log.ok(
          `Generated ${result.outputPath} with ${result.requiredCount} API-key slot${result.requiredCount === 1 ? "" : "s"}${preserved}`,
        );
        if (result.droppedCount > 0) {
          log.warn(
            `Dropped ${result.droppedCount} stale key${result.droppedCount === 1 ? "" : "s"} no longer required by the current Transitous catalog`,
          );
        }
        log.dim("Fill in missing values, then run: openmapx data sync");
      } catch (err) {
        log.err(`generate-api-keys failed: ${(err as Error).message}`);
        completeCliCommand(1);
      }
    });

  data
    .command("status")
    .description("Show downloaded datasets and sizes")
    .option("--offline", "Scan infra/docker/data directly instead of querying data-manager")
    .action(async (options: { offline?: boolean }) => {
      if (options.offline) {
        printOfflineStatus();
        return;
      }

      const transport = createCliTransport();
      try {
        const { datasets } = dm.unwrapDataManagerResponse(await dm.getDatasets({ transport }));
        printDataManagerStatusTable(datasets);
      } catch (err) {
        log.warn(
          `status API unavailable (${(err as Error).message}); falling back to filesystem scan`,
        );
        printOfflineStatus();
      }
    });
}
