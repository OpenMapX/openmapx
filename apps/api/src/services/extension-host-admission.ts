import {
  type HostExtensionRequest,
  type HostExtensionResponse,
  hostExtensionRequestSchema,
} from "@openmapx/core/api-contracts";
import { safeErrorClass } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger";
import { admitDisable, admitEnable, admitPurge, admitRemove } from "./extension-admin-state";
import { ExtensionInstallRequestError, resolveInstallRequest } from "./extension-admission";
import { ExtensionPreflightError, type ExtensionRefusalCode } from "./extension-errors";
import {
  HOST_EXTENSION_ORIGIN,
  HostExtensionRefusal,
  type RefusalReason,
  UnconfirmedExtensionChange,
} from "./extension-host-lock";
import { InvalidExtensionSourceError, normalizeExtensionSource } from "./extension-manifest";
import { reviewExtensionInstallRequest } from "./extension-preview";
import { installedExtensionRecord } from "./extension-state";
import { ExtensionStoreError } from "./extension-store-error";
import {
  refuseDuringReleaseUpdate,
  UpdateOpenConflict,
  UpdateOpenUnknown,
} from "./open-update-guard";

export { HOST_EXTENSION_ORIGIN };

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
  if (error instanceof ExtensionStoreError) {
    if (error.category === "digest_mismatch") return "manifest-digest";
    if (error.category === "version_mismatch") return "catalog-version";
    return UNAVAILABLE_STORE_CATEGORIES.has(error.category) ? "unavailable" : "invalid";
  }
  if (error instanceof InvalidExtensionSourceError) return "invalid";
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

async function requireParentForExistingExtension(id: string) {
  const { missingHostExtensionParents } = await import("./extension-host-decision");
  if ((await missingHostExtensionParents()).includes(id))
    throw new HostExtensionRefusal("reinstall");
}

async function preview(
  request: Extract<HostExtensionRequest, { action: "resolve" | "preview" }>,
): Promise<HostExtensionResponse> {
  if (request.target.id) await requireParentForExistingExtension(request.target.id);
  const resolved = await resolveInstallRequest(selector(request.target));
  if (!request.target.id) await requireParentForExistingExtension(resolved.manifest.id);
  if (request.action === "resolve") {
    const { manifest, sourceUrl, catalogUrl } = normalizeExtensionSource({ ...resolved });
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
  return { outcome: "preview", preview };
}

const LIFECYCLE_REFUSALS: Record<string, RefusalReason> = {
  EXTENSION_REVOKED: "revoked",
  EXTENSION_REVOCATION_UNVERIFIED: "unavailable",
  EXTENSION_ERASURES_PENDING: "erasures-pending",
  EXTENSION_INSTALLED: "already-installed",
  EXTENSION_NOT_INSTALLED: "not-installed",
  EXTENSION_NOT_RETAINED: "not-retained",
  EXTENSION_ALREADY_ENABLED: "already-enabled",
  EXTENSION_PLATFORM_UNSUPPORTED: "incompatible",
};

async function checkLifecycleChange(
  id: string,
  operation: "enable" | "disable" | "settings" | "remove" | "purge",
) {
  switch (operation) {
    case "enable": {
      const result = await admitEnable(id);
      return "refusal" in result ? result.refusal : null;
    }
    case "settings":
    case "disable":
      return admitDisable(id);
    case "remove":
      return admitRemove(id, "keep");
    case "purge":
      return admitPurge(id);
  }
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
    await requireParentForExistingExtension(admitted.target.id);
    if (admitted.action === "preflight") {
      const { id, operation } = admitted.target;
      if (operation === "recover") return { outcome: "admitted", claims: [] };
      await refuseDuringReleaseUpdate();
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
        if (operation === "resume") {
          const { preflightExtensionInstall } = await import("./extension-preview");
          await preflightExtensionInstall(decision.next);
          await checkPendingActivation(decision);
        }
        return { outcome: "admitted", claims: [] };
      }
      const refused = await checkLifecycleChange(id, operation);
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
    throw new HostExtensionRefusal("invalid");
  } catch (error) {
    if (error instanceof UnconfirmedExtensionChange) throw error;
    return { outcome: "refused", reason: refusalReason(error) };
  }
}
