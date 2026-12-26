import type {
  BorrowedArtifactTargetLease,
  TargetLeaseAuthority,
} from "@openmapx/core/build-artifacts";
import {
  assertArtifactTargetLeaseForward,
  assertControlExecutionForward,
} from "@openmapx/core/build-artifacts";
import type { CoordinatorMode, ExecutionRef, ServicePreparationResult } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { hardlinkPlanHasWork } from "@openmapx/hardlinks";
import { coordinatorUnavailable } from "./coordinator-ready";
import { cliDataManagerToken } from "./data-manager-token";

export type LifecycleOwnershipRequest = {
  execution: ExecutionRef;
  serviceIds: readonly string[];
  expectedConfigurationRevisionId?: string;
  inheritedLease?: BorrowedArtifactTargetLease;
  signal?: AbortSignal;
};
export type ServiceLifecycleEffects = {
  withOwnership<T>(request: LifecycleOwnershipRequest, run: () => Promise<T>): Promise<T>;
  assertForward(signal?: AbortSignal): Promise<void>;
  validatePins(ids: readonly string[], signal?: AbortSignal): Promise<void>;
  pull(ids: readonly string[], signal?: AbortSignal): Promise<void>;
  prepare(options: {
    coordinatorMode: CoordinatorMode;
    signal?: AbortSignal;
  }): Promise<ServicePreparationResult>;
  recreate(ids: readonly string[], noDeps: boolean, signal?: AbortSignal): Promise<void>;
};
/** The adapter holds the target lease throughout and the writer only inside each of its steps. */
export function prepareServiceLifecycle(
  request: LifecycleOwnershipRequest & { coordinatorMode: CoordinatorMode },
  effects: ServiceLifecycleEffects,
): Promise<ServicePreparationResult> {
  return effects.withOwnership(request, async () => {
    await effects.assertForward(request.signal);
    return effects.prepare({
      coordinatorMode: request.coordinatorMode,
      signal: request.signal,
    });
  });
}
export function runServiceUpdate(
  request: LifecycleOwnershipRequest & { noDeps?: boolean },
  effects: ServiceLifecycleEffects,
): Promise<{ changed: true; revisionId: string }> {
  return effects.withOwnership(request, async () => {
    await effects.assertForward(request.signal);
    await effects.validatePins(request.serviceIds, request.signal);
    await effects.assertForward(request.signal);
    await effects.pull(request.serviceIds, request.signal);
    await effects.assertForward(request.signal);
    const prepared = await prepareServiceLifecycle(
      { ...request, coordinatorMode: "ensure-running" },
      effects,
    );
    await effects.assertForward(request.signal);
    await effects.recreate(request.serviceIds, request.noDeps ?? false, request.signal);
    return { changed: true, revisionId: prepared.revisionId };
  });
}

