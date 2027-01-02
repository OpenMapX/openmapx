import { lstatSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import { loadConfiguredResourceAuthority } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { integrationConfigEnvName } from "@openmapx/core/services/config-env-names";
import {
  ONLINE_INTEGRATIONS_ENV,
  RECOMMENDED_ONLINE_SERVICES,
} from "@openmapx/core/services/online-integrations";
import { assertCliExecutionAvailable } from "./execution-deadline";
import { openUpdateRefusal } from "./open-update-guard";
import { availableBytes } from "./openfreemap-download";
import { log } from "./output";
import { changeTachyon, UnrecognizedTachyonSources, withTachyonWriter } from "./tachyon";
import { tachyonCatalog } from "./tachyon-registry";

export interface SetupOptions {
  map?: string;
  search?: string;
  routing?: string;
  region?: string;
  guided?: boolean;
  dryRun?: boolean;
  downloadTachyon?: boolean;
  /** Undefined follows the default: yes, unless only local queries are allowed. */
  notablePlaces?: boolean;
  /** `recommended`, `none` or, undecided, `later`. */
  online?: string;
}

/** Builds the index when it is missing and refreshes it on the first of each month. */
const NOTABLE_PLACES_MONTHLY = "0 2 1 * *";

export function assertFreshSetup(instance: string) {
  const parent = lstatSync(join(instance, "infra"), { throwIfNoEntry: false });
  if (
    parent &&
    (!parent.isDirectory() || lstatSync(join(instance, "infra/docker"), { throwIfNoEntry: false }))
  )
    throw Error(
      "Provider setup requires a fresh instance. Leave existing data and configuration in place and use Admin or the host commands.",
    );
}

type Question = (message: string) => Promise<string>;

function authority(region: string | undefined) {
  const { OPENMAPX_ALLOWED_REGIONS: regions, OPENMAPX_ALLOWED_COUNTRIES: countries } = process.env;
  const allowed = loadConfiguredResourceAuthority({
    OPENMAPX_ALLOWED_REGIONS: regions ?? region ?? "",
    OPENMAPX_ALLOWED_COUNTRIES: countries ?? "",
  });
  if (region && (region === "planet" || !region.includes("/") || !allowed.regions.has(region)))
    throw Error(
      "Select one regional extract such as europe/netherlands within OPENMAPX_ALLOWED_REGIONS.",
    );
  return {
    OPENMAPX_ALLOWED_REGIONS: [...allowed.regions].join(","),
    OPENMAPX_ALLOWED_COUNTRIES: [...allowed.countries].join(","),
  };
}

/** The online services to switch on, or undefined while the choice is left to Admin. */
async function onlineServices(
  choice: string | undefined,
  localOnly: boolean,
  ask?: Question,
): Promise<typeof RECOMMENDED_ONLINE_SERVICES | undefined> {
  if (choice !== undefined && !["recommended", "none", "later"].includes(choice))
    throw Error("Choose --online recommended, none or later");
  if (localOnly) {
    if (choice === "recommended") throw Error("Local queries blocks online services");
    return [];
  }
  if (choice === "recommended") return RECOMMENDED_ONLINE_SERVICES;
  if (choice === "none") return [];
  if (choice === "later" || !ask) return undefined;
  log.info("Recommended online services. This server asks them, without an account:");
  for (const { feature, recipient } of RECOMMENDED_ONLINE_SERVICES)
    log.info(`  ${feature}. ${recipient}`);
  const answer = (await ask("Switch them on? [all / choose / none] ")) || "all";
  if (["all", "yes", "y"].includes(answer)) return RECOMMENDED_ONLINE_SERVICES;
  if (["none", "no", "n"].includes(answer)) return [];
  if (answer !== "choose") throw Error("Answer all, choose or none");
  const chosen: (typeof RECOMMENDED_ONLINE_SERVICES)[number][] = [];
  for (const service of RECOMMENDED_ONLINE_SERVICES)
    if (/^(|yes|y)$/.test(await ask(`${service.feature}? [Y/n] `))) chosen.push(service);
  return chosen;
}

async function preview(instance: string, options: SetupOptions, ask?: Question) {
  const map =
    (options.map ??
      (await ask?.(
        "Map [openfreemap sends IP and viewed area to OpenFreeMap / local blocks third-party queries / later] ",
      ))) ||
    "later";
  const search = (
    (options.search ??
      (await ask?.(
        "Search [two-letter country to read the catalogue from ghcr.io / hosted / later] ",
      ))) ||
    "later"
  ).toLowerCase();
  const routing =
    (options.routing ?? (await ask?.("Routing [local / hosted / later] "))) || "later";
  const region =
    options.region ??
    (routing === "local"
      ? await ask?.(
          "Allow one regional extract for local routing [e.g. europe/netherlands, blank to defer] ",
        )
      : undefined);
  if (!["openfreemap", "local", "later"].includes(map))
    throw Error("Choose --map openfreemap, local or later");
  if (!["local", "hosted", "later"].includes(routing))
    throw Error("Choose --routing local, hosted or later");
  if (region && routing !== "local") throw Error("--region requires --routing local");
  const localOnly = map === "local" || process.env.DATA_USE_LOCAL_QUERIES_ONLY === "true";
  if (localOnly && [search, routing].includes("hosted"))
    throw Error("Local queries blocks hosted search and routing");
  const famousAnswer =
    options.notablePlaces === undefined
      ? await ask?.(
          `Famous places, so that "Matterhorn" finds the mountain? Downloads names from Wikidata through qlever.dev each month. No searches are sent there. ${localOnly ? "[y/N]" : "[Y/n]"} `,
        )
      : undefined;
  const notablePlaces =
    options.notablePlaces ?? (famousAnswer ? /^(yes|y)$/.test(famousAnswer) : !localOnly);
  const online = await onlineServices(options.online, localOnly, ask);
  const country = search !== "hosted" && search !== "later" ? search : undefined;
  if (country && !/^[a-z]{2}$/.test(country))
    throw Error("Choose --search with one two-letter country code, hosted or later");
  if (options.downloadTachyon && !country)
    throw Error("--download-tachyon requires a two-letter --search country");
  if (country && process.env.OPENMAPX_ENABLED_SERVICES?.trim())
    throw Error(
      "OPENMAPX_ENABLED_SERVICES overrides service selection. Use the existing host commands to prepare Tachyon.",
    );
  const settings: Record<string, string> = {
    ...authority(region || undefined),
    NOTABLE_PLACES_REFRESH_CRON: notablePlaces ? NOTABLE_PLACES_MONTHLY : "off",
  };
  if (map === "openfreemap") {
    settings.BASEMAP_PROVIDER = "openfreemap";
    log.info(
      "Map available after startup. Visitor IP and viewed area go to OpenFreeMap for vectors and fonts.",
    );
  } else if (map === "local") {
    settings.DATA_USE_LOCAL_QUERIES_ONLY = "true";
    log.info(
      "Local queries enabled. Third-party maps and requests are blocked. Prepare local tiles before use. Host downloads remain separate.",
    );
  } else log.info("Map deferred. Choose a tile provider in Admin.");
  log.info("No satellite basemap or terrain selected.");
  if (online?.length) {
    settings[ONLINE_INTEGRATIONS_ENV] = online.flatMap(({ entries }) => entries).join(",");
    log.info(
      `Online services switched on: ${online.map(({ feature }) => feature).join(", ")}. Each has its own switch in Admin → Integrations.`,
    );
  } else
    log.info(
      localOnly
        ? "Online services stay off."
        : "No online services switched on. Choose them in Admin → Integrations.",
    );
  log.info(
    notablePlaces
      ? "Famous places: once started, Data Manager downloads names and positions from Wikidata through qlever.dev, then monthly. qlever.dev sees the server IP and domain, never searches."
      : "Famous places left out: a search far from a landmark may prefer a street or shop of its name. Build the index later under Data → Search & places.",
  );
  if (search === "hosted") {
    settings[integrationConfigEnvName("geocoding", "providerOrder")] = "geocoding-photon";
    settings[integrationConfigEnvName("geocoding-photon", "overpassChMode")] = "primary";
    log.info(
      "Search and autocomplete send text and location bias to api.overpass.ch. In Admin → Integrations → Photon Geocoding, save a dedicated key of a paid geocoding plan. Search stays off until then. Reverse lookup remains off.",
    );
  } else if (!country) log.info("Search deferred. No index or account selected.");
  if (routing !== "later")
    settings[integrationConfigEnvName("routing", "providerOrder")] = "routing-valhalla";
  if (routing === "hosted") {
    settings[integrationConfigEnvName("routing-valhalla", "overpassChMode")] = "primary";
    log.info(
      "Basic directions send waypoints and route options to api.overpass.ch. In Admin → Integrations → Valhalla Routing, save a separate key of a paid routing plan. Directions stay off until then.",
    );
  } else if (routing === "local") {
    if (region) settings.OPENMAPX_REGION = region;
    log.info(
      region
        ? `Local directions need a Valhalla graph. After Data Manager starts, review space and run openmapx data download osm ${region}, then prepare Valhalla.`
        : "Local directions need an authorized extract and a Valhalla graph. No regional download selected.",
    );
  } else log.info("Routing deferred. No graph or account selected.");
  log.info(
    "These settings in infra/docker/.env override Admin, except for the online services. No regional imports or service starts run during setup.",
  );
  for (const [key, value] of Object.entries(settings)) {
    if (
      process.env[key] !== undefined &&
      process.env[key] !== value &&
      !key.startsWith("OPENMAPX_ALLOWED_")
    )
      throw Error(`The shell sets ${key} differently. Resolve the override before continuing.`);
    log.info(`${key}=${value}`);
  }
  let indexes: Awaited<ReturnType<typeof tachyonCatalog>> | undefined;
  if (country) {
    log.info(
      `Reading the Tachyon catalogue from GitHub Container Registry. Downloading reveals the host IP and selected indexes to GitHub. Requested addresses in ${country.toUpperCase()} and towns worldwide. Active coverage unknown until verified by openmapx check.`,
    );
    indexes = await tachyonCatalog([country, "world"]).catch(() => {
      throw Error(
        "Could not verify the Tachyon catalogue for the selected country and worldwide towns. Retry or use --search later.",
      );
    });
    const bytes = indexes.reduce((sum, index) => sum + index.bytes, 0);
    const reserve = 5 * 1024 ** 3;
    const mib = (n: number) => Math.ceil(n / 1024 ** 2);
    log.info(
      `Download ${mib(bytes)} MiB. Initial space including reserve ${mib(bytes + reserve)} MiB. Allow ${mib(3 * bytes + reserve)} MiB for staged updates with rollback at the current size.`,
    );
    if (availableBytes(instance) < bytes + reserve)
      throw Error("Not enough space for Tachyon plus the 5 GiB reserve");
  }
  const download = Boolean(
    country &&
      (options.downloadTachyon ||
        (ask &&
          !options.dryRun &&
          /^(yes|y)$/.test(
            await ask("Download both indexes and select Tachyon for first startup? [y/N] "),
          ))),
  );
  if (country)
    log.info(
      download
        ? "Install the reviewed indexes and select Tachyon for first startup."
        : `Search pending. To continue, run openmapx data tachyon download ${country} world and openmapx services enable tachyon before startup.`,
    );
  if (options.dryRun) {
    log.info("Preview only. No instance changes or index downloads.");
    return;
  }
  if (ask && !/^(yes|y)$/.test(await ask("Create this instance with the choices above? [y/N] "))) {
    log.info("Cancelled. No changes made.");
    return;
  }
  return { settings, download: download && country && indexes ? { country, indexes } : undefined };
}

export async function planSetup(instance: string, options: SetupOptions) {
  assertFreshSetup(instance);
  if (!options.guided) return preview(instance, options);
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error(
      "Guided setup needs a terminal. Use --map, --search, --routing and --online for a scripted install.",
    );
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await preview(instance, options, async (message) =>
      (await terminal.question(message)).trim().toLowerCase(),
    );
  } finally {
    terminal.close();
  }
}

