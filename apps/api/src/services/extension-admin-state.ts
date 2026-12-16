/**
 * What the host checks before queuing a lifecycle job, and
 * the state the installed list reports. Each answer is read now; the jobs check
 * again under the extension change lock before they change anything.
 */
import type { ExtensionDisabledReason } from "@openmapx/core/api-contracts";
import {
  type ComponentRequirement,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { criticalAdvisoryFor } from "./extension-critical-advisory";
import { REVOCATION_UNVERIFIED_MESSAGE } from "./extension-errors";
import {
  advisoryKey,
  type FeedAdvisory,
  feedAdvisoryFor,
  readRevocations,
} from "./extension-revocations";
import { findExtensionJobPendingRecovery } from "./extension-rollback-retry";
import {
  activeExtensionJobIds,
  extensionPendingErasures,
  installedExtensionRecord,
} from "./extension-state";
import { getKillSwitch } from "./extension-store";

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
  pendingErasures: number;
}

/**
 * The state of each installed extension. The advisory comes from the stored
 * copy of the revocation feed and is reported as it is; a catalogue's own
 * block never counts against an installed copy. The feed never disables
 * anything, so a disabled extension is disabled because this release cannot
 * run it or because an operator disabled it, never because of an advisory.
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
    let disabledReason: ExtensionDisabledReason | null = null;
    if (!extension.enabled)
      disabledReason =
        incompatibleRequirements(requirements.get(extension.id) ?? []).length > 0
          ? "incompatible"
          : "admin";
    states.set(extension.id, {
      disabledReason,
      advisoryKey: advisory?.key ?? null,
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
    | { code: "EXTENSION_REVOKED"; error: string; advisory: AdvisoryAnswer }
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
    `Job ${stuck.id} has not finished undoing a change of extension "${id}"; resolve what blocks it and retry its recovery in Activity or with "openmapx extensions recover ${stuck.id}", then try again`,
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
 * Whether an enable may be queued. An extension a current critical advisory
 * from the catalogue or the feed covers is refused. A version
 * newer than the advisory covers is not, and a withdrawal alone never stops
 * an enable. The enable job asks the same again before it changes anything.
 */
export async function admitEnable(
  id: string,
): Promise<{ refusal: ExtensionAdminRefusal } | Record<string, never>> {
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
  // Afresh; the stored copy, the last answer this host could read, stands in
  // when the feed cannot be read.
  const kill = await getKillSwitch({ maxAgeMs: 0 });
  if (kill.unverified)
    return {
      refusal: refusal(409, "EXTENSION_REVOCATION_UNVERIFIED", REVOCATION_UNVERIFIED_MESSAGE),
    };
  const advisory = criticalAdvisoryFor(kill, id, extension.installedVersion);
  if (!advisory) return {};
  return {
    refusal: {
      status: 409,
      body: {
        code: "EXTENSION_REVOKED",
        error:
          advisory.maxVersion === undefined
            ? "Extension is under a security advisory that covers every version; it cannot be enabled"
            : "Extension is under a security advisory that covers its installed version; update it to a later version to enable it",
        advisory: {
          key: advisoryKey("critical", id, advisory),
          reason: advisory.reason,
          maxVersion: advisory.maxVersion ?? null,
        },
      },
    },
  };
}

/**
 * An operator may disable an extension whatever the feed says of it. A
 * disabled one is disabled again: the job finishes a teardown that stopped
 * half way, such as an offline disable's, and changes nothing else.
 */
export async function admitDisable(id: string): Promise<ExtensionAdminRefusal | null> {
  const extension = await installedExtensionRecord(id);
  if (extension?.installationKind !== "catalog")
    return refusal(404, "EXTENSION_NOT_INSTALLED", "Extension is not installed");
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
