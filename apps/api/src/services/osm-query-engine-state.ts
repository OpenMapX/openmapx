import type { CoveragePolygon } from "@openmapx/core/coverage";
import type { ListedDataset } from "@openmapx/core/data-manager-contracts";
import { services } from "@openmapx/core/server";
import {
  type ActiveCoverage,
  type CoverageBuild,
  coverageFor,
  type ServingGeneration,
  sameServingGeneration,
} from "@openmapx/core/utils/osm-query-state";
import {
  parseOsmQueryEngineSeed,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { z } from "zod";
import { dispatchEngineRequest } from "../utils/engine-request";
import { fetchDataManagerDatasets, fetchDatasetInventory } from "./osm-extract";
import { policyChanged, providerNamespace, revalidateProviderAccess } from "./provider-access";
import { resolveSettingValues } from "./settings";
import { regionalDataset } from "./tileserver-regional";

let readRegistry:
  | (() =>
      | {
          services: services.LoadedService[];
          appliedIds: ReadonlySet<string>;
          selectionVerified: boolean;
          engineSeed?: Array<{ serviceId: string; port: number }>;
        }
      | undefined)
  | undefined;
/** The registry installs its live reader without an import cycle. */
export function setOsmQueryRegistryReader(reader: NonNullable<typeof readRegistry>): void {
  readRegistry = reader;
}
let settings = { primaryEngine: "auto", allowPublicOverpass: false };

let refreshVersion = 0;
let readFailed = false;

export function didOsmQuerySettingsReadFail(): boolean {
  return readFailed;
}

/** A migration can commit settings even if applying them on the host fails. */
export async function withOsmQuerySettingsWrite<T>(
  keys: string[],
  save: () => Promise<T>,
  warn: (error: unknown) => void,
): Promise<T> {
  try {
    return await save();
  } finally {
    if (keys.some((key) => key.startsWith("osmQuery."))) await loadOsmQuerySettings().catch(warn);
  }
}

/** Invalidate selection immediately. Only the newest successful snapshot can restore it. */
export async function loadOsmQuerySettings(): Promise<void> {
  const version = ++refreshVersion;
  settings.allowPublicOverpass = false;
  recomputeOsmQueryEngineState();
  const values = await resolveSettingValues([
    "osmQuery.primaryEngine",
    "osmQuery.allowPublicOverpass",
  ]).catch((error: unknown) => {
    if (version === refreshVersion) readFailed = true;
    throw error;
  });
  if (version !== refreshVersion) return;
  readFailed = false;
  settings = {
    primaryEngine: values["osmQuery.primaryEngine"] as string,
    allowPublicOverpass: false,
  };
  recomputeOsmQueryEngineState();
}

export function recomputeOsmQueryEngineState(): void {
  const registry = readRegistry?.();
  const seed = registry ? registry.engineSeed : parseOsmQueryEngineSeed(process.env);
  const state = services.osmQueryEngineStateFor(
    registry?.services ?? [],
    registry?.appliedIds ?? new Set(seed?.map(({ serviceId }) => serviceId)),
    {
      ...settings,
      selectionVerified: registry?.selectionVerified ?? false,
    },
    seed,
  );
  setOsmQueryEngineState({
    ...state,
    dispatch: dispatchEngineRequest,
    extractCoverage,
    motisCoverage,
    observeCoverage: serving.observe,
    confirmServingGeneration,
    policyRevision: providerNamespace,
    confirmPolicy: async (revision) => {
      await revalidateProviderAccess();
      return !policyChanged() && revision === providerNamespace();
    },
  });
}

// The inventory is an input summary only. Even Regol can keep an earlier
// hardlink or an in-memory index after a different PBF is staged.
let extractCoverage: readonly CoveragePolygon[] | undefined;
let motisCoverage: readonly CoveragePolygon[] | undefined;
let coverageReadFailed = false;
export const COVERAGE_REFRESH_MS = 10 * 60_000;
let coverageVersion = 0;
/**
 * The boundary of the record data-manager marks as the current extract.
 * Unknown when none is marked, or when that record has no boundary (planet,
 * a file not from Geofabrik, or one downloaded before its boundary was
 * recorded).
 */
export function osmExtractCoverage(
  datasets: readonly ListedDataset[],
  mark: "current" | "motisCurrent" = "current",
): CoveragePolygon[] | undefined {
  const current = datasets.filter((dataset) => dataset.type === "osm-pbf" && dataset[mark]);
  const boundary = current.length === 1 ? current[0]?.osmBoundary : undefined;
  return boundary ? [boundary] : undefined;
}

/**
 * Refresh the local inventory display. When data-manager cannot be
 * reached the last coverage stays in place.
 */
export async function refreshOsmQueryEngineCoverage(
  log: { warn(error: unknown, message: string): void },
  read: () => Promise<readonly ListedDataset[]> = fetchDataManagerDatasets,
): Promise<void> {
  const version = ++coverageVersion;
  let datasets: readonly ListedDataset[];
  try {
    datasets = await read();
  } catch (error) {
    if (version !== coverageVersion) return;
    if (!coverageReadFailed)
      log.warn(
        error,
        "OSM extract coverage could not be read from data-manager. Keeping the last.",
      );
    coverageReadFailed = true;
    recomputeOsmQueryEngineState();
    return;
  }
  if (version !== coverageVersion) return;
  coverageReadFailed = false;
  extractCoverage = osmExtractCoverage(datasets);
  motisCoverage = osmExtractCoverage(datasets, "motisCurrent");
  recomputeOsmQueryEngineState();
}

const graphStatus = z.object({
  openmapx_osm: z.object({
    state: z.enum(["current", "changed"]),
    coverage: z.strictObject({
      generation: z.uuid(),
      artifactDigest: z.string().regex(/^[a-f0-9]{64}$/),
      boundaryDigest: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  }),
});
const unknown = { state: "unknown", reason: "unconfirmed" } as const;
const PROBE_TIMEOUT = 1500;
const OBSERVATION_MS = 60_000;

function managedEndpoint(id: string) {
  const registry = readRegistry?.();
  const entry = registry?.services.find((s) => s.manifest.id === id);
  const port = entry?.manifest.container.expose?.[0];
  return registry?.selectionVerified &&
    registry.appliedIds.has(id) &&
    entry?.isBuiltIn &&
    entry.enabled &&
    port
    ? `http://${services.serviceNetworkAlias(id)}:${port}`
    : null;
}

// A cancelled waiter leaves other concurrent readers running. Once the last
// waiter leaves, cancel the transport and evict even an unfinished request.
function inFlight<T>(load: (url: string, signal: AbortSignal) => Promise<T>) {
  const pending = new Map<string, { request: Promise<T>; abort: AbortController; count: number }>();
  return async (url: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    let entry = pending.get(url);
    if (!entry) {
      const abort = new AbortController();
      const request = load(
        url,
        AbortSignal.any([abort.signal, AbortSignal.timeout(PROBE_TIMEOUT)]),
      ).finally(() => {
        if (pending.get(url)?.abort === abort) pending.delete(url);
      });
      entry = { request, abort, count: 0 };
      pending.set(url, entry);
    }
    entry.count++;
    let cancel = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([entry.request, cancelled]);
    } finally {
      signal.removeEventListener("abort", cancel);
      if (!--entry.count && pending.get(url) === entry) {
        pending.delete(url);
        entry.abort.abort();
      }
    }
  };
}

export function createServingCoverageReader(
  selected: (id: string) => string | null,
  inventory: (signal: AbortSignal) => Promise<readonly CoverageBuild[]>,
  dispatch: typeof dispatchEngineRequest,
) {
  const builds = new Map<string, { record: CoverageBuild; until: number }>();
  const load = inFlight((_: string, signal) => inventory(signal));
  const probe = inFlight(async (url, signal) => {
    const response = await dispatch(
      url,
      { signal, method: "GET", cache: "no-store", headers: { "cache-control": "no-cache" } },
      true,
    );
    if (response.status !== 200) throw Error("No serving confirmation");
    return (await response.json()) as unknown;
  });
  async function read(
    serviceId: string,
    endpoint: string,
    signal: AbortSignal,
  ): Promise<{ artifactDigest: string; generation: string; boundaryDigest?: string } | undefined> {
    if (
      (serviceId !== "valhalla" && serviceId !== "tileserver") ||
      selected(serviceId) !== endpoint
    )
      return;
    const value = await probe(
      endpoint + (serviceId === "valhalla" ? "/status" : "/data.json"),
      signal,
    );
    signal.throwIfAborted();
    if (selected(serviceId) !== endpoint) return;
    return serviceId === "valhalla"
      ? graphStatus.safeParse(value).data?.openmapx_osm.coverage
      : regionalDataset(value);
  }
  async function observe(
    serviceId: string,
    endpoint: string,
    signal: AbortSignal,
  ): Promise<ActiveCoverage> {
    try {
      if (
        (serviceId !== "valhalla" && serviceId !== "tileserver") ||
        selected(serviceId) !== endpoint
      )
        return unknown;
      const cached = builds.get(serviceId);
      const cacheValid = !!cached && cached.until > Date.now();
      for (let attempt = 0; attempt < (cacheValid ? 2 : 1); attempt++) {
        let build = cacheValid && attempt === 0 ? cached.record : undefined;
        if (!build) {
          const matches = (await load(endpoint, signal)).filter(
            (record) => record.serviceId === serviceId,
          );
          if (matches.length !== 1 || !matches[0]) return unknown;
          build = matches[0];
          builds.set(serviceId, { record: build, until: Date.now() + COVERAGE_REFRESH_MS });
        }
        // Inventory loads may take seconds. Probe after that wait, never before.
        const live = await read(serviceId, endpoint, signal);
        if (!live) return unknown;
        const observed = coverageFor(serviceId, {
          build,
          live: {
            ...live,
            serviceId,
            boundaryDigest: live.boundaryDigest ?? build.boundaryDigest,
            expiresAt: Date.now() + OBSERVATION_MS,
          },
        });
        if (observed.state === "verified" || observed.reason !== "mismatch") return observed;
      }
    } catch {
      /* No response, disconnected caller or missing evidence. */
    }
    return unknown;
  }
  async function confirm(serviceId: string, expected: ServingGeneration, signal: AbortSignal) {
    try {
      const endpoint = selected(serviceId);
      if (!endpoint || serviceId !== expected.serviceId || expected.expiresAt <= Date.now())
        return false;
      const live = await read(serviceId, endpoint, signal);
      return !!live && sameServingGeneration(expected, { ...expected, ...live });
    } catch {
      return false;
    }
  }
  return { observe, confirm };
}

const serving = createServingCoverageReader(
  managedEndpoint,
  async (signal) => (await fetchDatasetInventory(signal)).coverageBuilds ?? [],
  dispatchEngineRequest,
);
export const confirmServingGeneration = serving.confirm;
export const observeServingCoverage = serving.observe;
