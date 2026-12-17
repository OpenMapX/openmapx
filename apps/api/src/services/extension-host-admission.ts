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
import type { services as coreServices } from "@openmapx/core/server";
import { db } from "../db";
import { writeAuditLog } from "../utils/audit-log";
import { safeErrorClass } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger";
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
  HOST_EXTENSION_ORIGIN,
  HostExtensionRefusal,
  lockExtension,
  lockedExtensionState,
  type RefusalReason,
  UnconfirmedExtensionChange,
} from "./extension-host-lock";
import {
  InvalidExtensionInstallPayloadError,
  normalizeExtensionInstallPayload,
} from "./extension-install-payload";
import { reviewExtensionInstallRequest } from "./extension-preview";
import {
  installedExtensionManifest,
  readExtensionSettingRows,
  sealExtensionSettings,
} from "./extension-settings";
import { installedExtensionRecord } from "./extension-state";
import { getExtensionCatalogEntry, getKillSwitch } from "./extension-store";
import { ExtensionStoreError } from "./extension-store-error";
import { jobRunner } from "./job-runner";
import { refuseWhileUpdateOpen, UpdateOpenConflict, UpdateOpenUnknown } from "./open-update-guard";

export { HOST_EXTENSION_ORIGIN };

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type InstallTarget = Extract<HostExtensionRequest, { action: "install" }>["target"];
type UpdateTarget = Extract<HostExtensionRequest, { action: "update" }>["target"];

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
      await lockExtension(tx, id);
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
  });
}

async function preview(
  request: Extract<HostExtensionRequest, { action: "resolve" | "preview" }>,
): Promise<HostExtensionResponse> {
  const resolved = await resolveInstallRequest(selector(request.target));
  if (request.action === "resolve") {
    const { manifest, sourceUrl, catalogUrl } = normalizeExtensionInstallPayload({ ...resolved });
    const installed = await installedExtensionRecord(manifest.id);
    return {
      outcome: "resolved",
      manifest,
      sourceUrl,
      catalogUrl,
      sourceTrust: resolved.sourceTrust,
      installedVersion: installed?.installedVersion ?? null,
    };
  }
  const { preview } = await reviewExtensionInstallRequest(resolved, request.inspections);
  if (!request.includeTransfers || !preview.confirmation) return { outcome: "preview", preview };
  // Existing integration values can acquire a host target. Pass through
  // ciphertext for the same key, never the cleartext of a secret.
  const transfers = [];
  for (const row of await readExtensionSettingRows(resolved.manifest.id)) {
    const entry = resolved.manifest.config?.find((c) => c.key === row.key);
    if (!entry?.targets.some((t) => "capability" in t || t.component.startsWith("service:")))
      continue;
    const { key, ciphertext, iv, tag, keyVersion, value } = row;
    if (entry.secret && ciphertext && iv && tag && keyVersion !== null)
      transfers.push({ key, sealed: { ciphertext, iv, tag, keyVersion } });
    else if (!entry.secret && ciphertext === null && value !== null) transfers.push({ key, value });
  }
  return { outcome: "preview", preview, transfers };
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
 * fresh review, also when it asks for nothing new. The host CLI backs up
 * before it asks.
 */
async function update(target: UpdateTarget): Promise<HostExtensionResponse> {
  const { id } = target;
  const installed = await installedExtensionRecord(id);
  if (installed?.installationKind !== "catalog" || !(await installedExtensionManifest(id)))
    throw new HostExtensionRefusal("not-installed");
  await refuseActiveJob(id);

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
  const payload = installPayload(resolved, target.confirmation, values);
  await refuseWhileUpdateOpen("extension.install", HOST_EXTENSION_ORIGIN);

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
    if (admitted.action === "resolve" || admitted.action === "preview")
      return await preview(admitted);
    if (admitted.action === "install") return await install(admitted.target);
    if (admitted.action === "update") return await update(admitted.target);
    if (admitted.action === "preflight") {
      const { id, operation } = admitted.target;
      await refuseWhileUpdateOpen("extension.install", HOST_EXTENSION_ORIGIN);
      if (operation === "purge" && admitted.target.transactionId) {
        const { admitRecordedPurge } = await import("./extension-host-reconcile");
        return {
          outcome: "admitted",
          claims: await admitRecordedPurge(id, admitted.target.transactionId),
        };
      }
      if (operation === "resume" || (operation === "disable" && admitted.target.transactionId)) {
        const { hostDecision, checkPendingActivation } = await import("./extension-host-decision");
        if (!admitted.target.transactionId) throw new HostExtensionRefusal("invalid");
        const decision = hostDecision(id, admitted.target.transactionId);
        if (!decision.pending || decision.next.state !== "enabled")
          throw new HostExtensionRefusal("invalid");
        await refuseActiveJob(id);
        if (operation === "resume") {
          const { preflightExtensionInstall } = await import("./extension-preview");
          await preflightExtensionInstall(decision.next);
          await checkPendingActivation(decision);
        }
        return { outcome: "admitted", claims: [] };
      }
      const refused = await checkLifecycleChange(
        operation === "remove"
          ? { action: operation, target: { id, data: "keep" } }
          : { action: operation === "settings" ? "disable" : operation, target: { id } },
      );
      if (refused)
        throw new HostExtensionRefusal(LIFECYCLE_REFUSALS[refused.body.code] ?? "invalid");
      const { claimsOf } = await import("./extension-name-claims");
      const claims = await claimsOf(id);
      if (operation === "purge") {
        const { pendingErasureCount } = await import("../privacy/extension-subject-data");
        if (
          await pendingErasureCount(
            claims.filter((c) => c.kind === "integration").map((c) => c.name),
          )
        )
          throw new HostExtensionRefusal("erasures-pending");
      }
      return { outcome: "admitted", claims };
    }
    if (admitted.action === "reconcile") {
      const { reconcileHostExtension } = await import("./extension-host-reconcile");
      const jobId = await reconcileHostExtension(admitted.target);
      return jobId ? { outcome: "queued", jobId } : { outcome: "reconciled" };
    }
    return await change(admitted);
  } catch (error) {
    if (error instanceof UnconfirmedExtensionChange) throw error;
    return { outcome: "refused", reason: refusalReason(error) };
  }
}
