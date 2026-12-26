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
import { claimedExtensionIds } from "./extension-name-claims";
import {
  advisoryKey,
  type FeedAdvisory,
  feedAdvisoryFor,
  readRevocations,
} from "./extension-revocations";
import {
  extensionPendingErasures,
  installedExtensionIds,
  installedExtensionRecord,
} from "./extension-state";
import { getKillSwitch } from "./extension-store";

export type { ExtensionDisabledReason };

/** Loaded on use: the comparison reads the integration loader, which pulls in the whole runtime. */
async function requirementsOf(
  ids: readonly string[],
): Promise<Map<string, ComponentRequirement[]>> {
  const { installedExtensionRequirements } = await import("./extension-compatibility");
  return installedExtensionRequirements(ids);
}

export interface InstalledExtensionState {
  /** This release cannot run it, as "Needs attention" reports it. */
  incompatible: boolean;
  disabledReason: ExtensionDisabledReason | null;
  advisoryKey: string | null;
  pendingErasures: number;
}

/**
 * The state of each installed extension. The advisory comes from the stored
 * copy of the revocation feed and is reported as it is; a catalogue's own
 * block never counts against an installed copy. Neither the feed nor an
 * incompatible release disables anything: an enabled extension this release
 * cannot run stays enabled without its integrations.
 */
export async function installedExtensionStates(
  installed: readonly { id: string; installedVersion: string; enabled: boolean }[],
): Promise<Map<string, InstalledExtensionState>> {
  if (installed.length === 0) return new Map();
  const { document } = await readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
  const requirements = await requirementsOf(installed.map(({ id }) => id));
  const { extensionHeldBack } = await import("./extension-compatibility");
  const states = new Map<string, InstalledExtensionState>();
  for (const extension of installed) {
    const advisory = feedAdvisoryFor(document, extension.id, extension.installedVersion);
    const incompatible =
      incompatibleRequirements(requirements.get(extension.id) ?? []).length > 0 ||
      extensionHeldBack(extension.id);
    states.set(extension.id, {
      incompatible,
      disabledReason: extension.enabled ? null : incompatible ? "incompatible" : "admin",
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
  if (!extension)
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
  if (!extension) return refusal(404, "EXTENSION_NOT_INSTALLED", "Extension is not installed");
  return null;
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
  return null;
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
  if (!(await retainedExtensionIds()).includes(id))
    return refusal(404, "EXTENSION_NOT_RETAINED", `No data of extension "${id}" is kept`);
  return null;
}

/** Extension ids that still own data and are not installed: claimed ids without an `installed_extension` row. */
export async function retainedExtensionIds(): Promise<string[]> {
  const [claimed, installed] = await Promise.all([claimedExtensionIds(), installedExtensionIds()]);
  const present = new Set(installed);
  return claimed.filter((id) => !present.has(id));
}
