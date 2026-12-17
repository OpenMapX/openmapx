import { randomBytes as nodeRandomBytes } from "node:crypto";
import {
  type ControlInstallation,
  keepExecutionRowsIn,
  type LeaseStore,
  startControlPrune,
} from "@openmapx/core/build-artifacts";
import {
  executionFingerprint,
  OPS_MAX_EVENT_BATCH,
  OPS_PROTOCOL_VERSION,
  type OpsErrorClass,
  type OpsOperation,
  type OpsOperationKind,
  type OpsResourcePolicy,
  type OpsRole,
  opsSuccess,
  redactedOpsError,
} from "@openmapx/core/ops";
import Fastify, { type FastifyInstance } from "fastify";
import {
  classify,
  createAdmission,
  DEFAULT_BODY_LIMIT,
  OPERATION_ID_PATTERN,
  ReplayCache,
  requestIdFromBody,
  resolveRole,
  supportedPeer,
  validRequestId,
} from "./admission";
import { BACKUP_STREAM_SOCKET_IDLE_MS, type BackupClaims } from "./backup-claims";
import { registerBackupStreamRoutes } from "./backup-streams/routes";
import type { BackupStreams } from "./backup-streams/store";
import { registerOpsIngressRateLimit } from "./ingress-rate-limit";
import { createJobRunner, type OpsAuditResult } from "./job-run";
import { DEFAULT_JOB_ENTRIES, type JobRecord, JobTable } from "./job-table";
import type { OpsJobJournal } from "./journal";
import { pendingHandoffs } from "./maintenance";
import { createPolicyResourceClaimer, type OpsResourceClaimer } from "./policy";
import { productionOwnedServices } from "./production-runtime";
import {
  createUnavailableRuntime,
  dispatchOpsOperation,
  type OpsExecutionContext,
  type OpsRuntime,
} from "./runtime";
import { createTerminalSettlement } from "./settlement";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_READ_CONCURRENCY = 4;
const DEFAULT_REPLAY_ENTRIES = 10_000;
const DEFAULT_JOB_RETENTION_MS = 60 * 60_000;
const DEFAULT_ADMISSION_TIMEOUT_MS = 15_000;

export interface OpsAuditEvent {
  role: OpsRole;
  kind: OpsOperationKind | "invalid";
  resourceId: string;
  result: OpsAuditResult;
  durationMs: number;
  errorClass?: OpsErrorClass;
  /** The lease that refused a busy operation. */
  heldBy?: string;
}

export interface BuildOpsAgentServerOptions {
  /** The agent's read claims on backups; a prepared update ends them. */
  backupClaims?: BackupClaims;
  /** Backup streams `backup.export.open` opened, served on their own route. */
  backupStreams?: BackupStreams;
  controlInstallation?: ControlInstallation;
  /** The agent's lease store, for the leases data-manager and the host CLI hold. */
  leaseStore?: LeaseStore;
  tokens: Record<OpsRole, string>;
  releaseRecovery?: { ready: boolean; reason?: "recovery_required" };
  resourcePolicy?: OpsResourcePolicy;
  resourceClaimer?: OpsResourceClaimer;
  journal?: OpsJobJournal;
  runtime?: OpsRuntime;
  dispatch?: (
    operation: OpsOperation,
    runtime: OpsRuntime,
    context: OpsExecutionContext,
  ) => Promise<unknown>;
  audit?: (event: OpsAuditEvent) => void;
  now?: () => Date;
  randomBytes?: (size: number) => Uint8Array;
  bodyLimit?: number;
  operationTimeoutMs?: number;
  maxConcurrency?: number;
  maxReadConcurrency?: number;
  maxReplayEntries?: number;
  maxJobEntries?: number;
  jobRetentionMs?: number;
  claimTimeoutMs?: number;
}

