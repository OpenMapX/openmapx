import { artifactCopySpace } from "../../../../../packages/core/src/build-artifacts/copy-tree";
import { availableTransitBytes, sharedProducerBytes } from "./producer-capacity";

export { availableTransitBytes } from "./producer-capacity";

import { existsSync, lstatSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJsonSync } from "../../utils/atomic-write.js";
import { datasetIdFromArchive, GTFS_ARCHIVE_RE } from "./internal.js";
import { motisImportTimeoutMs } from "./motis-probe.js";
import { isTransitousHostname, type MotisOperationsPolicy } from "./operations-profile.js";
import { motisSlotPaths, readMotisSlotState } from "./slot-state.js";
import { writeTransitSourceManifest } from "./source-manifest.js";
import { streetInput } from "./street-input.js";
import type { StageFn, StageResult } from "./types.js";

const GIB = 1024 ** 3;

export interface MotisCapacityInput {
  freeDiskBytes: number;
  freeInodes?: number;
  slotMemoryGb: number;
  slotCpu: number;
  fileDescriptorLimit: number;
  buildTimeoutHours: number;
}

export interface MotisInputEstimate {
  feedCount: number;
  measuredCompressedBytes: number;
  compressedBytes: number;
  expandedGtfsBytes: number;
  importedMotisBytes: number;
  osmBytes: number;
  proxyCacheBytes: number;
  requiredDiskBytes: number;
  basis: "measured-and-conservative" | "conservative-defaults";
}

export interface MotisPreflightResult {
  ok: boolean;
  policy: MotisOperationsPolicy;
  estimate: MotisInputEstimate;
  capacity: MotisCapacityInput;
  blockers: string[];
  warnings: string[];
}

export interface RunMotisPreflightInput {
  policy: MotisOperationsPolicy;
  feedCount: number;
  measuredCompressedBytes?: number;
  unknownFeedCount?: number;
  sharedBytes?: number;
  osmBytes?: number;
  osmAvailable: boolean;
  capacity: MotisCapacityInput;
  selectedFeedIds?: string[];
  sourceUrls?: string[];
  selectedSources?: Array<{
    id: string;
    artifactId?: string;
    originUrl?: string;
    license?: Record<string, unknown>;
  }>;
}

function hasDeclaredLicense(license: Record<string, unknown> | undefined): boolean {
  if (!license) return false;
  return Object.values(license).some(
    (value) => (typeof value === "string" && value.trim().length > 0) || typeof value === "boolean",
  );
}

/** The producer and active slot can have different archives after a failed sync.
 * Use the larger observation, including GTFS/NeTEx mirror substitutions. */
export function measureTransitInputs(
  dataDir: string,
  sources: readonly { region: string; name: string }[],
  osmInput?: string,
) {
  const producer = join(dataDir, "gtfs");
  const active = readMotisSlotState(dataDir)?.activeSlot;
  const dirs = active ? [producer, motisSlotPaths(dataDir).slots[active]] : [producer];
  const selected = sources.map(({ region, name }) => `${region}_${name}`.toLowerCase());
  const sizes = new Map<string, number>(selected.map((key) => [key, 0] as const));
  const street = osmInput
    ? streetInput(dataDir, active ? motisSlotPaths(dataDir).slots[active] : undefined, osmInput)
    : undefined;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !GTFS_ARCHIVE_RE.test(entry.name)) continue;
      const key = datasetIdFromArchive(entry.name).toLowerCase();
      const previous = sizes.get(key);
      if (previous !== undefined)
        sizes.set(key, Math.max(previous, lstatSync(join(dir, entry.name)).size));
    }
  }
  let measuredCompressedBytes = 0;
  let unknownFeedCount = 0;
  for (const key of selected) {
    const bytes = sizes.get(key);
    if (bytes) measuredCompressedBytes += bytes;
    else unknownFeedCount++;
  }
  return {
    sharedBytes: sharedProducerBytes(dataDir),
    feedCount: sources.length,
    measuredCompressedBytes,
    unknownFeedCount,
    osmBytes: street?.stat.size,
    osmAvailable: street !== undefined,
    // A hard link changes ctime even when the input bytes stay immutable.
    streetIdentity: street
      ? [street.source, street.stat.dev, street.stat.ino, street.stat.size, street.stat.mtimeMs]
      : null,
  };
}