export async function prepareSearch(
  infraDir: string,
  download: { country: string; indexes: Awaited<ReturnType<typeof tachyonCatalog>> },
) {
  const { country, indexes } = download;
  try {
    await withTachyonWriter(infraDir, "download", async (cancel) => {
      await changeTachyon(infraDir, "download", [country, "world"], false, indexes, cancel);
      const release = await services.acquireConfigurationOwnership(infraDir);
      try {
        assertCliExecutionAvailable();
        const refusal = openUpdateRefusal(infraDir, "services enable");
        if (refusal) throw Error(refusal);
        const file = services.readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024);
        if (!file) throw Error("The new instance environment is missing.");
        const env = parseEnv(file.toString());
        const desired = services.readDesiredSelection(infraDir, env);
        if (desired.source !== "default" || services.currentConfigurationGeneration(infraDir))
          throw Error("The service selection changed.");
        services.writeServiceSelectionFile(infraDir, [...desired.roots, "tachyon"]);
      } finally {
        release();
      }
    });
    log.ok(
      "Both indexes installed. Tachyon selected for first startup. Verify loaded coverage with openmapx check after starting services.",
    );
  } catch (error) {
    const created = "The instance was created. You can continue setting up the map.";
    if (error instanceof UnrecognizedTachyonSources) throw Error(`${created} ${error.message}`);
    throw Error(
      `${created} Check openmapx control status and openmapx data tachyon status before retrying with openmapx data tachyon download ${country} world and openmapx services enable tachyon.`,
    );
  }
}
