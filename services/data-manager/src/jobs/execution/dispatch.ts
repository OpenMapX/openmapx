import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DataExecutionPartialResult } from "@openmapx/core/build-artifacts";
import type {
  DataExecutionInput,
  DataExecutionResult,
} from "@openmapx/core/data-manager-contracts";
import type postgres from "postgres";
import {
  acquiredIdentity,
  cleanData,
  cleanupTypes,
  currentDataConfiguration,
  currentPlan,
  linkCurrent,
  verifyAcquiredSources,
} from "../../data-operations.js";
import { asJobLogger, jobChildLogger } from "../../logger.js";
import type { StateStore } from "../../state.js";
import { convertPbfToBz2ForRegion } from "../convert-overpass.js";
import { downloadFonts } from "../download-fonts.js";
import { downloadOsm, osmPbfName } from "../download-osm.js";
import { buildNotablePlaces } from "../notable-places/build.js";
import { notablePlacesSettings } from "../notable-places/schedule.js";
import { createNotablePlacesRuntimeState } from "../notable-places/state.js";
import { extractOsmPois } from "../overture/extract-osm-pois.js";
import { ingestOverture } from "../overture/ingest.js";
import { withOvertureOperationLock } from "../overture/operation-lock.js";
import { assertValidRegion, fetchOsmRegionBoundary, pullOverture } from "../overture/pull.js";
import {
  getOvertureConflationState,
  rebuildOvertureLinksUnlocked,
} from "../overture/rebuild-links.js";
import { assertOvertureRecoveryInputs } from "../overture/recovery.js";
import { writeOvertureRelease } from "../overture/release-state.js";
import {
  finalizeOvertureReleaseFiles,
  overtureReleaseRetentionFromEnv,
} from "../overture/retention.js";
import { syncOvertureRegion } from "../overture/sync.js";
import { buildOsmSearchIndex } from "../search-index/build.js";
import {
  createNotablePlacesOperationLock,
  createSearchIndexOperationLock,
} from "../search-index/operation-lock.js";
import {
  createSearchIndexRuntimeState,
  fingerprintDataset,
  updateCurrentSearchIndexFingerprint,
} from "../search-index/state.js";
import { verifyTransitPreflightBinding } from "../transitous/admin-preflight.js";
import { runCatalogActivation } from "../transitous/catalog-activation.js";
import { runCatalogValidation } from "../transitous/catalog-validation.js";
import { publishCatalogValidationCurrent } from "../transitous/catalog-validation-current.js";
import { isolateOwnedTransitProducer } from "../transitous/isolate-producer.js";
import {
  type MotisOperationsPolicy,
  transitAllowedCountries,
} from "../transitous/operations-profile.js";
import { getOperatorFeedRelayStore } from "../transitous/operator-feed-relay.js";
import { serveTransitSlot } from "../transitous/owned-ops.js";
import { makePersistingOnStageComplete } from "../transitous/persistence.js";
import { buildJobContext, runTransitousPipeline } from "../transitous/pipeline.js";
import { ACTIVE_PROXY_ROOT_DIRNAME, reloadFeedProxy } from "../transitous/proxy-transaction.js";
import type { SingleFlightController } from "../transitous/single-flight.js";
import { motisSlotPaths } from "../transitous/slot-state.js";
import type { JobContext } from "../transitous/types.js";
import { dataExecutionDiagnostic } from "./diagnostics.js";
import { ownedLease } from "./owned-lease.js";
import type { DataExecutionContext } from "./runtime.js";
import { publishOwnedTransitSourceMutation } from "./source-mutation.js";
import {
  DataPublicationUnknown,
  publishDataChange,
  retainDataPublication,
} from "./worker-scope.js";