// Allow for a cold rebuild of timetable, street and address indexes even when
// the inactive slot happens to contain a reusable import cache.
function importBudget(compressed: number, osm: number) {
  const imported = 7 * compressed + 3 * osm;
  const proxy = Math.max(512 * 1024 ** 2, Math.ceil(compressed * 0.25));
  return { imported, proxy };
}

export function checkStagedImport(stagingDir: string, compressed: number, osm: number) {
  const { imported, proxy } = importBudget(compressed, osm);
  const required = Math.ceil((imported + proxy) * 1.2);
  const available = availableTransitBytes(statfsSync(stagingDir));
  if (available < required)
    throw Error(
      `Insufficient disk for staged MOTIS import: ${required} bytes required, ${available} available`,
    );
}

function estimateMotisInputs(input: RunMotisPreflightInput): MotisInputEstimate {
  const measured = Math.max(0, input.measuredCompressedBytes ?? 0);
  const unknown = input.unknownFeedCount ?? (measured ? 0 : input.feedCount);
  const compressed = measured + unknown * 25 * 1024 ** 2;
  const expanded = compressed * 4;
  const planet = input.policy.profile === "planet";
  const osm =
    input.osmBytes ??
    (planet ? 90 * GIB : input.osmAvailable || input.policy.osmInput ? 4 * GIB : 0);
  const { imported, proxy } = importBudget(compressed, osm);
  // Only new work needs free blocks. The live slot and retained copies already
  // occupy disk. Include a possible OSM copy when staging cannot hardlink it.
  const workspace = compressed + expanded + imported + osm + proxy;
  const shared = input.sharedBytes ?? 0;
  const floor = input.policy.resourceEnvelope.minimumDiskGb * GIB;
  const required = Math.max(
    shared + Math.max(workspace * 1.2, planet ? floor : 0),
    shared > 0 ? artifactCopySpace(shared, floor) : 0,
  );
  return {
    feedCount: input.feedCount,
    measuredCompressedBytes: measured,
    compressedBytes: compressed,
    expandedGtfsBytes: expanded,
    importedMotisBytes: imported,
    osmBytes: osm,
    proxyCacheBytes: proxy,
    requiredDiskBytes: Math.ceil(required),
    basis: measured > 0 ? "measured-and-conservative" : "conservative-defaults",
  };
}

