/**
 * Only the host chooses an extension package or changes its lifecycle. Resolve
 * the manifest, trust and source again here. Queue each change and its audit
 * entry in one transaction. The API worker rechecks before changing anything.
 */
import {
  type HostExtensionRequest,
  type HostExtensionResponse,
  hostExtensionRequestSchema,
} from "@openmapx/core/api-contracts";
import { ACTIVE_JOB_STATUSES } from "@openmapx/core/jobs";
import type { services as coreServices } from "@openmapx/core/server";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { installedExtension } from "../db/installed-extension-schema";
import { writeAuditLog } from "../utils/audit-log";
import { safeErrorClass } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger";
import { backupStoreHolder } from "./backup-store-holder";
import {
  activeJobRefusal,
  admitDisable,
  admitEnable,
  admitPurge,
  admitRemove,
} from "./extension-admin-state";
import {
  ADMISSION_READ,
  approvedGrantIds,
  ExtensionInstallRequestError,
  enteredSettings,
  type ResolvedExtensionRequest,
  type Review,
  resolveCatalogEntry,
  resolveInstallRequest,
  reviewProblemRefusal,
  reviewSettingsRefusal,
} from "./extension-admission";
import { ExtensionPreflightError, type ExtensionRefusalCode } from "./extension-errors";
import {
  InvalidExtensionInstallPayloadError,
  normalizeExtensionInstallPayload,
} from "./extension-install-payload";
import { reviewExtensionInstallRequest } from "./extension-preview";
import { extensionJobPendingRecovery } from "./extension-rollback-retry";
import { installedExtensionManifest, sealExtensionSettings } from "./extension-settings";
import { installedExtensionRecord } from "./extension-state";
import { getExtensionCatalogEntry, getKillSwitch } from "./extension-store";
import { ExtensionStoreError } from "./extension-store-error";
import { EXTENSION_WORKFLOW_JOB_TYPES } from "./extension-workflow";
import { jobRunner } from "./job-runner";
import { refuseWhileUpdateOpen, UpdateOpenConflict, UpdateOpenUnknown } from "./open-update-guard";

/**
 * Who asks, where an administrator would: the update guard refuses a request
 * with an asker while an update is open, and the audit row names the host.
 */
export const HOST_EXTENSION_ORIGIN = "host";

type RefusalReason = Extract<HostExtensionResponse, { outcome: "refused" }>["reason"];
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type InstallTarget = Extract<HostExtensionRequest, { action: "install" }>["target"];
type UpdateTarget = Extract<HostExtensionRequest, { action: "update" }>["target"];

/** A COMMIT failure can mean that only its reply was lost. */
class UnconfirmedExtensionChange extends Error {}

/** A refusal decided here, answered with its reason. */
class HostExtensionRefusal extends Error {
  constructor(readonly reason: RefusalReason) {
    super(reason);
  }
}

/** How long an admission waits for another one of the same extension before it is refused busy. */
const ADMISSION_LOCK_TIMEOUT = "10s";
/** PostgreSQL's `lock_not_available`: a lock wait passed `lock_timeout`. */
const LOCK_NOT_AVAILABLE = "55P03";

const CODE_REASONS: Partial<Record<ExtensionRefusalCode, RefusalReason>> = {
  EXTENSION_REVOKED: "revoked",
  EXTENSION_REVOCATION_UNVERIFIED: "unavailable",
  EXTENSION_PLATFORM_UNSUPPORTED: "incompatible",
};

/** Store failures a later attempt may not meet; every other category is the extension's own. */
const UNAVAILABLE_STORE_CATEGORIES = new Set<ExtensionStoreError["category"]>([
  "source_storage_unavailable",
  "catalog_conflict",
  "invalid_catalog_snapshot",
  "catalog_acquisition_failed",
]);

function isLockTimeout(error: unknown): boolean {
  const source = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return (source?.code ?? source?.cause?.code) === LOCK_NOT_AVAILABLE;
}

/**
 * The reason a failure is answered with. A refusal the platform raises
 * deliberately keeps its meaning; anything else is unexpected, is logged by
 * its class only and is answered as unavailable. No message crosses.
 */
