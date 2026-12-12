import type { ExtensionDisabledReason } from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import {
  type ComponentRequirement,
  extensionManifestRequirement,
  HOST_PLATFORM_VERSIONS,
  type HostPlatformVersions,
  type Incompatibility,
  type IntegrationProtocols,
  incompatibleRequirements,
  integrationRequirement,
} from "@openmapx/extension-contracts/platform";
import { getIntegration } from "../integration-host";
import { processLogger } from "../process-logger";
import { getServiceSelectionSummary, type ServiceSelectionSummary } from "./admin-cli";
import { readServicesInspect } from "./agent-read-cache";
import { raiseAttention, resolveAttention } from "./attention";
import {
  type CommunityServicesSnapshot,
  readCommunityServices,
} from "./community-service-inventory";
import { feedAdvisoryFor, readRevocations } from "./extension-revocations";
import {
  activeExtensionJobIds,
  installedExtensionManifests,
  installedExtensionRecord,
  serializeExtensionChecks,
} from "./extension-state";
import { jobRunner } from "./job-runner";
import { readReleaseStatus } from "./release-status";
import { getServiceRegistry } from "./service-registry";

/**
 * What the extension and each of its components require, from what this
 * release holds for them:
 * - the extension: its stored `extension.json`;
 * - a service: the `platform` of the manifest the operations agent loaded, the
 *   `platform` a set-aside repository's manifest requires, or "" when this
 *   release's manifest rules refuse it (never met, so always incompatible);
 * - an integration: the manifest the integration loader holds, also for one it
 *   left out as disabled or incompatible, with `webPlatform` only when the
 *   integration ships web code.
 * A component this release holds nothing for is left out; enabling it then
 * fails where it is selected or loaded.
 */
export async function extensionRequirements(extensionId: string): Promise<ComponentRequirement[]> {
  const extension = await installedExtensionRecord(extensionId);
  if (!extension) return [];
  return requirementsOf(extension, readCommunityServices);
}

/**
 * The requirements of the named installed extensions, from one inventory read
 * at most. When the operations agent cannot be asked, their service
 * components are left out of the comparison, so a list still answers; the
 * enable job asks the agent again before it changes anything.
 */
export async function installedExtensionRequirements(
  ids: readonly string[],
): Promise<Map<string, ComponentRequirement[]>> {
  let inventory: Promise<CommunityInventory> | undefined;
  const community = () => {
    inventory ??= readCommunityServices().catch(() => ({ services: [], incompatible: [] }));
    return inventory;
  };
  const requirements = new Map<string, ComponentRequirement[]>();
  for (const id of ids) {
    const extension = await installedExtensionRecord(id);
    if (extension) requirements.set(id, await requirementsOf(extension, community));
  }
  return requirements;
}

type InstalledExtension = NonNullable<Awaited<ReturnType<typeof installedExtensionRecord>>>;
type CommunityInventory = Pick<CommunityServicesSnapshot, "services" | "incompatible">;

/** The inventory is asked for only when the extension has a service component. */
async function requirementsOf(
  extension: InstalledExtension,
  inventory: () => Promise<CommunityInventory>,
): Promise<ComponentRequirement[]> {
  const requirements: ComponentRequirement[] = [
    extensionManifestRequirement(extension.id, extension.manifest),
  ];
  const serviceIds = extension.components
    .filter((component) => component.kind === "service")
    .map((component) => component.componentId);
  if (serviceIds.length > 0) {
    const community = await inventory();
    for (const id of serviceIds) {
      const loaded = community.services.find((service) => service.manifest.id === id);
      const setAside = community.incompatible.find((service) => service.serviceId === id);
      if (loaded) {
        const platform = (loaded.manifest as { platform?: unknown }).platform;
        requirements.push({
          kind: "service",
          id,
          platform: typeof platform === "string" ? platform : "",
        });
      } else if (setAside) {
        requirements.push({
          kind: "service",
          id,
          platform: setAside.reason === "platform" ? setAside.requiredPlatform : "",
        });
      }
    }
  }
  for (const component of extension.components) {
    if (component.kind !== "integration") continue;
    const manifest = getIntegration(component.componentId)?.manifest as
      | Omit<IntegrationProtocols, "id">
      | undefined;
    if (manifest)
      requirements.push(integrationRequirement({ ...manifest, id: component.componentId }));
  }
  return requirements;
}