export function buildOpsAgentServer(options: BuildOpsAgentServerOptions): FastifyInstance {
  if (new Set(Object.values(options.tokens)).size !== Object.keys(options.tokens).length) {
    throw new Error("Ops agent caller credentials must be distinct");
  }
  const app = Fastify({
    logger: false,
    bodyLimit: options.bodyLimit ?? DEFAULT_BODY_LIMIT,
    requestTimeout: 0,
    connectionTimeout: DEFAULT_ADMISSION_TIMEOUT_MS,
  });
  registerOpsIngressRateLimit(app);
  app.addHook("onRequest", async (request, reply) => {
    const config = request.routeOptions.config as { backupStreamBytes?: boolean };
    const backupStream = config.backupStreamBytes === true;
    // Fastify's injected transport has a minimal socket. Real connections keep
    // their idle timeout; admission also retains its independent destroy timer.
    // A backup stream's reader may read nothing while it uploads one buffered
    // part over a slow uplink.
    request.raw.socket.setTimeout?.(
      backupStream ? BACKUP_STREAM_SOCKET_IDLE_MS : DEFAULT_ADMISSION_TIMEOUT_MS,
    );
    if (backupStream) return;
    const timer = setTimeout(() => request.raw.destroy(), DEFAULT_ADMISSION_TIMEOUT_MS);
    timer.unref?.();
    const clear = () => {
      clearTimeout(timer);
      request.raw.off("end", clear);
      request.raw.off("aborted", clear);
      reply.raw.off("close", clear);
    };
    request.raw.once("end", clear);
    request.raw.once("aborted", clear);
    reply.raw.once("close", clear);
  });
  if (options.backupStreams)
    registerBackupStreamRoutes(app, {
      streams: options.backupStreams,
      apiToken: options.tokens.api,
      admissionsOpen: () =>
        !options.controlInstallation || pendingHandoffs(options.controlInstallation).size === 0,
    });
  const _backupClaims = options.backupClaims ?? options.backupStreams?.claims;
  const runtime = options.runtime ?? createUnavailableRuntime();
  const dispatch =
    options.dispatch ??
    ((operation, adapter, context) => dispatchOpsOperation(adapter, operation, context));
  const now = options.now ?? (() => new Date());
  const journal: OpsJobJournal =
    options.journal ??
    ({
      records: () => [],
      foreignRecords: () => [],
      replace: async () => undefined,
    } satisfies OpsJobJournal);
  let literalProductionRuntime = false;
  try {
    productionOwnedServices(runtime);
    literalProductionRuntime = true;
  } catch {
    /* Generic runtimes retain cache-only ownership. */
  }
  const resourceClaimer =
    options.resourceClaimer ?? createPolicyResourceClaimer(options.resourcePolicy ?? {});
  const settlement = createTerminalSettlement();
  const maxJobEntries = Math.min(options.maxJobEntries ?? DEFAULT_JOB_ENTRIES, DEFAULT_JOB_ENTRIES);
  const table = new JobTable({
    journal,
    now,
    maxJobEntries,
    jobRetentionMs: Math.max(options.jobRetentionMs ?? DEFAULT_JOB_RETENTION_MS, 72 * 60 * 60_000),
    controlRoots: options.controlInstallation !== undefined,
    settlement,
  });
  // The agent's operations keep their execution rows on their journal rows.
  if (options.controlInstallation)
    keepExecutionRowsIn(options.controlInstallation, table.executionRows());
  /** Aborts as the agent closes: a release helper's observation and data links run until then. */
  const dispatchJob = (job: JobRecord, context: OpsExecutionContext) => {
    const operation = job.operation;
    return dispatch(operation, runtime, context);
  };
  const audit = (
    role: OpsRole,
    kind: OpsOperationKind | "invalid",
    resourceId: string,
    result: OpsAuditResult,
    startedAt: number,
    errorClass?: OpsErrorClass,
  ) => {
    try {
      options.audit?.({
        role,
        kind,
        resourceId,
        result,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(errorClass ? { errorClass } : {}),
      });
    } catch {
      // Audit is deliberately best effort and cannot change protocol state.
    }
  };
  const runner = createJobRunner({
    table,
    runtime,
    dispatchJob,

    classify,
    literalProductionRuntime,
    audit,
    now,
  });
  let stopControlPrune: (() => Promise<void>) | undefined;
  app.addHook("preClose", async () => {
    await stopControlPrune?.();
  });
  app.addHook("onClose", () => table.close());

  app.setErrorHandler((error, request, reply) => {
    const limited = (error as { statusCode?: number }).statusCode === 429;
    const statusCode = limited
      ? 429
      : (error as { statusCode?: number }).statusCode === 413
        ? 413
        : 400;
    return reply
      .code(statusCode)
      .send(
        redactedOpsError(requestIdFromBody(request.body), limited ? "busy" : "validation", error),
      );
  });
  app.get("/v1/protocol", async (request, reply) => {
    const requestId = validRequestId(request.headers["x-ops-request-id"]);
    if (!resolveRole(request.headers.authorization, options.tokens))
      return reply.code(401).send(redactedOpsError(requestId, "authentication"));
    return reply.send(opsSuccess(requestId, { versions: [OPS_PROTOCOL_VERSION] }));
  });
  app.get("/health", async () => {
    return {
      ok: true,
      ...(options.releaseRecovery ? { releaseRecovery: options.releaseRecovery } : {}),
    };
  });

  // No replay during restart. Rejoin the retained admissions and own-effect
  // records; absent containment evidence keeps its fence.
  app.addHook("onReady", async () => {
    // Entries past their retention go before any record is restored, so a
    // record the control prune removed is never looked up for them.
    await table.prune(now().getTime());
    if (options.controlInstallation) {
      const prune = startControlPrune(options.controlInstallation, {
        onError: (error) => console.warn("Control record prune failed", error),
        keep: (operationKey) => table.references(operationKey),
      });
      stopControlPrune = prune.stop;
      await prune.ready;
    }
  });

  app.post(
    "/v1/operations",
    { bodyLimit: options.bodyLimit ?? DEFAULT_BODY_LIMIT },
    createAdmission({
      tokens: options.tokens,
      controlInstallation: options.controlInstallation,
      leaseStore: options.leaseStore,
      releaseRecovery: options.releaseRecovery,
      resourceClaimer,
      bodyLimit: options.bodyLimit,
      operationTimeoutMs: options.operationTimeoutMs,
      claimTimeoutMs: options.claimTimeoutMs,
      maxConcurrency: options.maxConcurrency ?? DEFAULT_CONCURRENCY,
      maxReadConcurrency: options.maxReadConcurrency ?? DEFAULT_READ_CONCURRENCY,
      replay: new ReplayCache(options.maxReplayEntries ?? DEFAULT_REPLAY_ENTRIES),
      runtime,
      journal,
      literalProductionRuntime,
      dispatch,
      table,
      runner,
      audit,
      auditBusy: ({ role, kind, resourceId, durationMs, heldBy }) =>
        options.audit?.({
          role,
          kind,
          resourceId,
          result: "denied",
          durationMs,
          errorClass: "busy",
          heldBy,
        }),
      now,
      randomBytes: options.randomBytes ?? nodeRandomBytes,
    }),
  );

  app.get("/v1/operation-keys/:operationKey", async (request, reply) => {
    const requestId = validRequestId(request.headers["x-ops-request-id"]);
    const role = resolveRole(request.headers.authorization, options.tokens);
    if (!role) return reply.code(401).send(redactedOpsError(requestId, "authentication"));
    if (!supportedPeer(request))
      return reply.code(400).send(redactedOpsError(requestId, "unsupported_peer"));
    const operationKey = (request.params as { operationKey?: unknown }).operationKey;
    if (typeof operationKey !== "string" || !/^opk1_[A-Za-z0-9_-]{16,64}$/.test(operationKey)) {
      return reply.code(400).send(redactedOpsError(requestId, "validation"));
    }
    await table.prune(now().getTime());
    const foreign = table.foreignByKey(role, operationKey);
    // Like a status read: a finished configuration apply says what it settled.
    if (foreign)
      return reply
        .code(409)
        .send(redactedOpsError(requestId, "other_release", { settlement: foreign.settlement }));
    const job = table.byKey.get(`${role}:${operationKey}`);
    if (!job) return reply.code(404).send(redactedOpsError(requestId, "not_found"));
    const fingerprint = request.headers["x-ops-operation-fingerprint"];
    // The lookup names the operation body it would submit; an optional
    // execution fingerprint must match the retained identity as well.
    const bodyFingerprint = request.headers["x-ops-body-fingerprint"];
    if (typeof bodyFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(bodyFingerprint))
      return reply.code(400).send(redactedOpsError(requestId, "validation"));
    if (bodyFingerprint !== job.operationFingerprint)
      return reply.code(409).send(redactedOpsError(requestId, "conflict"));
    if (
      fingerprint !== undefined &&
      fingerprint !== job.fingerprint &&
      fingerprint !== bodyFingerprint
    )
      return reply.code(409).send(redactedOpsError(requestId, "conflict"));
    const requested = request.headers["x-ops-requested-deadline"];
    if (requested !== undefined) {
      const requestedDeadlineAt = Number(requested);
      if (
        typeof requested !== "string" ||
        !Number.isSafeInteger(requestedDeadlineAt) ||
        requestedDeadlineAt < 0
      )
        return reply.code(400).send(redactedOpsError(requestId, "validation"));
      const deadlineAt = Math.min(
        requestedDeadlineAt,
        job.parent?.deadlineAt ?? Infinity,
        job.admittedAt + job.deploymentBudgetMs,
      );
      if (
        executionFingerprint({
          kind: job.operation.kind,
          operationFingerprint: bodyFingerprint,
          deadlineAt,
          ...(job.parent ? { parent: job.parent } : {}),
        }) !== job.fingerprint
      )
        return reply.code(409).send(redactedOpsError(requestId, "conflict"));
    }
    return reply.code(200).send(opsSuccess(requestId, table.status(job)));
  });

  app.get("/v1/operations/:operationId", async (request, reply) => {
    const requestId = validRequestId(request.headers["x-ops-request-id"]);
    const role = resolveRole(request.headers.authorization, options.tokens);
    if (!role) return reply.code(401).send(redactedOpsError(requestId, "authentication"));
    if (!supportedPeer(request))
      return reply.code(400).send(redactedOpsError(requestId, "unsupported_peer"));
    const operationId = (request.params as { operationId?: unknown }).operationId;
    if (typeof operationId !== "string" || !OPERATION_ID_PATTERN.test(operationId)) {
      return reply.code(400).send(redactedOpsError(requestId, "validation"));
    }
    await table.prune(now().getTime());
    const foreign = table.foreign.get(operationId);
    // A finished configuration apply says what it settled, so its caller
    // settles without reading the result another release wrote.
    if (foreign?.role === role)
      return reply
        .code(409)
        .send(redactedOpsError(requestId, "other_release", { settlement: foreign.settlement }));
    const job = table.byId.get(operationId);
    if (!job || job.role !== role)
      return reply.code(404).send(redactedOpsError(requestId, "not_found"));
    return reply.code(200).send(opsSuccess(requestId, table.status(job)));
  });

  app.delete("/v1/operations/:operationId", async (request, reply) => {
    const requestId = validRequestId(request.headers["x-ops-request-id"]);
    const role = resolveRole(request.headers.authorization, options.tokens);
    if (!role) return reply.code(401).send(redactedOpsError(requestId, "authentication"));
    if (!supportedPeer(request))
      return reply.code(400).send(redactedOpsError(requestId, "unsupported_peer"));
    const operationId = (request.params as { operationId?: unknown }).operationId;
    if (typeof operationId !== "string" || !OPERATION_ID_PATTERN.test(operationId)) {
      return reply.code(400).send(redactedOpsError(requestId, "validation"));
    }
    await table.prune(now().getTime());
    if (table.foreign.get(operationId)?.role === role)
      return reply.code(409).send(redactedOpsError(requestId, "other_release"));
    const job = table.byId.get(operationId);
    if (!job || job.role !== role)
      return reply.code(404).send(redactedOpsError(requestId, "not_found"));
    if (request.headers["x-ops-operation-fingerprint"] !== job.fingerprint)
      return reply.code(409).send(redactedOpsError(requestId, "conflict"));
    if (job.terminalAt !== undefined)
      return reply.code(200).send(opsSuccess(requestId, table.status(job)));
    const controller = table.activeControllers.get(operationId);
    if (!controller) {
      return reply.code(409).send(redactedOpsError(requestId, "conflict"));
    }
    try {
      await table.transition(job, "termination_pending", {
        terminationRequestedAt: job.terminationRequestedAt ?? now().toISOString(),
      });
    } catch {
      table.forceRecoveryRequired(job);
      controller.abort();
      return reply.code(500).send(redactedOpsError(requestId, "runtime"));
    }
    controller.abort();
    const settlement = table.activeSettlements.get(operationId);
    if (settlement) {
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        settlement,
        new Promise<void>((resolve) => {
          waitTimer = setTimeout(resolve, 5_000);
        }),
      ]).finally(() => {
        if (waitTimer !== undefined) clearTimeout(waitTimer);
      });
    }
    return reply.code(200).send(opsSuccess(requestId, table.status(job)));
  });

  app.get("/v1/operations/:operationId/events", async (request, reply) => {
    const requestId = validRequestId(request.headers["x-ops-request-id"]);
    const role = resolveRole(request.headers.authorization, options.tokens);
    if (!role) return reply.code(401).send(redactedOpsError(requestId, "authentication"));
    const operationId = (request.params as { operationId?: unknown }).operationId;
    const query = request.query as { after?: unknown; limit?: unknown };
    const after = Number(query.after ?? 0);
    const limit = Number(query.limit ?? OPS_MAX_EVENT_BATCH);
    if (
      typeof operationId !== "string" ||
      !OPERATION_ID_PATTERN.test(operationId) ||
      !Number.isInteger(after) ||
      after < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > OPS_MAX_EVENT_BATCH
    ) {
      return reply.code(400).send(redactedOpsError(requestId, "validation"));
    }
    await table.prune(now().getTime());
    if (table.foreign.get(operationId)?.role === role)
      return reply.code(409).send(redactedOpsError(requestId, "other_release"));
    const job = table.byId.get(operationId);
    if (!job || job.role !== role) {
      return reply.code(404).send(redactedOpsError(requestId, "not_found"));
    }
    return reply.code(200).send(opsSuccess(requestId, table.events(job, after, limit)));
  });
  return app;
}