function refusalReason(error: unknown): RefusalReason {
  if (error instanceof HostExtensionRefusal) return error.reason;
  if (error instanceof UpdateOpenConflict) return "update-open";
  if (isLockTimeout(error)) return "busy";
  // A catalogue entry that is missing, or has lost its source, is not on offer.
  if (error instanceof ExtensionInstallRequestError)
    return (error.code && CODE_REASONS[error.code]) ?? "not-offered";
  if (error instanceof ExtensionPreflightError) return CODE_REASONS[error.code] ?? "review";
  if (error instanceof ExtensionStoreError)
    return UNAVAILABLE_STORE_CATEGORIES.has(error.category) ? "unavailable" : "invalid";
  if (error instanceof InvalidExtensionInstallPayloadError) return "invalid";
  // The agent could not say whether an update is open: asking again may answer.
  if (error instanceof UpdateOpenUnknown) return "unavailable";
  appLogger.add({
    level: "warn",
    source: "extension-host",
    message: "Host extension request failed",
    time: Date.now(),
    metadata: { errorClass: safeErrorClass(error) },
  });
  return "unavailable";
}

/** Exactly one selector, as the contract allows; nothing else of the target is read. */
function selector(target: { id?: string; manifestUrl?: string }) {
  if (target.id !== undefined && target.manifestUrl === undefined) return { id: target.id };
  if (target.manifestUrl !== undefined && target.id === undefined)
    return { manifestUrl: target.manifestUrl };
  throw new HostExtensionRefusal("invalid");
}

/** The first check of an install: an installed extension is updated, never installed again. */
async function refuseInstalled(id: string): Promise<void> {
  if (await installedExtensionRecord(id)) throw new HostExtensionRefusal("already-installed");
}

async function refuseActiveJob(id: string): Promise<void> {
  if (await activeJobRefusal(id)) throw new HostExtensionRefusal("busy");
}

/** The update's backup needs the backup store. */
async function refuseHeldBackupStore(): Promise<void> {
  if (await backupStoreHolder()) throw new HostExtensionRefusal("busy");
}

function refuseReview(
  review: Review,
  confirmation: string,
  manifest: coreServices.ExtensionManifest,
  values: Record<string, string>,
): void {
  if (reviewProblemRefusal(review, confirmation)) throw new HostExtensionRefusal("review");
  if (reviewSettingsRefusal(review, manifest, values)) throw new HostExtensionRefusal("settings");
}

/**
 * Whether a change of the extension is queued or running, and how it is
 * installed, read on the admission's transaction. The jobs are read first: a
 * change that has finished by then has already recorded the installation. The
 * worker must finish an interrupted rollback before publishing any package.
 * Other actions may proceed past a rollback of a different extension.
 */
async function lockedExtensionState(
  tx: Transaction,
  id: string,
  action: HostExtensionRequest["action"],
): Promise<{ active: boolean; installationKind: string | null }> {
  const recovering = extensionJobPendingRecovery();
  const jobs = await tx
    .select({ type: adminJob.type, payload: adminJob.payload, recovering })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.type, [...EXTENSION_WORKFLOW_JOB_TYPES]),
        adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES),
        or(
          recovering,
          sql`coalesce(${adminJob.result}->'observation'->>'reason', '') <> 'recovery_required'`,
        ),
      ),
    );
  let active = false;
  for (const job of jobs) {
    const { type, payload } = job;
    const value = (payload ?? {}) as { id?: unknown; manifest?: { id?: unknown } };
    const target = type === "extension.install" ? value.manifest?.id : value.id;
    if (job.recovering && (action === "install" || action === "update" || !target || target === id))
      throw new HostExtensionRefusal("recovery");
    if (target === id) active = true;
  }
  const [row] = await tx
    .select({ installationKind: installedExtension.installationKind })
    .from(installedExtension)
    .where(eq(installedExtension.id, id))
    .limit(1);
  return { active, installationKind: row?.installationKind ?? null };
}

/**
 * Runs the last checks and the queueing of one extension's admission with
 * that extension held: a second admission of it waits for this one and then
 * finds its job. Every step runs on the lock's transaction, so the job and its
 * audit row commit or roll back together, and no network read happens while
 * the lock is held. A wait past the timeout is refused busy.
 */
async function withExtensionAdmissionLock<T>(
  id: string,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  let submitted = false;
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('lock_timeout', ${ADMISSION_LOCK_TIMEOUT}, true)`);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`extension-admission:${id}`},0))`,
      );
      const result = await work(tx);
      submitted = true;
      return result;
    });
  } catch (error) {
    if (submitted) throw new UnconfirmedExtensionChange("Extension request unconfirmed");
    throw error;
  }
}

