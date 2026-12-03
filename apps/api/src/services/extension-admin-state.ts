/**
 * What the extension administration routes decide before they queue a job, and
 * the state the installed list reports. Each answer is read now; the jobs check
 * again under the extension change lock before they change anything.
 */
import type { ExtensionDisabledReason } from "@openmapx/core/api-contracts";
import {
  type ComponentRequirement,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { REVOCATION_STORE_UNREADABLE_MESSAGE } from "./extension-errors";
import { type FeedAdvisory, feedAdvisoryFor, readRevocations } from "./extension-revocations";
import { findExtensionJobPendingRecovery } from "./extension-rollback-retry";
import {
  acknowledgedAdvisoryKeys,
  activeExtensionJobIds,
  extensionPendingErasures,
  installedExtensionRecord,
} from "./extension-state";

export type { ExtensionDisabledReason };

/** Loaded on use: the comparison reads the integration loader, which pulls in the whole runtime. */
async function requirementsOf(
  ids: readonly string[],
): Promise<Map<string, ComponentRequirement[]>> {
  if (ids.length === 0) return new Map();
  const { installedExtensionRequirements } = await import("./extension-compatibility");
  return installedExtensionRequirements(ids);
}

export interface InstalledExtensionState {
  disabledReason: ExtensionDisabledReason | null;
  advisoryKey: string | null;
  advisoryAcknowledged: boolean;
  pendingErasures: number;
}

/**
 * The state of each installed extension. The advisory comes from the stored
 * copy of the revocation feed, which is always readable; a catalogue's own
 * block never counts against an installed copy.
 */
export async function installedExtensionStates(
  installed: readonly { id: string; installedVersion: string; enabled: boolean }[],
): Promise<Map<string, InstalledExtensionState>> {
  const { document } = await readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
  const disabled = installed.filter((extension) => !extension.enabled).map(({ id }) => id);
  const requirements = await requirementsOf(disabled);
  const states = new Map<string, InstalledExtensionState>();
  for (const extension of installed) {
    const advisory = feedAdvisoryFor(document, extension.id, extension.installedVersion);
    const advisoryAcknowledged = advisory
      ? (await acknowledgedAdvisoryKeys(extension.id)).has(advisory.key)
      : false;
    let disabledReason: ExtensionDisabledReason | null = null;
    if (!extension.enabled) {
      if (incompatibleRequirements(requirements.get(extension.id) ?? []).length > 0)
        disabledReason = "incompatible";
      else disabledReason = advisory ? "advisory" : "admin";
    }
    states.set(extension.id, {
      disabledReason,
      advisoryKey: advisory?.key ?? null,
      advisoryAcknowledged,
      pendingErasures: await extensionPendingErasures(extension.id),
    });
  }
  return states;
}

/** A refusal of a route, with its stable code and the reason an administrator reads. */
export interface ExtensionAdminRefusal {
  status: 404 | 409;
  body:
    | { code: string; error: string }
    | { code: "EXTENSION_ADVISORY_UNACKNOWLEDGED"; error: string; advisory: AdvisoryAnswer }
    | { code: "EXTENSION_ERASURES_PENDING"; error: string; pendingErasures: number };
}
type AdvisoryAnswer = Pick<FeedAdvisory, "key" | "reason" | "maxVersion">;

function refusal(status: 404 | 409, code: string, error: string): ExtensionAdminRefusal {
  return { status, body: { code, error } };
}

/** A change of this extension whose undo has not finished refuses a new one. */
async function pendingRecovery(id: string): Promise<ExtensionAdminRefusal | null> {
  const stuck = await findExtensionJobPendingRecovery();
  if (stuck?.extensionId !== id) return null;
  return refusal(
    409,
    "EXTENSION_RECOVERY_PENDING",
    `Job ${stuck.id} has not finished undoing a change of extension "${id}"; resolve what blocks it and retry its recovery in Activity or with "pnpm openmapx extensions recover ${stuck.id}", then try again`,
  );
}

/**
 * One change of an extension at a time: a second one queued behind the first
 * would be decided on a state the first is about to change, and would fail, or
 * undo it, minutes later in Activity. A job parked until its undo is retried
 * is not counted here; `pendingRecovery` names it with what to do.
 */
export async function activeJobRefusal(id: string): Promise<ExtensionAdminRefusal | null> {
  if (!(await activeExtensionJobIds()).has(id)) return null;
  return refusal(
    409,
    "EXTENSION_JOB_ACTIVE",
    `Another change of extension "${id}" is queued or running; wait for it to finish (see Activity), then try again`,
  );
}

/**
 * Whether an enable may be queued, and with which acknowledgement. An
 * advisory already acknowledged is not asked for again; one the request
 * acknowledges is passed to the job only when it was needed.
 */
export async function admitEnable(
  id: string,
  acknowledgeAdvisory: string | undefined,
): Promise<{ refusal: ExtensionAdminRefusal } | { acknowledgedAdvisoryKey?: string }> {
  const extension = await installedExtensionRecord(id);
  if (extension?.installationKind !== "catalog")
    return { refusal: refusal(404, "EXTENSION_NOT_INSTALLED", "Extension is not installed") };
  if (extension.enabled)
    return { refusal: refusal(409, "EXTENSION_ALREADY_ENABLED", "Extension is already enabled") };
  const requirements = await requirementsOf([id]);
  if (incompatibleRequirements(requirements.get(id) ?? []).length > 0)
    return {
      refusal: refusal(
        409,
        "EXTENSION_PLATFORM_UNSUPPORTED",
        "This OpenMapX version cannot run the extension",
      ),
    };
  const busy = (await pendingRecovery(id)) ?? (await activeJobRefusal(id));
  if (busy) return { refusal: busy };
  const { document, unverified } = await readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
  if (unverified)
    return {
      refusal: refusal(409, "EXTENSION_REVOCATION_UNVERIFIED", REVOCATION_STORE_UNREADABLE_MESSAGE),
    };
  const advisory = feedAdvisoryFor(document, id, extension.installedVersion);
  if (!advisory || (await acknowledgedAdvisoryKeys(id)).has(advisory.key)) return {};
  if (acknowledgeAdvisory === advisory.key) return { acknowledgedAdvisoryKey: advisory.key };
  return {
    refusal: {
      status: 409,
      body: {
        code: "EXTENSION_ADVISORY_UNACKNOWLEDGED",
        error: "Extension is under a security advisory",
        advisory: { key: advisory.key, reason: advisory.reason, maxVersion: advisory.maxVersion },
      },
    },
  };
}

export async function admitDisable(id: string): Promise<ExtensionAdminRefusal | null> {
  const extension = await installedExtensionRecord(id);
  if (extension?.installationKind !== "catalog")
    return refusal(404, "EXTENSION_NOT_INSTALLED", "Extension is not installed");
  if (!extension.enabled)
    return refusal(409, "EXTENSION_ALREADY_DISABLED", "Extension is already disabled");
  return (await pendingRecovery(id)) ?? (await activeJobRefusal(id));
}

/**
 * Whether an uninstall may be queued. Keeping the data while erasures of it
 * are owed would leave data the subjects asked to have removed.
 */
export async function admitRemove(
  id: string,
  data: "keep" | "remove",
): Promise<ExtensionAdminRefusal | null> {
  if (!(await installedExtensionRecord(id)))
    return refusal(404, "EXTENSION_NOT_INSTALLED", "Extension is not installed");
  if (data === "keep") {
    const pendingErasures = await extensionPendingErasures(id);
    if (pendingErasures > 0)
      return {
        status: 409,
        body: {
          code: "EXTENSION_ERASURES_PENDING",
          error: "Erasure requests for this extension's data are pending",
          pendingErasures,
        },
      };
  }
  return (await pendingRecovery(id)) ?? (await activeJobRefusal(id));
}

/**
 * Whether a purge may be queued: only for an extension that is not installed
 * and whose data an uninstall kept. Any other id would only make the agent
 * look for volumes and networks that carry it.
 */
export async function admitPurge(id: string): Promise<ExtensionAdminRefusal | null> {
  if (await installedExtensionRecord(id))
    return refusal(
      409,
      "EXTENSION_INSTALLED",
      `Extension "${id}" is installed; uninstall it with its data instead`,
    );
  const busy = (await pendingRecovery(id)) ?? (await activeJobRefusal(id));
  if (busy) return busy;
  // Loaded on use: the lifecycle jobs pull in the installer and its runtime.
  const { retainedExtensionIds } = await import("./extension-lifecycle");
  if (!(await retainedExtensionIds()).includes(id))
    return refusal(404, "EXTENSION_NOT_RETAINED", `No data of extension "${id}" is kept`);
  return null;
}