/**
 * The installed extensions whose own manifest needs more than `protocols`, in
 * the shape the update check lists. The agent holds no extension manifest, so
 * it lists services and integrations only; this adds the rest, with the same
 * comparison the extension's own requirements get after the update.
 */
export async function extensionManifestIncompatibilities(protocols: HostPlatformVersions): Promise<
  Array<{
    extensionId: string;
    kind: "extension";
    id: string;
    reason: Incompatibility["reason"];
    required: string;
  }>
> {
  return (await installedExtensionManifests()).flatMap(({ id, manifest }) =>
    incompatibleRequirements([extensionManifestRequirement(id, manifest)], protocols).map(
      (entry) => ({
        extensionId: id,
        kind: "extension" as const,
        id,
        reason: entry.reason,
        required: entry.required,
      }),
    ),
  );
}

export interface IncompatibleExtension {
  id: string;
  name: string;
  enabled: boolean;
  problems: Incompatibility[];
}

/** The installed catalogue extensions this release cannot run, with every reason. */
export async function findIncompatibleExtensions(): Promise<IncompatibleExtension[]> {
  const community = await readCommunityServices();
  return (await assessInstalledExtensions(community, new Set()))
    .filter(({ problems }) => problems.length > 0)
    .map(({ extension, problems }) => ({
      id: extension.id,
      name: extension.name,
      enabled: extension.enabled,
      problems,
    }));
}

/**
 * Every installed catalogue extension outside `skipped` with what this
 * release cannot run of it, compared from one inventory read, so an extension
 * is judged once however many of its components are affected.
 */
async function assessInstalledExtensions(
  community: CommunityInventory,
  skipped: ReadonlySet<string>,
): Promise<Array<{ extension: InstalledExtension; problems: Incompatibility[] }>> {
  const assessed: Array<{ extension: InstalledExtension; problems: Incompatibility[] }> = [];
  for (const { id } of await installedExtensionManifests()) {
    if (skipped.has(id)) continue;
    const extension = await installedExtensionRecord(id);
    if (extension?.installationKind !== "catalog") continue;
    const problems = incompatibleRequirements(
      await requirementsOf(extension, async () => community),
    );
    assessed.push({ extension, problems });
  }
  return assessed;
}

function incompatibilityDetail(problem: Incompatibility): string {
  const advice = "Update the extension or uninstall it.";
  const subject = problem.kind === "extension" ? "The extension" : `${problem.kind} ${problem.id}`;
  if (problem.required === "") return `${subject} is not accepted by this release. ${advice}`;
  return `${subject} needs ${problem.reason} ${problem.required}; this release provides ${HOST_PLATFORM_VERSIONS[problem.reason]}. ${advice}`;
}

const RETIRED_SELECTION_ATTENTION_KEY = "extension-selection-retired";

/** The retired services the operator's environment selection names. */
function retiredEnvironmentRoots(
  selection: ServiceSelectionSummary,
  community: CommunityInventory,
): string[] {
  if (selection.source !== "env") return [];
  const retired = new Set(community.incompatible.map((entry) => entry.serviceId));
  return selection.selectedRoots.filter((id) => retired.has(id));
}

/**
 * The agent drops services this release cannot run from a selection file at
 * start, but cannot rewrite the operator's environment; until the variable is
 * edited, the agent refuses every configuration render. The agent reads the
 * variable when its container is created, so a restart keeps the old value;
 * the host CLI passes `.env` to Compose, which recreates the agent with the
 * edited one, and its own render leaves retired services out.
 */
async function reportRetiredEnvironmentSelection(named: readonly string[]): Promise<void> {
  if (named.length === 0) {
    await resolveAttention(RETIRED_SELECTION_ATTENTION_KEY);
    return;
  }
  const variable = coreServices.SERVICE_SELECTION_ENV;
  await raiseAttention({
    key: RETIRED_SELECTION_ATTENTION_KEY,
    severity: "critical",
    source: "extensions",
    code: "extension-selection-retired",
    params: { variable },
    title: `${variable} names services this release cannot run`,
    detail: `Remove ${named.join(", ")} from ${variable} in infra/docker/.env (or remove the variable, so the selection saved on the Services page applies), then run "openmapx compose up" on the host. It recreates the operations agent with the edited value; a restart keeps the old one. Until then every configuration change is refused, an extension's disable included.`,
    action: { label: "Open Services", href: "/admin/system/services" },
  });
}