function installPayload(
  resolved: ResolvedExtensionRequest,
  confirmation: string,
  values: Record<string, string>,
  backup?: boolean,
) {
  const { manifest, sourceUrl, catalogUrl, sourceTrust } = resolved;
  return normalizeExtensionInstallPayload({
    manifest,
    sourceUrl,
    catalogUrl,
    sourceTrust,
    confirmation,
    // Secret values travel sealed for their row; only the job opens them.
    settings: sealExtensionSettings(manifest, values),
    ...(backup === undefined ? {} : { backup }),
  });
}

async function preview(
  target: Extract<HostExtensionRequest, { action: "preview" }>["target"],
): Promise<HostExtensionResponse> {
  const resolved = await resolveInstallRequest(selector(target));
  return { outcome: "preview", preview: (await reviewExtensionInstallRequest(resolved)).preview };
}

async function install(target: InstallTarget): Promise<HostExtensionResponse> {
  const chosen = selector(target);
  // An extension named by id is checked before anything is fetched.
  if (chosen.id !== undefined) {
    await refuseInstalled(chosen.id);
    await refuseActiveJob(chosen.id);
  }
  const resolved = await resolveInstallRequest(chosen);
  const { manifest } = resolved;
  if (chosen.id !== undefined) {
    if (manifest.id !== chosen.id) throw new HostExtensionRefusal("invalid");
  } else {
    await refuseInstalled(manifest.id);
    await refuseActiveJob(manifest.id);
  }
  const review = await reviewExtensionInstallRequest(resolved);
  // A review against an installed version is an update's.
  if (review.preview.changes !== null) throw new HostExtensionRefusal("already-installed");
  const values = enteredSettings(target.settings);
  refuseReview(review, target.confirmation, manifest, values);
  const payload = installPayload(resolved, target.confirmation, values);
  await refuseWhileUpdateOpen("extension.install", HOST_EXTENSION_ORIGIN);

  const jobId = await withExtensionAdmissionLock(manifest.id, async (tx) => {
    const state = await lockedExtensionState(tx, manifest.id, "install");
    if (state.active) throw new HostExtensionRefusal("busy");
    if (state.installationKind !== null) throw new HostExtensionRefusal("already-installed");
    const queued = await jobRunner.enqueue("extension.install", payload, null, tx);
    await writeAuditLog(
      {
        actorId: null,
        action: "extension.install",
        targetId: manifest.id,
        details: {
          origin: HOST_EXTENSION_ORIGIN,
          version: manifest.version,
          sourceTrust: resolved.sourceTrust,
          jobId: queued,
          grants: approvedGrantIds(review.preview),
          settingKeys: Object.keys(values).sort(),
        },
      },
      tx,
    );
    return queued;
  });
  return { outcome: "queued", jobId };
}

/**
 * An update re-pins an installed catalogue extension, named by its exact id,
 * to the catalogue's current version. It always needs the confirmation of a
 * fresh review, also when it asks for nothing new, and backs up first unless
 * asked not to.
 */
async function update(target: UpdateTarget): Promise<HostExtensionResponse> {
  const { id } = target;
  const installed = await installedExtensionRecord(id);
  if (installed?.installationKind !== "catalog" || !(await installedExtensionManifest(id)))
    throw new HostExtensionRefusal("not-installed");
  await refuseActiveJob(id);
  const backup = target.backup !== false;
  if (backup) await refuseHeldBackupStore();

  const entry = await getExtensionCatalogEntry(id);
  if (!entry) throw new HostExtensionRefusal("not-offered");
  const resolved = await resolveCatalogEntry(entry, await getKillSwitch(ADMISSION_READ));
  const { manifest } = resolved;
  if (manifest.id !== id) throw new HostExtensionRefusal("invalid");
  const review = await reviewExtensionInstallRequest(resolved);
  // A review without changes found no installed version to compare with.
  if (review.preview.changes === null) throw new HostExtensionRefusal("not-installed");
  const values = enteredSettings(target.settings);
  refuseReview(review, target.confirmation, manifest, values);
  const payload = installPayload(resolved, target.confirmation, values, backup);
  await refuseWhileUpdateOpen("extension.install", HOST_EXTENSION_ORIGIN);
  if (backup) await refuseHeldBackupStore();

  const jobId = await withExtensionAdmissionLock(id, async (tx) => {
    const state = await lockedExtensionState(tx, id, "update");
    if (state.active) throw new HostExtensionRefusal("busy");
    if (state.installationKind !== "catalog") throw new HostExtensionRefusal("not-installed");
    const queued = await jobRunner.enqueue("extension.install", payload, null, tx);
    await writeAuditLog(
      {
        actorId: null,
        action: "extension.update",
        targetId: id,
        details: {
          origin: HOST_EXTENSION_ORIGIN,
          version: manifest.version,
          jobId: queued,
          grants: approvedGrantIds(review.preview),
          settingKeys: Object.keys(values).sort(),
          backup,
        },
      },
      tx,
    );
    return queued;
  });
  return { outcome: "queued", jobId };
}