export function runMotisPreflight(input: RunMotisPreflightInput): MotisPreflightResult {
  const estimate = estimateMotisInputs(input);
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (
    input.policy.profile !== "planet" &&
    input.policy.countries.length === 0 &&
    input.policy.feedAllowList.length === 0
  ) {
    blockers.push("regional profiles require explicit countries or a feed allow-list");
  }
  if (input.feedCount < 1) blockers.push("no timetable feeds selected");
  if (input.feedCount > input.policy.maxFeedCount) {
    blockers.push(
      `selected ${input.feedCount} feeds exceeds profile maximum ${input.policy.maxFeedCount}`,
    );
  }
  if (input.policy.feedAllowList.length > 0) {
    const allowed = new Set(input.policy.feedAllowList);
    const captured = input.selectedSources ?? [];
    const outside =
      captured.length && captured.every((source) => source.artifactId)
        ? captured
            .filter(
              (source) =>
                !allowed.has(source.id.toLowerCase()) &&
                !(source.artifactId && allowed.has(source.artifactId.toLowerCase())),
            )
            .map((source) => source.id)
        : (input.selectedFeedIds ?? []).filter((id) => !allowed.has(id.toLowerCase()));
    if (outside.length > 0) blockers.push(`feeds outside allow-list: ${outside.sort().join(", ")}`);
  }
  if (input.policy.profile === "regional-sovereign") {
    const sources = input.selectedSources ?? [];
    const urls =
      sources.length > 0
        ? sources.map((source) => source.originUrl).filter((url): url is string => Boolean(url))
        : (input.sourceUrls ?? []);
    const hosted = urls.filter((url) => {
      try {
        return isTransitousHostname(new URL(url).hostname);
      } catch {
        return true;
      }
    });
    if (hosted.length > 0) blockers.push("sovereign input contains hosted/invalid Transitous URLs");
    const missingOrigins = sources.filter((source) => !source.originUrl).map((source) => source.id);
    if (missingOrigins.length > 0) {
      blockers.push(`sovereign sources missing origin URLs: ${missingOrigins.sort().join(", ")}`);
    }
    const missingLicenses = sources
      .filter((source) => !hasDeclaredLicense(source.license))
      .map((source) => source.id);
    if (missingLicenses.length > 0) {
      blockers.push(
        `sovereign sources missing license metadata: ${missingLicenses.sort().join(", ")}`,
      );
    }
  }
  if (!input.osmAvailable && input.policy.profile !== "regional-assisted") {
    blockers.push("selected sovereign/planet profile requires a matching local OSM input");
  } else if (!input.osmAvailable) {
    warnings.push("no matching OSM input was found; street routing may be unavailable");
  }
  if (input.capacity.freeDiskBytes < estimate.requiredDiskBytes) {
    blockers.push(
      `insufficient disk: requires ${estimate.requiredDiskBytes} bytes for the next MOTIS build, ${input.capacity.freeDiskBytes} available`,
    );
  }
  const minimumInodes = Math.max(100_000, input.feedCount * 1_000);
  if (input.capacity.freeInodes !== undefined && input.capacity.freeInodes < minimumInodes) {
    blockers.push(`insufficient free inodes: ${input.capacity.freeInodes} < ${minimumInodes}`);
  }
  if (input.capacity.slotMemoryGb < input.policy.resourceEnvelope.minimumMemoryGb) {
    blockers.push(
      `slot memory ${input.capacity.slotMemoryGb} GB is below profile minimum ${input.policy.resourceEnvelope.minimumMemoryGb} GB`,
    );
  }
  if (input.capacity.slotCpu < input.policy.resourceEnvelope.minimumCpu) {
    blockers.push(
      `slot CPU ${input.capacity.slotCpu} is below profile minimum ${input.policy.resourceEnvelope.minimumCpu}`,
    );
  }
  if (input.capacity.fileDescriptorLimit < Math.max(4096, input.feedCount * 8)) {
    blockers.push("file-descriptor limit is too low for the selected feed count");
  }
  if (estimate.basis === "conservative-defaults" || input.unknownFeedCount) {
    warnings.push("size estimate uses conservative defaults for feeds without measured history");
  }
  return {
    ok: blockers.length === 0,
    policy: input.policy,
    estimate,
    capacity: input.capacity,
    blockers,
    warnings,
  };
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The managed Compose renderer supplies the effective limits for both slots. */
export function motisResourceConfig() {
  return {
    slotMemoryGb: envNumber("MOTIS_SLOT_MEMORY_GB", 16),
    slotCpu: envNumber("MOTIS_SLOT_CPU", 4),
    fileDescriptorLimit: envNumber("MOTIS_FILE_DESCRIPTOR_LIMIT", 65_536),
    buildTimeoutHours: motisImportTimeoutMs() / 3_600_000,
  };
}

export const run: StageFn = async (ctx) => {
  const startedAt = ctx.now();
  const start = Date.now();
  const finish = (status: StageResult["status"], result: MotisPreflightResult): StageResult => ({
    stage: "preflight",
    status,
    startedAt,
    finishedAt: ctx.now(),
    durationMs: Date.now() - start,
    message: result.ok ? "MOTIS resource/input preflight passed" : result.blockers.join("; "),
    artifacts: result as unknown as Record<string, unknown>,
  });

  const filesystem = statfsSync(ctx.dataDir);
  const sources = (ctx.state.selectedFeedFiles ?? []).flatMap((feed) => feed.activeScheduleSources);
  const result = runMotisPreflight({
    policy: ctx.operationsPolicy,
    ...measureTransitInputs(ctx.dataDir, sources, ctx.operationsPolicy.osmInput),
    capacity: {
      freeDiskBytes: availableTransitBytes(filesystem),
      freeInodes: filesystem.ffree,
      ...motisResourceConfig(),
    },
    selectedFeedIds: [...(ctx.state.expectedFeedIds ?? [])],
    selectedSources: sources.map((source) => ({
      id: source.id,
      artifactId: `${source.region}_${source.name}`.toLowerCase(),
      originUrl: source.originUrl,
      license: source.license,
    })),
  });
  const statusPath = join(ctx.dataDir, "motis", "preflight.json");
  atomicWriteJsonSync(
    statusPath,
    { checkedAt: ctx.now(), ...result },
    { durability: "visibility", createParentDirectory: true },
  );
  if (result.ok) writeTransitSourceManifest(ctx);
  return finish(result.ok ? "succeeded" : "failed", result);
};