export interface ExtensionReconciliation {
  disabled: string[];
  resumed: string[];
  retry: boolean;
}

let reconciliationRun: Promise<ExtensionReconciliation> | undefined;

/**
 * Brings installed extensions in line with what this release can run: an
 * enabled one it cannot run gets an attention item and a disable job, an item
 * whose extension can run again is cleared, and a disable that stopped after
 * writing the flag (or one written offline) is queued again. An extension a
 * job is already changing is left to that job. A run that starts while one is
 * under way gets that run's answer. Never throws; `retry` is true when the run
 * could not finish its work.
 */
export function reconcileExtensionState(): Promise<ExtensionReconciliation> {
  reconciliationRun ??= serializeExtensionChecks(reconcileNow).finally(() => {
    reconciliationRun = undefined;
  });
  return reconciliationRun;
}

async function reconcileNow(): Promise<ExtensionReconciliation> {
  const notNow: ExtensionReconciliation = { disabled: [], resumed: [], retry: true };
  try {
    // This process is still completing the update or returning to the
    // release before it, and the agent may still hold its lease.
    if (await jobRunner.findActive("system.update")) return notNow;
    if (await jobRunner.findActive("system.revert")) return notNow;
    // An open update is finished or reverted first; one the agent cannot
    // report on may be open.
    const release = await readReleaseStatus();
    if ("unavailable" in release || release.open) return notNow;
    const result: ExtensionReconciliation = { disabled: [], resumed: [], retry: false };
    const attempt = async (what: string, action: () => Promise<unknown>): Promise<boolean> => {
      try {
        await action();
        return true;
      } catch (error) {
        result.retry = true;
        processLogger.warn({ component: "extension-reconciliation", err: error }, what);
        return false;
      }
    };
    // A missing service observation cannot tell us whether integrations still serve.
    const unavailable = (error: unknown) => {
      result.retry = true;
      processLogger.warn(
        { component: "extension-reconciliation", err: error },
        "Service observation unavailable",
      );
      return undefined;
    };
    const community = await readCommunityServices().catch(unavailable);
    const selection = await Promise.resolve()
      .then(() => getServiceSelectionSummary(getServiceRegistry()))
      .catch(unavailable);
    const namedRetired =
      selection && community ? retiredEnvironmentRoots(selection, community) : [];
    if (selection && community)
      await attempt("The service selection's attention item could not be updated", () =>
        reportRetiredEnvironmentSelection(namedRetired),
      );
    // Checked again until the operator has edited the variable, so the item
    // clears soon after. An enabled incompatible extension is still disabled
    // once below (committing disabled and removing its container); excluding
    // `namedRetired` from `selected` stops subsequent runs from re-queuing a
    // resuming disable every five minutes while renders remain refused.
    if (namedRetired.length > 0) result.retry = true;
    const selected = new Set(selection?.selectedRoots);
    const indirect = new Set<string>();
    for (const id of namedRetired) selected.delete(id);
    const leftContainers = new Set(
      (community?.incompatible ?? [])
        .filter((entry) => entry.hasContainer)
        .map((entry) => entry.serviceId),
    );
    const inspection = await readServicesInspect();
    if (inspection.ok) {
      for (const service of inspection.result.services)
        if (service.containerId) leftContainers.add(service.serviceId);
    } else result.retry = true;
    const disable = (
      id: string,
      reason: ExtensionDisabledReason,
      advisoryKey?: string,
      resumeOnly = false,
    ) =>
      attempt(`The disable of extension ${id} could not be queued`, () =>
        jobRunner.enqueue(
          "extension.disable",
          {
            id,
            actorId: null,
            reason,
            ...(advisoryKey ? { advisoryKey } : {}),
            ...(resumeOnly ? { resumeOnly } : {}),
          },
          null,
        ),
      );
    let revocationsPromise: ReturnType<typeof readRevocations> | undefined;
    const currentRevocations = () => {
      revocationsPromise ??= readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
      return revocationsPromise;
    };
    // An extension whose only job is a disable (the revocation check's, say)
    // still gets its item, but no second disable.
    const disabling = await activeExtensionJobIds({ types: ["extension.disable"] });
    for (const { extension, problems } of await assessInstalledExtensions(
      community ?? { services: [], incompatible: [] },
      await activeExtensionJobIds({
        types: ["extension.install", "extension.remove", "extension.enable", "extension.purge"],
      }),
    )) {
      const { id } = extension;
      const [problem] = problems;
      const attentionKey = `extension-incompatible:${id}`;
      // Keep the previous notice when an unobserved service might still be incompatible.
      if (problem || community || !extension.components.some(({ kind }) => kind === "service"))
        await attempt(`The attention item of extension ${id} could not be updated`, () =>
          problem
            ? raiseAttention({
                key: attentionKey,
                severity: "warning",
                source: "extensions",
                code: "extension-incompatible",
                params: { name: extension.name },
                title: `${extension.name} is disabled: this OpenMapX version cannot run it`,
                detail: incompatibilityDetail(problem),
                action: { label: "Open extensions", href: "/admin/extensions" },
              })
            : resolveAttention(attentionKey),
        );
      if (disabling.has(id)) continue;
      if (extension.enabled) {
        if (problem && (await disable(id, "incompatible"))) result.disabled.push(id);
        continue;
      }
      for (const { kind, componentId } of extension.components)
        if (
          kind === "service" &&
          !selected.has(componentId) &&
          selection?.effectiveIds.includes(componentId)
        )
          indirect.add(componentId);
      // Disabled, yet something of it still runs or is still selected. With
      // nothing left, no job is queued, so a disable that failed for good is
      // not queued again on every run.
      const unfinished = extension.components.some(({ kind, componentId }) =>
        kind === "integration"
          ? getIntegration(componentId)?.loadState === "loaded"
          : selected.has(componentId) || leftContainers.has(componentId),
      );
      if (unfinished) {
        let reason: ExtensionDisabledReason = problem ? "incompatible" : "admin";
        let advisoryKey: string | undefined;
        if (!problem) {
          const revocations = await currentRevocations();
          if (!revocations.unverified) {
            const advisory = feedAdvisoryFor(revocations.document, id, extension.installedVersion);
            if (advisory) {
              reason = "advisory";
              advisoryKey = advisory.key;
            }
          }
        }
        if ((await activeExtensionJobIds()).has(id)) continue;
        if (await disable(id, reason, advisoryKey, true)) result.resumed.push(id);
      }
    }
    if (selection)
      await attempt("The service dependency notice could not be updated", async () => {
        const key = "extension-selection-dependency";
        if (!indirect.size) return resolveAttention(key);
        const services = getServiceRegistry().list();
        const blockers: string[] = [];
        for (const root of selected) {
          const { enabledIds } = coreServices.expandServiceSelection(services, [root]);
          const dependencies = [...indirect].filter((id) => enabledIds.has(id));
          if (dependencies.length) blockers.push(`${root} requires ${dependencies.join(", ")}`);
        }
        await raiseAttention({
          key,
          code: key,
          params: {},
          severity: "warning",
          source: "extensions",
          title: "Selected services require disabled extension services",
          detail: `${blockers.join(". ")}. Remove the dependent services from the selection to keep the disabled services from starting again.`,
          action: { label: "Open Services", href: "/admin/system/services" },
        });
      });
    return result;
  } catch (error) {
    processLogger.warn(
      { component: "extension-reconciliation", err: error },
      "Installed extensions could not be reconciled; trying again later",
    );
    return notNow;
  }
}

const RECONCILIATION_RETRY_MS = 300_000;
let reconciliationTimer: ReturnType<typeof setTimeout> | undefined;
let reconciliationStarted = false;
// Counts starts and stops, so a run that began before a stop arms no timer
// beside the one the next start arms.
let reconciliationGeneration = 0;

/**
 * Reconciles once now and again every five minutes for as long as a run could
 * not finish its work; the periodic revocation check runs it from then on.
 */
export function startExtensionReconciliation(): void {
  if (reconciliationStarted) return;
  reconciliationStarted = true;
  reconciliationGeneration += 1;
  const generation = reconciliationGeneration;
  const run = () => {
    reconciliationTimer = undefined;
    void reconcileExtensionState().then(({ retry }) => {
      if (!retry || generation !== reconciliationGeneration) return;
      reconciliationTimer = setTimeout(run, RECONCILIATION_RETRY_MS);
      reconciliationTimer.unref?.();
    });
  };
  run();
}

/** A run under way finishes on its own and schedules nothing further. */
export function stopExtensionReconciliation(): void {
  reconciliationStarted = false;
  reconciliationGeneration += 1;
  clearTimeout(reconciliationTimer);
  reconciliationTimer = undefined;
}