type LifecycleChange = Extract<
  HostExtensionRequest,
  { action: "enable" | "disable" | "remove" | "purge" }
>;

const LIFECYCLE_REFUSALS: Record<string, RefusalReason> = {
  EXTENSION_REVOKED: "revoked",
  EXTENSION_REVOCATION_UNVERIFIED: "unavailable",
  EXTENSION_ERASURES_PENDING: "erasures-pending",
  EXTENSION_INSTALLED: "already-installed",
  EXTENSION_NOT_INSTALLED: "not-installed",
  EXTENSION_NOT_RETAINED: "not-retained",
  EXTENSION_ALREADY_ENABLED: "already-enabled",
  EXTENSION_ALREADY_DISABLED: "already-disabled",
  EXTENSION_PLATFORM_UNSUPPORTED: "incompatible",
  EXTENSION_JOB_ACTIVE: "busy",
  EXTENSION_RECOVERY_PENDING: "recovery",
};

async function checkLifecycleChange(request: LifecycleChange) {
  const { id } = request.target;
  switch (request.action) {
    case "enable": {
      const result = await admitEnable(id);
      return "refusal" in result ? result.refusal : null;
    }
    case "disable":
      return admitDisable(id);
    case "remove":
      return admitRemove(id, request.target.data);
    case "purge":
      return admitPurge(id);
  }
}

/** Removal never implies purge. The operator chooses what to do with the
 * data and can purge a retained copy only while the extension is absent. */
async function change(request: LifecycleChange): Promise<HostExtensionResponse> {
  const { id } = request.target;
  const type = `extension.${request.action}` as const;
  const refused = await checkLifecycleChange(request);
  if (refused) throw new HostExtensionRefusal(LIFECYCLE_REFUSALS[refused.body.code] ?? "invalid");
  await refuseWhileUpdateOpen(type, HOST_EXTENSION_ORIGIN);
  const choice =
    request.action === "remove"
      ? { data: request.target.data }
      : request.action === "disable"
        ? { reason: "admin" }
        : {};
  const jobId = await withExtensionAdmissionLock(id, async (tx) => {
    const state = await lockedExtensionState(tx, id, request.action);
    if (state.active) throw new HostExtensionRefusal("busy");
    if (request.action === "purge") {
      if (state.installationKind !== null) throw new HostExtensionRefusal("already-installed");
    } else if (
      state.installationKind === null ||
      (request.action !== "remove" && state.installationKind !== "catalog")
    ) {
      throw new HostExtensionRefusal("not-installed");
    }
    const queued = await jobRunner.enqueue(type, { id, actorId: null, ...choice }, null, tx);
    await writeAuditLog(
      {
        actorId: null,
        action: type,
        targetId: id,
        details: { origin: HOST_EXTENSION_ORIGIN, jobId: queued, ...choice },
      },
      tx,
    );
    return queued;
  });
  return { outcome: "queued", jobId };
}

/** Never return a raw failure, URL or setting value on refusal. */
export async function admitHostExtension(
  request: HostExtensionRequest,
): Promise<HostExtensionResponse> {
  const parsed = hostExtensionRequestSchema.safeParse(request);
  if (!parsed.success) return { outcome: "refused", reason: "invalid" };
  try {
    const admitted = parsed.data;
    if (admitted.action === "preview") return await preview(admitted.target);
    if (admitted.action === "install") return await install(admitted.target);
    if (admitted.action === "update") return await update(admitted.target);
    return await change(admitted);
  } catch (error) {
    if (error instanceof UnconfirmedExtensionChange) throw error;
    return { outcome: "refused", reason: refusalReason(error) };
  }
}