type Event = Record<string, unknown>;
export function createDataExecutionDispatcher(deps: {
  dataDir: string;
  configurationInfraDir?: string;
  state: StateStore;
  sql: postgres.Sql;
  singleFlight: SingleFlightController;
  operationsPolicy: MotisOperationsPolicy;
  notablePlaces?: {
    runtimeState: ReturnType<typeof createNotablePlacesRuntimeState>;
    operationLock: ReturnType<typeof createNotablePlacesOperationLock>;
  };
}) {
  const listeners = new Map<string, Set<(event: Event) => void>>(),
    done = new Map<string, Event>();
  const searchState = createSearchIndexRuntimeState(),
    searchLock = createSearchIndexOperationLock(deps.sql),
    notableState = deps.notablePlaces?.runtimeState ?? createNotablePlacesRuntimeState(),
    notableLock = deps.notablePlaces?.operationLock ?? createNotablePlacesOperationLock(deps.sql);
  function emit(id: string, event: Event) {
    for (const fn of listeners.get(id) ?? []) fn(event);
  }
  function finish(id: string, result: Event) {
    done.set(id, result);
    for (const oldest of done.keys()) {
      if (done.size <= 1024) break;
      done.delete(oldest);
    }
  }
  async function dispatch(
    input: DataExecutionInput,
    context: DataExecutionContext,
  ): Promise<DataExecutionResult> {
    if ("region" in input) assertValidRegion(input.region);
    const common = {
      dataDir: deps.dataDir,
      signal: context.signal,
      onProgress: (message: string) =>
        emit(context.execution.executionId, { event: "progress", message }),
    };
    switch (input.kind) {
      case "link-current":
      case "clean-data": {
        if (input.kind === "link-current")
          currentPlan(input.revisionId, deps.configurationInfraDir);
        else cleanupTypes(input.target, deps.state);
        await context.assertForward();
        await retainDataPublication();
        await context.assertForward();
        if (input.kind === "link-current")
          return {
            kind: input.kind,
            hardlinks: linkCurrent(
              context.dataRoot,
              input.revisionId,
              deps.configurationInfraDir,
              input.sources,
              input.expectedSources,
            ),
          };
        cleanData(context.dataRoot, input.target, deps.state);
        return { kind: input.kind };
      }
      case "download-osm": {
        const result = await downloadOsm({
          ...common,
          region: input.region,
          store: deps.state,
          boundaryImpl: fetchOsmRegionBoundary,
          onProgress: (bytes, totalBytes) =>
            emit(context.execution.executionId, { event: "progress", bytes, totalBytes }),
          withPublishLock: (publish) =>
            withOvertureOperationLock(async () => {
              await context.assertForward();
              publish();
            }),
        });
        const dataset = deps.state
          .getAll()
          .find((entry) => entry.type === "osm-pbf" && (entry.region ?? entry.id) === input.region);
        if (dataset)
          try {
            await updateCurrentSearchIndexFingerprint(
              context.sql,
              input.region,
              await fingerprintDataset(dataset),
            );
          } catch (error) {
            if (error instanceof DataPublicationUnknown) throw error;
            jobChildLogger({ job: "download-osm", jobId: context.execution.executionId }).warn(
              "download-osm: could not update current search-index fingerprint",
            );
          }
        await retainDataPublication();
        finish(context.execution.executionId, { event: "done", ok: true, ...result });
        return {
          kind: input.kind,
          region: input.region,
          sizeBytes: result.sizeBytes,
          sourceIdentity: acquiredIdentity(context.dataRoot, "osm"),
          ...(result.md5 ? { md5: result.md5 } : {}),
        };
      }
      case "download-fonts":
        await downloadFonts({ ...common, store: deps.state });
        await retainDataPublication();
        finish(context.execution.executionId, { event: "done", ok: true });
        return {
          kind: input.kind,
          completed: true,
          sourceIdentity: acquiredIdentity(context.dataRoot, "fonts"),
        };
      case "convert-overpass": {
        const result = await convertPbfToBz2ForRegion({
          ...common,
          region: input.region,
          store: deps.state,
          onProgress: (bytes, totalBytes) =>
            emit(context.execution.executionId, { event: "progress", bytes, totalBytes }),
        });
        await retainDataPublication();
        finish(context.execution.executionId, { event: "done", ok: true, ...result });
        return { kind: input.kind, region: input.region, sizeBytes: result.sizeBytes };
      }
      case "transit-sync": {
        let refreshStreet: JobContext["refreshStreet"];
        if (input.refresh) {
          // A different download or configuration may have won the gap
          // between the caller's last read and our acquisition of the lease.
          ownedLease(context);
          const { revisionId, osmOperationKey } = input.refresh;
          const source = osmOperationKey
            ? (await context.store.lookup(osmOperationKey))?.status
            : null;
          await context.assertForward();
          const { facts } = currentDataConfiguration(revisionId, deps.configurationInfraDir);
          if (osmOperationKey) {
            if (
              source?.operationKey !== osmOperationKey ||
              source.kind !== "download-osm" ||
              source.status !== "succeeded" ||
              source.publication !== "committed" ||
              source.result?.kind !== "download-osm" ||
              !source.result.sourceIdentity
            )
              throw Error("Street acquisition could not be verified before transit refresh");
            const { region, sourceIdentity } = source.result;
            verifyAcquiredSources(context.dataRoot, ["osm-pbf"], { osm: sourceIdentity });
            // The directory fingerprint covers every extract. A running worker
            // can still have the previous region after a new Compose render.
            const filename = osmPbfName(region);
            const configured = facts?.motisRegion;
            const workerInput = deps.operationsPolicy.osmInput;
            if (
              (configured && configured !== region) ||
              ((configured || workerInput) && workerInput !== filename)
            )
              throw Error(
                "MOTIS region differs from the street download. Check the applied settings and run openmapx services start data-manager before retrying.",
              );
            refreshStreet = { filename, sourceIdentity };
          }
        }
        if (input.preflight)
          await verifyTransitPreflightBinding(
            { dataDir: deps.dataDir, policy: deps.operationsPolicy },
            input.countries,
            input.preflight,
          );
        if (
          deps.operationsPolicy.profile !== "planet" &&
          input.countries.some(
            (country) => !transitAllowedCountries(deps.operationsPolicy).includes(country),
          )
        )
          throw Error("Countries outside configured operations profile");
        if (!deps.singleFlight.reserveOwned(context.execution.executionId))
          throw Error("Transit reservation is busy");
        const logger = asJobLogger(
          jobChildLogger({ job: "transit-sync", jobId: context.execution.executionId }),
        );
        try {
          await publishDataChange(() =>
            publishCatalogValidationCurrent(context.authority, ownedLease(context)),
          );
          await isolateOwnedTransitProducer(
            context,
            deps.operationsPolicy.resourceEnvelope.minimumDiskGb * 1024 ** 3,
          );
          await publishOwnedTransitSourceMutation(
            input,
            context,
            deps.operationsPolicy,
            deps.dataDir,
          );
          const ctx = await publishDataChange(() =>
            buildJobContext({
              dataDir: deps.dataDir,
              store: deps.state,
              countries: input.countries,
              source: deps.operationsPolicy.acquisition,
              operationsPolicy: {
                ...deps.operationsPolicy,
                countries: input.countries,
                osmInput: refreshStreet?.filename ?? deps.operationsPolicy.osmInput,
              },
              refreshStreet,
              jobId: context.execution.executionId,
              logger,
              abortSignal: context.signal,
              executionContext: context,
              operatorFeedRelay: getOperatorFeedRelayStore(),
              onStageComplete: async (stage) => {
                await makePersistingOnStageComplete(
                  context.sql,
                  context.execution.executionId,
                  logger,
                )(stage);
                const diagnostic = dataExecutionDiagnostic(stage.message ?? stage.stage);
                await context.checkpoint({
                  diagnostics: {
                    tail: [{ stream: "stdout", message: diagnostic.message }],
                    truncated: diagnostic.truncated,
                  },
                });
              },
            }),
          );
          const result = await runTransitousPipeline(ctx);
          finish(context.execution.executionId, {
            event: "done",
            ok: result.finalStatus !== "failed",
            ...result,
          });
          const sourceRevision = ctx.state.transitousLock?.ref ?? "unavailable";
          if (sourceRevision === "unavailable")
            throw Error("Transit source revision was not retained");
          return {
            kind: input.kind,
            finalStatus: result.finalStatus === "skipped" ? "failed" : result.finalStatus,
            sourceRevision,
            countries: input.countries,
          };
        } finally {
          deps.singleFlight.markSyncFinished(context.execution.executionId);
        }
      }
      case "catalog.validate": {
        if (!deps.singleFlight.reserveOwned(context.execution.executionId))
          throw Error("Transit reservation is busy");
        try {
          const validation = await runCatalogValidation({
            context,
            dataDir: deps.dataDir,
            store: deps.state,
            operationsPolicy: deps.operationsPolicy,
          });
          finish(context.execution.executionId, {
            event: "done",
            ok: validation.status === "passed",
            proposalId: validation.proposalId,
            validationId: validation.validationId,
          });
          return {
            kind: input.kind,
            proposalId: validation.proposalId,
            validationId: validation.validationId,
            status: validation.status,
            expiresAt: validation.expiresAt,
          };
        } finally {
          deps.singleFlight.markSyncFinished(context.execution.executionId);
        }
      }
      case "catalog.activate": {
        if (!deps.singleFlight.reserveOwned(context.execution.executionId))
          throw Error("Transit reservation is busy");
        try {
          return await runCatalogActivation({
            context,
            dataDir: deps.dataDir,
            store: deps.state,
            operationsPolicy: deps.operationsPolicy,
          });
        } finally {
          deps.singleFlight.markSyncFinished(context.execution.executionId);
        }
      }
      case "overture-pull": {
        const path = await withOvertureOperationLock(() =>
          pullOverture({ ...common, region: input.region }),
        );
        finish(context.execution.executionId, { event: "done", ok: true, path });
        return { kind: input.kind, region: input.region, metrics: {} };
      }
      case "overture-ingest":
        await withOvertureOperationLock(async () => {
          const release = await assertOvertureRecoveryInputs(
            context.sql,
            deps.dataDir,
            input.region,
            "overture-ingest",
          );
          if (!release) throw Error("Completed local Overture release required");
          await ingestOverture({ ...common, sql: context.sql, region: input.region, release });
        });
        finish(context.execution.executionId, { event: "done", ok: true });
        return { kind: input.kind, region: input.region, metrics: {} };
      case "overture-extract":
        await withOvertureOperationLock(async () => {
          await assertOvertureRecoveryInputs(
            context.sql,
            deps.dataDir,
            input.region,
            "overture-extract",
          );
          await extractOsmPois({ ...common, sql: context.sql, region: input.region });
        });
        finish(context.execution.executionId, { event: "done", ok: true });
        return { kind: input.kind, region: input.region, metrics: {} };
      case "overture-conflate": {
        const result = await withOvertureOperationLock(async () => {
          await assertOvertureRecoveryInputs(
            context.sql,
            deps.dataDir,
            input.region,
            "overture-conflate",
            input.restart === true,
          );
          const installed = await getOvertureConflationState(context.sql);
          if (!installed) throw Error("No installed Overture release");
          const result = await rebuildOvertureLinksUnlocked({
            ...common,
            sql: context.sql,
            region: input.region,
            release: installed.release,
            force: input.restart === true,
            ollamaUrl: process.env.OLLAMA_URL ?? "http://openmapx-local-ai:11434",
            useEmbeddings: false,
          });
          if (result.status === "completed" || result.status === "already_completed")
            await finalizeOvertureReleaseFiles({
              sql: context.sql,
              dataDir: deps.dataDir,
              activeRelease: installed.release,
              retain: overtureReleaseRetentionFromEnv(process.env.OVERTURE_RELEASE_RETENTION),
              onProgress: common.onProgress,
            });
          return result;
        });
        finish(context.execution.executionId, {
          event: "done",
          ok: result.status !== "failed" && result.status !== "waiting_for_osm",
          ...result,
        });
        if (
          result.status === "failed" ||
          result.status === "waiting_for_osm" ||
          result.status === "already_running"
        )
          throw Error("Overture conflation did not complete");
        return { kind: input.kind, region: input.region, metrics: { processed: result.linked } };
      }
      case "overture-sync": {
        const result = await syncOvertureRegion({
          ...common,
          sql: context.sql,
          region: input.region,
        });
        await writeOvertureRelease(
          context.sql,
          input.region,
          result.release,
          result.conflation,
          asJobLogger(
            jobChildLogger({ job: "overture-sync", jobId: context.execution.executionId }),
          ),
        );
        const incomplete = ["failed", "waiting_for_osm", "already_running"].includes(
          result.conflation,
        );
        finish(context.execution.executionId, { event: "done", ok: !incomplete, ...result });
        const safe = {
          kind: input.kind,
          region: input.region,
          release: result.release,
          metrics: { processed: result.linked },
        };
        if (incomplete) {
          const diagnostic = dataExecutionDiagnostic(
            result.conflationError ?? `Conflation ${result.conflation}`,
          );
          await context.checkpoint({
            diagnostics: {
              tail: [{ stream: "stderr", message: diagnostic.message }],
              truncated: diagnostic.truncated,
            },
          });
          throw new DataExecutionPartialResult(safe);
        }
        return safe;
      }
      case "search-index-build": {
        const result = await buildOsmSearchIndex({
          ...common,
          region: input.region,
          store: deps.state,
          sql: context.sql,
          runtimeState: searchState,
          operationLock: searchLock,
          onProgress: (progress) =>
            emit(context.execution.executionId, { event: "progress", ...progress }),
        });
        finish(context.execution.executionId, { event: "done", ok: true, ...result });
        return {
          kind: input.kind,
          region: input.region,
          metrics: { processed: result.placeCount },
        };
      }
      case "notable-places-build": {
        const result = await buildNotablePlaces({
          ...notablePlacesSettings(),
          sql: context.sql,
          signal: context.signal,
          runtimeState: notableState,
          operationLock: notableLock,
          onProgress: (progress) =>
            emit(context.execution.executionId, { event: "progress", ...progress }),
        });
        finish(context.execution.executionId, { event: "done", ok: true, ...result });
        return { kind: input.kind, metrics: { processed: result.placeCount } };
      }
      case "transit-maintenance": {
        const owner = { abortSignal: context.signal, executionContext: context };
        if (input.action === "restart-primary")
          // The primary's wrapper restarts on the slot its alias names.
          await serveTransitSlot(
            { ...owner, slotLayout: motisSlotPaths(deps.dataDir) },
            "live",
            undefined,
            { until: "acted", budgetMs: 90_000 },
          );
        else
          await reloadFeedProxy(
            { ...owner, dataDir: deps.dataDir },
            readFileSync(
              join(deps.dataDir, ACTIVE_PROXY_ROOT_DIRNAME, "conf", "default.conf"),
              "utf-8",
            ),
          );
        return { kind: input.kind, action: input.action, changed: true };
      }
      default:
        throw Error(`${input.kind} runs only as in-process work`);
    }
  }
  return {
    dispatch,
    searchIndexRuntimeState: searchState,
    legacyResult: (id: string) => done.get(id),
    subscribe(id: string, fn: (event: Event) => void) {
      let group = listeners.get(id);
      if (!group) {
        group = new Set();
        listeners.set(id, group);
      }
      group.add(fn);
      return () => {
        group.delete(fn);
        if (!group.size) listeners.delete(id);
      };
    },
  };
}
