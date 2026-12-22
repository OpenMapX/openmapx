import { statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import {
  capturePreparedBuildEvidence,
  hashDataFile,
  inspectDataFile,
  osmArtifactId,
  osmBuildSource,
  sameDataFile,
  tryReadOsmPbfHeader,
} from "@openmapx/core/build-artifacts";
import {
  compareServiceBuildOrder,
  createServiceBatchResult,
  SERVICE_BUILD_ORDER,
  type ServiceBatchResult,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { buildBoundaries } from "./active-coverage";
import {
  appliedOsrmImage,
  BUILD_ARTIFACTS,
  type BuildRecord,
  buildProvenance,
  writeBuildRecord,
} from "./build-artifacts";
import { assertCliControlForward } from "./control-context";
import { runningComposeServices } from "./docker";
import { resolveBuildRegion } from "./env-defaults";
import { assertCliExecutionAvailable, cliAcquisitionOptions } from "./execution-deadline";
import { resolveOsmPbf } from "./osm-pbf";
import { buildOsrmGraph } from "./osrm-graph";
import { buildOtpGraph } from "./otp-graph";
import { log } from "./output";
import { repoPaths } from "./paths";
import { buildPeliasData } from "./pelias-data";
import { buildTileMbtiles, tileserverBasemapMode } from "./tile-mbtiles";

/**
 * Builds stage into `<dir>.next` and swap at the end, but the consumers still
 * hold the old inodes through their hardlinked mounts until they restart and
 * the post-build link pass runs. Refusing while a consumer (listed per service
 * in {@link BUILD_ARTIFACTS}) is up keeps that window explicit — nothing in
 * this project supports live rebuilds.
 */
export function consumersBlockingBuild(ids: readonly string[]): string[] {
  return [
    ...new Set(
      ids.flatMap(
        (id) => (Object.hasOwn(BUILD_ARTIFACTS, id) ? BUILD_ARTIFACTS[id]?.consumers : []) ?? [],
      ),
    ),
  ];
}

const { ServiceRegistry } = coreServices;
type LoadedService = coreServices.LoadedService;

const SERVICE_BUILD_COMMAND_RE = /^openmapx\s+services\s+build\s+([a-z0-9-]+)$/;

export { SERVICE_BUILD_ORDER };

export interface ServiceBuildContext {
  rootDir: string;
  region?: string;
  registry: coreServices.ServiceRegistry;
  service: LoadedService;
}

export interface ServiceBuildArtifact {
  sourcePbf: string;
  runtimeImages: BuildRecord["runtimeImages"];
  toolImages: BuildRecord["toolImages"];
}

export interface ServiceBuildHandlerResult {
  summary: string;
  warnings?: string[];
  /** Provenance recorded for `data export`; omitted by test/custom handlers. */
  artifact?: ServiceBuildArtifact;
}

export type ServiceBuildHandler = (
  context: ServiceBuildContext,
) => Promise<ServiceBuildHandlerResult>;

export interface PlannedServiceBuild {
  id: string;
  buildCommand: string;
  service: LoadedService;
  handler: ServiceBuildHandler;
}

export interface ServiceBuildFailure {
  id: string;
  message: string;
}

export interface ServiceBuildExecutionResult {
  plannedIds: string[];
  completedIds: string[];
  failures: ServiceBuildFailure[];
  serviceBatch: ServiceBatchResult;
}

export class ServiceBuildExecutionError extends Error {
  constructor(
    message: string,
    readonly result: ServiceBuildExecutionResult,
    cause?: unknown,
    readonly interrupted = false,
  ) {
    super(message, { cause });
    this.name = "ServiceBuildExecutionError";
  }
}

export interface PlanServiceBuildsOptions {
  rootDir?: string;
  mode: "explicit" | "all";
  serviceIds?: string[];
  handlers?: Record<string, ServiceBuildHandler>;
}

export interface BuildServicesOptions extends PlanServiceBuildsOptions {
  region?: string;
  continueOnError?: boolean;
}

function serviceImage(service: LoadedService): string {
  return coreServices.serviceContainerImageReference(service.manifest.container);
}

function requireService(registry: coreServices.ServiceRegistry, id: string): LoadedService {
  const service = registry.get(id);
  if (!service) throw new Error(`Service manifest not found: ${id}`);
  return service;
}

const BUILT_IN_SERVICE_BUILD_HANDLERS: Record<string, ServiceBuildHandler> = {
  async osrm({ rootDir, region, service }) {
    const image = appliedOsrmImage(repoPaths(rootDir).infraDir) ?? serviceImage(service);
    log.info(`Building OSRM graph with ${image}`);
    const result = await buildOsrmGraph({ rootDir, region, image });
    // A skipped build keeps the record of the build that actually wrote it.
    if (result.skipped) {
      return { summary: `OSRM graph unchanged → ${result.graphDir}` };
    }
    return {
      summary: `Built OSRM graph → ${result.graphDir}`,
      artifact: { sourcePbf: result.sourcePbf, runtimeImages: { osrm: image }, toolImages: {} },
    };
  },
  async otp({ rootDir, region, service }) {
    const image = serviceImage(service);
    log.info(`Building OTP graph with ${image}`);
    const result = await buildOtpGraph({ rootDir, region, image });
    return {
      summary: `Built OTP graph → ${result.graphPath}`,
      warnings:
        result.gtfsFeeds.length === 0 ? ["No GTFS feeds found; built OTP graph with OSM only"] : [],
      artifact: { sourcePbf: result.sourcePbf, runtimeImages: { otp: image }, toolImages: {} },
    };
  },
  async pelias({ rootDir, region, registry, service }) {
    const elasticsearchImage = serviceImage(requireService(registry, "elasticsearch"));
    const placeholderImage = serviceImage(requireService(registry, "pelias-placeholder"));
    const toolImages = {
      schema: coreServices.serviceBuildImageReference(service.manifest, "schema"),
      whosonfirst: coreServices.serviceBuildImageReference(service.manifest, "whosonfirst"),
      openstreetmap: coreServices.serviceBuildImageReference(service.manifest, "openstreetmap"),
    };
    log.info(
      `Building Pelias data/index with ${elasticsearchImage}, ${Object.values(toolImages).join(", ")}, and ${placeholderImage}`,
    );
    const result = await buildPeliasData({
      rootDir,
      region,
      elasticsearchImage,
      placeholderImage,
      schemaImage: toolImages.schema,
      whosonfirstImage: toolImages.whosonfirst,
      openstreetmapImage: toolImages.openstreetmap,
    });
    return {
      summary: `Built Pelias data/index → ${result.peliasDir}`,
      artifact: {
        sourcePbf: result.sourcePbf,
        // The index is read by this Elasticsearch, the store by this placeholder.
        runtimeImages: {
          elasticsearch: elasticsearchImage,
          "pelias-placeholder": placeholderImage,
        },
        toolImages,
      },
    };
  },
  async tileserver({ rootDir, region, service }) {
    const result = await buildTileMbtiles({
      rootDir,
      region,
      images: {
        java: coreServices.serviceBuildImageReference(service.manifest, "planetiler"),
        rust: coreServices.serviceBuildImageReference(service.manifest, "planetiler-rust"),
      },
    });
    return {
      summary: `Built TileServer MBTiles → ${result.files.join(", ")}`,
      artifact: {
        sourcePbf: result.sourcePbf,
        runtimeImages: { tileserver: serviceImage(service) },
        toolImages: { planetiler: result.image },
      },
    };
  },
};

async function recordBuild(
  rootDir: string,
  serviceId: string,
  region: string | undefined,
  artifact: ServiceBuildArtifact,
  input: { path: string; evidence: Awaited<ReturnType<typeof hashDataFile>> },
): Promise<void> {
  assertCliExecutionAvailable();
  await assertCliControlForward();
  const provenance = await buildProvenance(rootDir, { strictRelease: serviceId === "osrm" });
  assertCliExecutionAvailable();
  await assertCliControlForward();
  const record = {
    service: serviceId,
    ...(region ? { region } : {}),
    sourcePbf: { name: basename(artifact.sourcePbf), sizeBytes: statSync(artifact.sourcePbf).size },
    builtAt: new Date().toISOString(),
    ...provenance,
    runtimeImages: artifact.runtimeImages,
    toolImages: artifact.toolImages,
  };
  if (input.path !== artifact.sourcePbf) throw Error("Build source differs from captured input");
  const dataRoot = join(repoPaths(rootDir).infraDir, "data"),
    path = relative(dataRoot, input.path),
    now = inspectDataFile(dataRoot, path);
  if (
    now.device !== input.evidence.device ||
    now.inode !== input.evidence.inode ||
    now.sizeBytes !== input.evidence.sizeBytes ||
    now.modifiedAtMs !== input.evidence.modifiedAtMs
  )
    throw Error("Build source changed while preparing outputs");
  let evidence = input.evidence;
  if (
    !sameDataFile(now, {
      device: evidence.device,
      inode: evidence.inode,
      sizeBytes: evidence.sizeBytes,
      modifiedAtMs: evidence.modifiedAtMs,
      changedAtMs: evidence.changedAtMs,
    })
  ) {
    const checked = await hashDataFile(input.path, cliAcquisitionOptions().signal);
    if (checked.sha256 !== evidence.sha256)
      throw Error("Build source hash changed while preparing outputs");
    evidence = checked;
  }
  const sha256 = evidence.sha256,
    sourceFingerprints = [
      { id: osmArtifactId(basename(input.path)), sha256, sizeBytes: evidence.sizeBytes },
    ];
  const header = serviceId === "osrm" ? tryReadOsmPbfHeader(input.path) : undefined;
  const version2 = await capturePreparedBuildEvidence({
    dataRoot,
    localBoundaries:
      serviceId === "osrm" || serviceId === "tileserver"
        ? buildBoundaries(dataRoot, sourceFingerprints)
        : undefined,
    record: {
      ...record,
      schemaVersion: 2,
      ...(header && {
        bbox: header.bbox,
        sources: header.timestamp ? [osmBuildSource(header.timestamp)] : undefined,
        // The MLD builder and server share an image. Pin the graph to that exact build.
        formatVersion: artifact.runtimeImages.osrm,
        publisher: {
          instance: coreServices.ensureInstanceId(repoPaths(rootDir).infraDir),
          release: provenance.release ?? "local",
        },
      }),
      sourceFingerprints,
      artifactFingerprint: "0".repeat(64),
    },
    signal: cliAcquisitionOptions().signal,
    inputs: [
      {
        path,
        sha256,
        device: evidence.device,
        inode: evidence.inode,
        sizeBytes: evidence.sizeBytes,
        modifiedAtMs: evidence.modifiedAtMs,
        changedAtMs: evidence.changedAtMs,
      },
    ],
  });
  writeBuildRecord(version2, rootDir);
}

function getServiceBuildHandlers(
  overrides?: Record<string, ServiceBuildHandler>,
): Record<string, ServiceBuildHandler> {
  return {
    ...BUILT_IN_SERVICE_BUILD_HANDLERS,
    ...overrides,
  };
}

export function getManifestBuildTarget(buildCommand: string | undefined): string | undefined {
  if (!buildCommand) return undefined;
  const match = SERVICE_BUILD_COMMAND_RE.exec(buildCommand.trim());
  return match?.[1];
}

function dedupe(ids: string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

function compareBuildOrder(a: string, b: string): number {
  return compareServiceBuildOrder(a, b);
}

function validateBuildCommand(service: LoadedService): string {
  const buildCommand = service.manifest.buildCommand;
  if (!buildCommand) {
    throw new Error(`Service "${service.manifest.id}" does not declare a buildCommand`);
  }
  const target = getManifestBuildTarget(buildCommand);
  if (!target) {
    throw new Error(
      `Service "${service.manifest.id}" has unsupported buildCommand "${buildCommand}". Expected "openmapx services build <service-id>"`,
    );
  }
  if (target !== service.manifest.id) {
    throw new Error(
      `Service "${service.manifest.id}" declares buildCommand "${buildCommand}" but targets "${target}"`,
    );
  }
  return buildCommand;
}

async function loadRegistry(rootDir?: string): Promise<{
  registry: coreServices.ServiceRegistry;
  rootDir: string;
}> {
  const paths = repoPaths(rootDir);
  const registry = new ServiceRegistry({ rootDir: paths.root });
  await registry.load();
  return { registry, rootDir: paths.root };
}

function planServiceBuildsWithRegistry(
  registry: coreServices.ServiceRegistry,
  handlers: Record<string, ServiceBuildHandler>,
  opts: PlanServiceBuildsOptions,
): PlannedServiceBuild[] {
  const ids =
    opts.mode === "all"
      ? registry
          .list()
          .filter((service) => service.manifest.buildCommand)
          .filter(
            (service) =>
              service.manifest.id !== "tileserver" ||
              tileserverBasemapMode(process.env) !== "openfreemap",
          )
          .map((service) => service.manifest.id)
          .sort(compareBuildOrder)
      : dedupe(opts.serviceIds ?? []);

  return ids.map((id) => {
    const service = requireService(registry, id);
    const buildCommand = validateBuildCommand(service);
    const handler = handlers[id];
    if (!handler) {
      throw new Error(
        `Service "${id}" declares buildCommand "${buildCommand}" but no build handler is implemented`,
      );
    }
    return { id, buildCommand, service, handler };
  });
}

export async function planServiceBuilds(
  opts: PlanServiceBuildsOptions,
): Promise<PlannedServiceBuild[]> {
  const { registry } = await loadRegistry(opts.rootDir);
  return planServiceBuildsWithRegistry(registry, getServiceBuildHandlers(opts.handlers), opts);
}

export class BuildConsumerCheckFailed extends Error {}
export async function assertBuildConsumersStopped(plannedIds: readonly string[], rootDir?: string) {
  let running: string[];
  try {
    running = await runningComposeServices(consumersBlockingBuild(plannedIds), rootDir);
  } catch {
    throw new BuildConsumerCheckFailed(
      "Refusing to build: could not inspect running services with Docker Compose",
    );
  }
  if (running.length > 0) {
    throw new BuildConsumerCheckFailed(
      `Refusing to build: ${running.join(", ")} ${running.length === 1 ? "is" : "are"} running. ` +
        `Stop first with \`openmapx services stop ${running.join(" ")}\` — live rebuilds ` +
        `leave the consumer reading stale data until it's restarted.`,
    );
  }
}
export async function buildServices(
  opts: BuildServicesOptions,
): Promise<ServiceBuildExecutionResult> {
  const { registry, rootDir } = await loadRegistry(opts.rootDir);
  const plan = planServiceBuildsWithRegistry(
    registry,
    getServiceBuildHandlers(opts.handlers),
    opts,
  );
  const plannedIds = plan.map((item) => item.id);
  const completedIds: string[] = [];
  const failures: ServiceBuildFailure[] = [];
  const result = (skipped: string[]): ServiceBuildExecutionResult => ({
    plannedIds: [...plannedIds],
    completedIds: [...completedIds],
    failures: [...failures],
    serviceBatch: createServiceBatchResult(
      plannedIds,
      completedIds,
      failures.map(({ id }) => id),
      skipped,
    ),
  });

  if (plan.length === 0) {
    log.warn("No buildable services matched the request.");
    throw new ServiceBuildExecutionError("No buildable services matched the request", result([]));
  }
  result(plannedIds); // Validate the whole admitted plan before any handler runs.

  log.info(`Build plan: ${plannedIds.join(", ")}`);

  await assertBuildConsumersStopped(plannedIds, rootDir);

  for (const [index, item] of plan.entries()) {
    let attempted = false;
    log.dim(`Manifest command → ${item.buildCommand}`);
    try {
      assertCliExecutionAvailable();
      await assertCliControlForward();
      if (
        item.id === "tileserver" &&
        tileserverBasemapMode(process.env) === "openfreemap" &&
        !opts.region &&
        !process.env.TILESERVER_REGION?.trim()
      )
        throw Error("For optional street detail specify --region or TILESERVER_REGION");
      const resolvedRegion = resolveBuildRegion(item.id, opts.region);
      if (resolvedRegion.sourceEnv) {
        log.dim(
          `${item.id}: using region "${resolvedRegion.value}" from $${resolvedRegion.sourceEnv}`,
        );
      }
      const sourcePath = !Object.hasOwn(BUILD_ARTIFACTS, item.id)
        ? null
        : resolveOsmPbf(join(repoPaths(rootDir).infraDir, "data"), resolvedRegion.value, item.id);
      const input = sourcePath
        ? {
            path: sourcePath,
            evidence: await hashDataFile(sourcePath, cliAcquisitionOptions().signal),
          }
        : undefined;
      attempted = true;
      const built = await item.handler({
        rootDir,
        region: resolvedRegion.value,
        registry,
        service: item.service,
      });
      for (const warning of built.warnings ?? []) {
        log.warn(`${item.id}: ${warning}`);
      }
      if (built.artifact) {
        if (!input) throw Error("Missing build source evidence");
        await recordBuild(rootDir, item.id, resolvedRegion.value, built.artifact, input);
      }
      log.ok(built.summary);
      completedIds.push(item.id);
    } catch (error) {
      let interrupted =
        error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
      if (
        error &&
        typeof error === "object" &&
        (("timedOut" in error && error.timedOut === true) ||
          ("isCanceled" in error && error.isCanceled === true) ||
          ("signal" in error && typeof error.signal === "string") ||
          ("errorClass" in error && error.errorClass !== "runtime"))
      )
        interrupted = true;
      try {
        assertCliExecutionAvailable();
        await assertCliControlForward();
      } catch {
        interrupted = true;
      }
      if (interrupted)
        throw new ServiceBuildExecutionError(
          "Build execution interrupted",
          result(plannedIds.slice(index + (attempted ? 1 : 0))),
          error,
          true,
        );
      const failure = {
        id: item.id,
        message: (error as Error).message,
      };
      failures.push(failure);
      if (!(opts.continueOnError ?? opts.mode === "all")) {
        throw new ServiceBuildExecutionError(
          `${item.id} build failed: ${failure.message}`,
          result(plannedIds.slice(index + 1)),
          error,
        );
      }
      log.err(`${item.id} build failed: ${failure.message}`);
    }
  }

  return result([]);
}