// The concrete CLI adapter is kept here so ordinary and delegated commands enter
// the same nominal writer/target/receipt scope. Containers started by these Docker
// effects take the configuration writer themselves, so it is never held across one.
export class ServiceLifecycleCommandError extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
  ) {
    super(message);
  }
}
/** The configuration moved under this lifecycle: a conflict, whatever phase it stopped in. */
class LifecycleConfigurationConflict extends Error {}
export async function runCliServiceLifecycle(options: {
  action: "start" | "update";
  serviceIds: readonly string[];
  noDeps?: boolean;
  expectedConfigurationRevisionId?: string;
}): Promise<void> {
  if (options.action === "update" && options.serviceIds.includes("data-manager"))
    throw new ServiceLifecycleCommandError(
      1,
      "Update Data Manager with the rest of OpenMapX. Run `openmapx update check` and review the apply command it prints.",
    );
  const { randomBytes, randomUUID } = await import("node:crypto");
  const { mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const control = await import("@openmapx/core/build-artifacts");
  const ops = await import("@openmapx/core/ops");
  const { log } = await import("./output");
  const { repoPaths } = await import("./paths");
  const { cliControlContext, pruneHostControlRecords } = await import("./control-context");
  const { assertCliDeploymentSecrets } = await import("./deployment-secret-policy");
  const { renderComposeWithWriter } = await import("../commands/compose");
  const { dockerComposeStream } = await import("./docker");
  const { ensureComposeImages, pullComposeImages } = await import("./image-acquisition");
  const release = await import("./release");
  const { API_SERVICE_ID, migrateBeforeApiUpdate } = await import("./api-migrations");
  const paths = repoPaths();
  assertCliDeploymentSecrets();
  mkdirSync(join(paths.infraDir, "data"), { recursive: true });
  control.provisionControlDirectories(paths.infraDir);
  const ids = [...new Set(options.serviceIds)].sort();
  const registry = new services.ServiceRegistry({ rootDir: paths.root });
  await registry.load();
  const targets = registry
    .list()
    .map((service) => service.manifest.id)
    .sort();
  const [firstId] = ids;
  if (firstId === undefined || ids.some((id) => !targets.includes(id)))
    throw Error("Unknown lifecycle target");
  if (
    !ids.includes("data-manager") &&
    services.serviceCreationDependencyIds(registry.list(), ids).includes("data-manager")
  )
    throw new ServiceLifecycleCommandError(
      1,
      "Coordinator maintenance required before service creation",
    );
  const inherited = cliControlContext();
  const seed = inherited
    ? await services.withServiceLifecycleReceiptAuthority(inherited.authority, () =>
        services.readServiceLifecycleReceipt({
          dataRoot: join(paths.infraDir, "data"),
          execution: inherited.authority.execution,
        }),
      )
    : undefined;
  const expected =
    options.expectedConfigurationRevisionId ??
    seed?.expectedRevisionId ??
    (await services.withConfigurationGenerationWriter(paths.infraDir, async () =>
      services.currentConfigurationGeneration(paths.infraDir),
    ));
  if (!expected) throw Error("An initial configuration generation is required");
  const operation =
    options.action === "update"
      ? {
          kind: "service.update" as const,
          serviceId: firstId,
          expectedConfigurationRevisionId: expected,
          ...(options.noDeps ? { noDeps: true } : {}),
        }
      : {
          kind: "service.start" as const,
          serviceId: firstId,
          expectedConfigurationRevisionId: expected,
        };
  const installation =
    inherited?.installation ??
    control.openControlInstallation({
      infraDir: paths.infraDir,
      role: "host-cli",
      serviceIds: targets,
    });
  if (!inherited) await pruneHostControlRecords(installation);
  const admittedAt = Date.now(),
    deadlineAt = admittedAt + ops.opsExecutionBudget(operation.kind).processMs;
  const operationFingerprint = ops.hostServiceLifecycleFingerprint(operation);
  const execution = inherited?.authority.execution ?? {
    executor: "host-cli" as const,
    principal: "host-cli" as const,
    executionId: randomUUID(),
    operationKey: ops.createControlRootOperationKey({
      notAfter: deadlineAt,
      nonce: randomBytes(16),
    }),
    operationFingerprint,
    deadlineAt,
    fingerprint: ops.executionFingerprint({
      kind: operation.kind,
      operationFingerprint,
      deadlineAt,
    }),
  };
  const finalRevisionId = inherited
    ? control.ownedServiceLifecycleFinalRevisionId(inherited.authority)
    : control.serviceLifecycleFinalRevisionId(execution.operationKey);
  const authority =
    inherited?.authority ??
    (await control.retainAdmittedControlExecution(installation, {
      execution,
      operation,
      kind: operation.kind,
      admittedAt,
      requestedDeadlineAt: deadlineAt,
      serviceIds: targets,
    }));
  // Set when data-manager never answered for this lifecycle's hardlink plan.
  let hardlinkOutcomeUnknown = false;
  if (inherited && !inherited.lease)
    throw Error("Delegated lifecycle requires its original borrowed lease");
  let owning = false;
  let store: services.ServiceLifecycleReceiptStore | undefined;
  let receipt: services.ServiceLifecycleReceipt | undefined;
  let lease: TargetLeaseAuthority | undefined;
  let finalCommit: ReturnType<typeof services.configurationGenerationWriterCommit>;
  let failureAttempted = false;
  const checkpoint = async (
    owned: services.VerifiedLifecycleOwnership,
    patch: Partial<services.ServiceLifecycleReceipt>,
  ) => {
    if (!store || !receipt) throw Error("Lifecycle receipt owner unavailable");
    const next = { ...receipt, ...patch, sequence: receipt.sequence + 1 };
    await store.checkpoint(receipt.sequence, next, owned);
    receipt = next;
  };
  const assertForward = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (!lease) throw Error("Lifecycle target lease unavailable");
    await assertControlExecutionForward(authority);
    await assertArtifactTargetLeaseForward(lease);
  };
  const failureEvidence = (
    last: services.ServiceLifecycleReceipt,
    committed: typeof finalCommit,
    error: unknown,
  ): Partial<services.ServiceLifecycleReceipt> => ({
    phase: committed && !last.finalRevisionId ? "unknown" : "failed",
    ...(committed ? { commit: "final_committed", finalRevisionId: committed.revisionId } : {}),
    followUp: committed ? "unknown" : last.finalRevisionId ? "failed" : "not_started",
    failure: {
      reason:
        error instanceof LifecycleConfigurationConflict
          ? "revision_conflict"
          : last.phase === "prepared"
            ? "pins"
            : last.phase === "pins_validated"
              ? "pull"
              : last.phase === "pulled"
                ? "receipt_io"
                : last.phase === "generation_committed"
                  ? "hardlinks"
                  : "recreate",
      failedServiceIds: ids,
    },
  });
  // The caller rethrows the original failure. An unflushed receipt remains unknown;
  // no competing pointer substitutes for it, and the target fence stays in place.
  const warnFailureNotRecorded = () =>
    log.warn("The lifecycle failure was not recorded; its targets stay fenced until reconciled.");
  // The receipt only accepts a newly recorded final revision from the writer that
  // committed it, so a step that commits and then fails records its failure itself.
  const recordFailure = async (owned: services.VerifiedLifecycleOwnership, error: unknown) => {
    if (failureAttempted || !receipt) return;
    failureAttempted = true;
    const committed = services.configurationGenerationWriterCommit(owned.writer) ?? finalCommit;
    try {
      await checkpoint(owned, failureEvidence(receipt, committed, error));
    } catch {
      warnFailureNotRecorded();
    }
  };
  // Runs outside every step. Cancellation or expiry can have ended forward ownership,
  // so this takes a fresh writer and records through the receipt-only entry.
  const recordContainedFailure = async (error: unknown) => {
    if (failureAttempted || !store || !receipt || !lease) return;
    failureAttempted = true;
    const opened = store,
      last = receipt,
      held = lease;
    try {
      await services.withConfigurationGenerationWriter(paths.infraDir, async (writer) => {
        const next = {
          ...last,
          ...failureEvidence(last, finalCommit, error),
          sequence: last.sequence + 1,
        };
        await opened.recordContainment(last.sequence, next, { writer, lease: held, authority });
        receipt = next;
      });
    } catch {
      warnFailureNotRecorded();
    }
  };
  /** Holds the writer only for `run`, which must not start a container. */
  const withWriterStep = async <T>(
    run: (owned: services.VerifiedLifecycleOwnership) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const held = lease;
    if (!held) throw Error("Lifecycle target lease unavailable");
    return services.withConfigurationGenerationWriter(
      paths.infraDir,
      (writer) =>
        services.withVerifiedLifecycleOwnership(
          { writer, lease: held, authority },
          async (owned) => {
            await assertForward(signal);
            try {
              return await run(owned);
            } catch (error) {
              await recordFailure(owned, error);
              throw error;
            } finally {
              finalCommit =
                services.configurationGenerationWriterCommit(owned.writer) ?? finalCommit;
            }
          },
        ),
      signal,
    );
  };
  // The release pins are part of the generation, so its revision covers them.
  const assertConfigurationUnchanged = (revisionId: string, conflict: string) => {
    if (services.currentConfigurationGeneration(paths.infraDir) !== revisionId)
      throw new LifecycleConfigurationConflict(conflict);
  };
  /**
   * Refuses the Docker effect that follows unless the configuration is still the
   * one this lifecycle expects. Releasing the writer leaves a short window before
   * Compose resolves the current generation; the writer step after the effect
   * re-checks both and fails the lifecycle if anything moved inside it.
   */
  const beforeDockerEffect = async (revisionId: string, conflict: string, signal?: AbortSignal) => {
    await withWriterStep(async () => assertConfigurationUnchanged(revisionId, conflict), signal);
    await assertForward(signal);
  };
  const { start, assertNativeCreation, startDependencies, ensureStartImages } =
    await leasedServiceStart(
      registry,
      ids,
      options,
      () => execution.deadlineAt,
      beforeDockerEffect,
    );
  const committedRevisionId = () => {
    if (!receipt?.finalRevisionId) throw Error("Lifecycle generation is not committed");
    return receipt.finalRevisionId;
  };
  const request: LifecycleOwnershipRequest = {
    execution,
    serviceIds: ids,
    expectedConfigurationRevisionId: expected,
    ...(inherited?.lease ? { inheritedLease: inherited.lease } : {}),
  };
  const effects: ServiceLifecycleEffects = {
    assertForward,
    async withOwnership(inner, run) {
      if (owning) {
        await assertForward(inner.signal);
        if (
          ops.canonicalJson(inner.execution) !== ops.canonicalJson(execution) ||
          inner.serviceIds.some((id) => !ids.includes(id))
        )
          throw Error("Lifecycle ownership cannot expand");
        return run();
      }
      lease =
        inherited?.lease ??
        (await control.acquireArtifactTargetLease({
          owner: authority,
          serviceIds: targets,
          signal: inner.signal,
        }));
      owning = true;
      try {
        await withWriterStep(async () => {
          assertConfigurationUnchanged(expected, "Lifecycle configuration revision conflict");
          store = await services.openServiceLifecycleReceipt({
            dataRoot: join(paths.infraDir, "data"),
            execution,
            serviceIds: ids,
            action: options.action,
            noDeps: options.noDeps ?? false,
            coordinatorMode: "ensure-running",
            expectedRevisionId: expected,
            seedRevisionId: seed?.seedRevisionId ?? null,
          });
          const opened = await store.read();
          if (opened.phase !== "prepared") throw Error("Retained lifecycle can only be observed");
          receipt = opened;
        }, inner.signal);
        const result = await run();
        await withWriterStep(
          (owned) => checkpoint(owned, { phase: "complete", followUp: "complete" }),
          inner.signal,
        );
        return result;
      } catch (error) {
        await recordContainedFailure(error);
        throw error;
      } finally {
        owning = false;
      }
    },
    async validatePins(selected, signal) {
      await withWriterStep(async (owned) => {
        assertConfigurationUnchanged(expected, "Lifecycle configuration revision conflict");
        if (
          release.touchesReleasePinnedServices(selected) &&
          !services.readAppliedRelease(paths.infraDir) &&
          services.releaseSelection().kind !== "local"
        )
          throw new ServiceLifecycleCommandError(
            1,
            "The applied configuration pins no release; select one with `compose release`",
          );
        await assertNativeCreation();
        await checkpoint(owned, { phase: "pins_validated" });
      }, signal);
    },
    async pull(selected, signal) {
      const conflict = "Lifecycle configuration revision conflict";
      await beforeDockerEffect(expected, conflict, signal);
      try {
        await pullComposeImages(selected, { loaded: registry.list(), signal });
      } catch (error) {
        if (!(error instanceof services.ImagePullError)) throw error;
        throw new ServiceLifecycleCommandError(
          1,
          `Image pull failed; refusing to recreate services: ${error.message}`,
        );
      }
      await withWriterStep(async (owned) => {
        assertConfigurationUnchanged(expected, conflict);
        await checkpoint(owned, { phase: "pulled" });
      }, signal);
    },
    async prepare({ coordinatorMode, signal }) {
      const rendered = await withWriterStep(async (owned) => {
        assertConfigurationUnchanged(expected, "Lifecycle configuration revision conflict");
        const committed = await renderComposeWithWriter(
          {
            expectedCurrentRevisionId: expected,
            revisionId: finalRevisionId,
          },
          owned.writer,
        );
        await checkpoint(owned, {
          phase: "generation_committed",
          finalRevisionId: committed.revisionId,
          commit: "final_committed",
        });
        return committed;
      }, signal);
      const plan = control.readGenerationHardlinkPlan(paths.infraDir, rendered.revisionId).plan;
      const conflict = "Lifecycle generation changed before hardlinks";
      const sdk = await import("@openmapx/core/data-manager-sdk"),
        { dataManagerUrl } = await import("./data-manager-url");
      const transport = sdk.createDataManagerTransport({
        baseUrl: dataManagerUrl(),
        authToken: cliDataManagerToken(),
        requestTimeoutMs: 15000,
        maxJsonBytes: 65536,
      });
      // Data Manager answers only once the API has migrated the database, so
      // the first start of a new instance, which has no data yet, cannot wait for it.
      const linking =
        plan.length > 0 && hardlinkPlanHasWork(plan, { rootDir: join(paths.infraDir, "data") });
      if (linking) {
        const ready = async () => {
          try {
            return sdk.unwrapDataManagerResponse(await sdk.getStatus({ transport })).ok;
          } catch {
            return false;
          }
        };
        if (!(await ready())) {
          if (coordinatorMode !== "ensure-running") throw coordinatorUnavailable();
          await ensureComposeImages(["data-manager"], {
            withDependencies: true,
            loaded: registry.list(),
            signal,
          });
          await beforeDockerEffect(rendered.revisionId, conflict, signal);
          const code = await dockerComposeStream(["up", "-d", "--no-recreate", "data-manager"]);
          if (code !== 0)
            throw new ServiceLifecycleCommandError(code, "Configuration coordinator Start failed");
          const until = Math.min(Date.now() + 30000, execution.deadlineAt);
          while (!(await ready())) {
            if (Date.now() >= until) throw coordinatorUnavailable();
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      }
      return withWriterStep(async (owned) => {
        assertConfigurationUnchanged(rendered.revisionId, conflict);
        let hardlinks: ServicePreparationResult["hardlinks"];
        try {
          hardlinks = linking
            ? await control.applyGenerationLinks({
                infraDir: paths.infraDir,
                revisionId: rendered.revisionId,
                transport,
                issuer: authority.execution,
                leaseId: owned.lease.leaseId,
              })
            : {
                applied: true,
                entries: plan.length,
                linked: 0,
                skipped: 0,
                pruned: 0,
                via: "none",
              };
        } catch (error) {
          if (error instanceof control.GenerationLinkUnknown) hardlinkOutcomeUnknown = true;
          throw error;
        }
        await checkpoint(owned, { phase: "hardlinks_applied", hardlinks });
        return { revisionId: rendered.revisionId, coordinatorMode, hardlinks };
      }, signal);
    },
    async recreate(selected, noDeps, signal) {
      const revisionId = committedRevisionId();
      const conflict = "Lifecycle generation changed before recreation";
      const dependencies = await assertNativeCreation();
      // Before the migration stops the API: a missing image or a dependency
      // that does not start leaves the running API and its database as they
      // are, and starting them never starts the old API on the migrated schema.
      await ensureStartImages(dependencies, selected, signal);
      await beforeDockerEffect(revisionId, conflict, signal);
      await startDependencies(
        dependencies,
        revisionId,
        conflict,
        "Service recreation failed",
        signal,
      );
      if (selected.includes(API_SERVICE_ID)) {
        const migrationCode = await migrateBeforeApiUpdate({ deps: !noDeps });
        if (migrationCode !== 0)
          throw new ServiceLifecycleCommandError(
            migrationCode,
            "Database migration failed; services were not replaced",
          );
        await beforeDockerEffect(revisionId, conflict, signal);
      }
      const code = await dockerComposeStream([
        "up",
        "-d",
        "--force-recreate",
        "--no-deps",
        ...selected,
      ]);
      if (code !== 0) throw new ServiceLifecycleCommandError(code, "Service recreation failed");
      await withWriterStep(async (owned) => {
        assertConfigurationUnchanged(revisionId, "Lifecycle generation changed during recreation");
        await checkpoint(owned, { phase: "recreated", followUp: "complete" });
      }, signal);
    },
  };
  const dataRoot = join(paths.infraDir, "data");
  /**
   * Runs in the process that recorded the failure, after every Docker effect has been
   * awaited. Only a hardlink child issued to data-manager can still be running, so
   * that case keeps its fence for `control resolve`. The caller rethrows the
   * original failure, which a release failing here must not replace.
   */
  const releaseAfterContainedFailure = async () => {
    if (inherited || lease?.mode !== "owner") return;
    const held = lease,
      key = execution.operationKey;
    try {
      // A failure before the receipt opened has run nothing and has nothing to record.
      if (!receipt)
        await control.retainControlEffectReceipt(authority, {
          outcome: "failed_without_effect",
          publication: "not_started",
          receipt: { kind: "not-started" },
        });
      else {
        const failed = await services.withServiceLifecycleReceiptAuthority(authority, () =>
          services.readServiceLifecycleReceipt({ dataRoot, execution }),
        );
        if (!services.lifecycleFailureHasNoSurvivor(failed, hardlinkOutcomeUnknown)) {
          if (hardlinkOutcomeUnknown)
            log.warn(
              `Operation ${key} keeps its service locks because data-manager did not report whether it applied the hardlink plan. Its record is infra/docker/state/host/lifecycle/${key}.json. \`openmapx control status\` shows the lease; once data-manager answers, \`openmapx control resolve --op ${key} --as committed|failed\` ends it, and \`openmapx data link\` applies the plan again.`,
            );
          return;
        }
        await control.retainControlEffectReceipt(authority, {
          outcome: "contained",
          publication: "committed",
          receipt: {
            kind: "service-lifecycle-contained-failure",
            failedReceiptDigest: control.controlDigest(failed),
          },
        });
      }
      await control.settleArtifactTargetLeaseChild(
        held,
        await control.verifyControlEffectSettlement(installation, execution),
      );
      await control.releaseArtifactTargetLease(held);
      lease = undefined;
    } catch (releaseError) {
      log.warn(
        `Operation ${key} could not release its service locks: ${releaseError instanceof Error ? releaseError.message : "unknown error"}`,
      );
    }
  };
  try {
    await effects.withOwnership(request, async () => {
      if (options.action === "update")
        await runServiceUpdate({ ...request, noDeps: options.noDeps }, effects);
      else {
        await effects.validatePins(ids);
        await prepareServiceLifecycle({ ...request, coordinatorMode: "ensure-running" }, effects);
        const revisionId = committedRevisionId();
        await start(revisionId);
        await withWriterStep(async (owned) => {
          assertConfigurationUnchanged(revisionId, "Lifecycle generation changed during Start");
          await checkpoint(owned, { phase: "recreated", followUp: "complete" });
        });
      }
    });
    if (!inherited && lease?.mode === "owner") {
      const verified = await services.withServiceLifecycleReceiptAuthority(authority, () =>
        services.readServiceLifecycleReceipt({ dataRoot, execution }),
      );
      if (verified.phase !== "complete" || !verified.finalRevisionId)
        throw Error("Exact completed lifecycle receipt required");
      await control.retainControlEffectReceipt(authority, {
        outcome: "committed",
        publication: "committed",
        receipt: { kind: "host-service-update", revisionId: verified.finalRevisionId },
      });
      await control.settleArtifactTargetLeaseChild(
        lease,
        await control.verifyControlEffectSettlement(installation, execution),
      );
      await control.releaseArtifactTargetLease(lease);
      lease = undefined;
    }
  } catch (error) {
    await releaseAfterContainedFailure();
    let cause = error;
    while (cause instanceof services.ConfigurationGenerationError && cause.cause instanceof Error)
      cause = cause.cause;
    throw cause;
  } finally {
    if (!inherited) {
      if (lease) control.closeArtifactTargetLeaseHandle(lease);
      control.closeControlInstallation(installation);
    }
  }
}

/** Shared once the caller owns the targets and has a committed generation. */
export async function leasedServiceStart(
  registry: InstanceType<typeof services.ServiceRegistry>,
  ids: string[],
  options: {
    action: "start" | "update";
    noDeps?: boolean;
    beforeDependencies?: (ids: string[]) => void;
    forceRecreate?: boolean;
  },
  deadlineAt: () => number,
  beforeDockerEffect: (revision: string, conflict: string, signal?: AbortSignal) => Promise<void>,
) {
  const { dockerComposeStream, dockerCompose } = await import("./docker");
  const { ensureComposeImages } = await import("./image-acquisition");
  type Dependencies = { healthy: string[]; started: string[] };
  /**
   * Refuses to create the coordinator implicitly, and returns the direct
   * dependencies of the selected services, by the condition they declare,
   * which a start or recreate starts first.
   */
  const assertNativeCreation = async (): Promise<Dependencies> => {
    if (options.noDeps) return { healthy: [], started: [] };
    const rendered = await dockerCompose(["config", "--format", "json"]);
    if (rendered.exitCode !== 0)
      throw new ServiceLifecycleCommandError(1, "Service creation dependencies unavailable");
    let closure: string[], dependencies: Dependencies;
    try {
      const configuration = JSON.parse(rendered.stdout) as unknown;
      closure = services.composeCreationDependencyIds(configuration, ids);
      dependencies = services.composeDependencyConditions(configuration, ids);
    } catch {
      throw new ServiceLifecycleCommandError(1, "Service creation dependencies unavailable");
    }
    if (!ids.includes("data-manager") && closure.includes("data-manager"))
      throw new ServiceLifecycleCommandError(
        1,
        "Coordinator maintenance required before service creation",
      );
    options.beforeDependencies?.(closure);
    return dependencies;
  };
  /**
   * Makes every image a start or recreate runs present before its first
   * Compose effect: the dependencies', which Compose starts with theirs, and
   * the selected services', which it starts on their own.
   */
  const ensureStartImages = async (
    { healthy, started }: Dependencies,
    selected: readonly string[],
    signal?: AbortSignal,
  ) => {
    const loaded = registry.list();
    const dependencyIds = [...healthy, ...started];
    if (dependencyIds.length)
      await ensureComposeImages(dependencyIds, { withDependencies: true, loaded, signal });
    await ensureComposeImages(selected, { withDependencies: false, loaded, signal });
  };
  // A start or recreate replaces no service but the selected ones and never
  // runs their old containers. Compose would also replace each dependency
  // whose configuration diverged, and when the operations agent runs this
  // command, stopping the agent kills it halfway. So only the dependencies are
  // started first, as they are, and the selected services are then created or
  // replaced on their own. The dependencies keep the conditions the selected
  // services declare: the ones needed healthy are waited for, within half of
  // what remains of the deadline; the ones needed started are not, so a
  // one-shot dependency that already exited is enough, as it is for Compose.
  const startDependencies = async (
    { healthy, started }: Dependencies,
    revisionId: string,
    conflict: string,
    failure: string,
    signal?: AbortSignal,
  ) => {
    if (healthy.length) {
      const seconds = services.composeDependencyWaitSeconds(deadlineAt() - Date.now());
      const code = await dockerComposeStream([
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        String(seconds),
        "--no-recreate",
        ...healthy,
      ]);
      if (code !== 0)
        throw new ServiceLifecycleCommandError(
          code,
          `The dependencies ${healthy.join(", ")} did not start or become healthy within ${seconds} seconds; nothing was replaced`,
        );
      await beforeDockerEffect(revisionId, conflict, signal);
    }
    if (started.length) {
      const code = await dockerComposeStream(["up", "-d", "--no-recreate", ...started]);
      if (code !== 0) throw new ServiceLifecycleCommandError(code, failure);
      await beforeDockerEffect(revisionId, conflict, signal);
    }
  };
  const start = async (revisionId: string, signal?: AbortSignal) => {
    const dependencies = await assertNativeCreation();
    const conflict = "Lifecycle generation changed before Start";
    await ensureStartImages(dependencies, ids, signal);
    await beforeDockerEffect(revisionId, conflict, signal);
    await startDependencies(dependencies, revisionId, conflict, "Service Start failed", signal);
    const code = await dockerComposeStream([
      "up",
      "-d",
      ...(ids.includes("data-manager")
        ? ["--no-recreate"]
        : options.forceRecreate
          ? ["--force-recreate"]
          : []),
      "--no-deps",
      ...ids,
    ]);
    if (code !== 0) throw new ServiceLifecycleCommandError(code, "Service Start failed");
  };
  return { start, assertNativeCreation, startDependencies, ensureStartImages };
}
