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
import { getIntegration, reloadIntegrations } from "../integration-host";
import { processLogger } from "../process-logger";
import { getServiceSelectionSummary } from "./admin-cli";
import { readServicesInspect } from "./agent-read-cache";
import { raiseAttention, resolveAttention } from "./attention";
import {
  type CommunityServicesSnapshot,
  readCommunityServices,
} from "./community-service-inventory";
import {
  activeExtensionJobIds,
  installedExtensionManifests,
  installedExtensionRecord,
  serializeExtensionChecks,
} from "./extension-state";
import { readReleaseStatus } from "./release-status";
import { getServiceRegistry } from "./service-registry";

/**
 * What the extension and each of its components require, from what this
 * release holds for them:
 * - the extension: its stored `extension.json`;
 * - a service: the `platform` of the verified service manifest, the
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
 * at most. When repository records are unavailable, their service
 * components are left out of the comparison, so a list still answers; the
 * enable job checks the records again before it changes anything.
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
  return (await assessInstalledExtensions(community))
    .filter(({ problems }) => problems.length > 0)
    .map(({ extension, problems }) => ({
      id: extension.id,
      name: extension.name,
      enabled: extension.enabled,
      problems,
    }));
}

/**
 * Every installed catalogue extension with what this
 * release cannot run of it, compared from one inventory read, so an extension
 * is judged once however many of its components are affected.
 */
async function assessInstalledExtensions(
  community: CommunityInventory,
): Promise<Array<{ extension: InstalledExtension; problems: Incompatibility[] }>> {
  const assessed: Array<{ extension: InstalledExtension; problems: Incompatibility[] }> = [];
  for (const { id } of await installedExtensionManifests()) {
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
  const subject = problem.kind === "extension" ? "The extension" : `${problem.kind} ${problem.id}`;
  if (problem.required === "") return `${subject} is not accepted by this release.`;
  return `${subject} needs ${problem.reason} ${problem.required}; this release provides ${HOST_PLATFORM_VERSIONS[problem.reason]}.`;
}

/**
 * The integrations of enabled extensions this release cannot run, by
 * integration ID, with the extension and the first reason. This process
 * leaves them out of every load until the host operator disables, updates or
 * uninstalls the extension; the next start judges again.
 */
const heldBack = new Map<string, { extensionId: string; problem: Incompatibility }>();

/**
 * Lets the extension's code load again: a job that installed, updated or
 * enabled it found that this release can run it.
 */
export function releaseHeldBack(extensionId: string): void {
  for (const [integrationId, entry] of heldBack)
    if (entry.extensionId === extensionId) heldBack.delete(integrationId);
}

/**
 * For the integration loader: why an installed integration is held back, or
 * null. An extension a job is activating is never held back: the job checked
 * its compatibility itself.
 */
export function heldBackIncompatibility(
  integrationId: string,
  activatingExtensionId?: string,
): Incompatibility | null {
  const entry = heldBack.get(integrationId);
  return entry && entry.extensionId !== activatingExtensionId ? entry.problem : null;
}

const ENVIRONMENT_SELECTION_ATTENTION_KEY = "extension-selection-retired";

/** The agent cannot rewrite the operator's environment selection. */
async function reportEnvironmentSelection(named: readonly string[]): Promise<void> {
  if (named.length === 0) {
    await resolveAttention(ENVIRONMENT_SELECTION_ATTENTION_KEY);
    return;
  }
  const variable = coreServices.SERVICE_SELECTION_ENV;
  await raiseAttention({
    key: ENVIRONMENT_SELECTION_ATTENTION_KEY,
    severity: "critical",
    source: "extensions",
    code: "extension-selection-retired",
    params: { variable },
    title: `${variable} names disabled or incompatible services`,
    detail: `Remove ${named.join(", ")} from ${variable} in infra/docker/.env (or remove the variable, so the selection saved on the Services page applies), then run "openmapx compose up" on the host. It recreates the operations agent with the edited value; a restart keeps the old one. Retired services block configuration changes. Disabled services still selected can start again.`,
    action: { label: "Open Services", href: "/admin/system/services" },
  });
}

export interface ExtensionReconciliation {
  /** Enabled extensions this release cannot run, whose code this process leaves out. */
  heldBack: string[];
  /** Disabled extensions whose services are still selected or running. */
  unfinished: string[];
  retry: boolean;
}

let reconciliationRun: Promise<ExtensionReconciliation> | undefined;
/** False in a serve-only API process, which only holds code back in itself. */
let writesAttention = true;

/**
 * Brings this process in line with what this release can run. Only the host
 * operator disables, updates or uninstalls an extension; this changes no
 * extension's state. An enabled one this release cannot run has its code left
 * out of this process and gets a critical item naming the host command that
 * disables it; its services keep running until then. A disabled one whose
 * code is still loaded is reloaded without it, and one whose services are
 * still selected or running gets an item naming the same command, which
 * finishes the teardown. An extension a job is already changing is left to
 * that job. A run that starts while one is under way gets that run's answer.
 * Never throws; `retry` is true when the run could not finish its work.
 */
export function reconcileExtensionState(): Promise<ExtensionReconciliation> {
  reconciliationRun ??= serializeExtensionChecks(reconcileNow).finally(() => {
    reconciliationRun = undefined;
  });
  return reconciliationRun;
}

async function reconcileNow(): Promise<ExtensionReconciliation> {
  const notNow: ExtensionReconciliation = { heldBack: [], unfinished: [], retry: true };
  try {
    // An open update is finished or reverted first; one the agent cannot
    // report on may be open.
    const release = await readReleaseStatus();
    if ("unavailable" in release || release.open) return notNow;
    const result: ExtensionReconciliation = { heldBack: [], unfinished: [], retry: false };
    // Attention items are written by the process that runs background work.
    const notice = (what: string, action: () => Promise<unknown>) =>
      writesAttention ? attempt(what, action) : Promise.resolve(true);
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
    const selected = new Set(selection?.selectedRoots);
    const environment = selection?.source === "env";
    const blockedRoots = new Set(
      environment ? community?.incompatible.map(({ serviceId }) => serviceId) : [],
    );
    const disabledServices = new Set<string>();
    // Retired ids have no runnable service definition. Their containers
    // are observed alongside the regular Docker inventory, never inferred
    // from a repository record. Unknown ownership still requires cleanup.
    const inspection = await readServicesInspect();
    const leftContainers = new Set(
      (inspection.ok ? inspection.result.retiredContainerIds : undefined) ??
        community?.incompatible.map(({ serviceId }) => serviceId),
    );
    if (inspection.ok) {
      for (const service of inspection.result.services)
        if (service.containerId) leftContainers.add(service.serviceId);
    } else result.retry = true;
    const changing = await activeExtensionJobIds();
    const installed = new Set<string>();
    let reload = false;
    // Only this release's own verdict holds code back; the revocation feed never does.
    for (const { extension, problems } of await assessInstalledExtensions(
      community ?? { services: [], incompatible: [] },
    )) {
      const { id, name } = extension;
      installed.add(id);
      // Selection warnings apply even while another job owns the extension.
      if (!extension.enabled) {
        for (const { kind, componentId } of extension.components) {
          if (kind !== "service") continue;
          if (environment) blockedRoots.add(componentId);
          if (selection?.effectiveIds.includes(componentId)) disabledServices.add(componentId);
        }
      }
      if (changing.has(id)) continue;
      const [problem] = problems;
      // An unobserved service might still be incompatible: keep what was decided before.
      const observed =
        community !== undefined || !extension.components.some(({ kind }) => kind === "service");
      const integrationIds = extension.components
        .filter(({ kind }) => kind === "integration")
        .map(({ componentId }) => componentId);
      const attentionKey = `extension-incompatible:${id}`;
      if (problem || observed)
        await notice(`The attention item of extension ${id} could not be updated`, () =>
          problem
            ? raiseAttention({
                key: attentionKey,
                severity: extension.enabled ? "critical" : "warning",
                source: "extensions",
                code: "extension-incompatible",
                params: { name },
                title: `${name} cannot run on this OpenMapX version`,
                detail: extension.enabled
                  ? `${incompatibilityDetail(problem)} Its code is not loaded; its services keep running. On the host, run "openmapx ext disable ${id}", then update or uninstall it.`
                  : `${incompatibilityDetail(problem)} It is disabled. Update the extension or uninstall it.`,
                action: { label: "Open extensions", href: "/admin/extensions" },
              })
            : resolveAttention(attentionKey),
        );
      if (extension.enabled && problem) {
        result.heldBack.push(id);
        for (const integrationId of integrationIds) {
          heldBack.set(integrationId, { extensionId: id, problem });
          if (getIntegration(integrationId)?.loadState === "loaded") reload = true;
        }
      } else if (!extension.enabled || observed) {
        for (const integrationId of integrationIds) {
          if (heldBack.get(integrationId)?.extensionId !== id) continue;
          heldBack.delete(integrationId);
          if (extension.enabled) reload = true;
        }
      }
      if (extension.enabled) continue;
      // A disable written offline, or one that stopped half way: this process
      // unloads the code itself, and the host finishes the rest.
      if (
        integrationIds.some(
          (integrationId) => getIntegration(integrationId)?.loadState === "loaded",
        )
      )
        reload = true;
      const unfinishedKey = `extension-disable-unfinished:${id}`;
      const unfinished = extension.components.some(
        ({ kind, componentId }) =>
          kind === "service" &&
          (leftContainers.has(componentId) || (!environment && selected.has(componentId))),
      );
      if (unfinished) result.unfinished.push(id);
      if (unfinished || (inspection.ok && selection))
        await notice(`The teardown item of extension ${id} could not be updated`, () =>
          unfinished
            ? raiseAttention({
                key: unfinishedKey,
                severity: "critical",
                source: "extensions",
                code: "extension-disable-unfinished",
                params: { name },
                title: `Disabling ${name} has not finished`,
                detail: `Its services are still selected or running. On the host, run "openmapx ext disable ${id}" to finish disabling it.`,
                action: { label: "Open extensions", href: "/admin/extensions" },
              })
            : resolveAttention(unfinishedKey),
        );
    }
    for (const [integrationId, { extensionId }] of heldBack)
      if (!installed.has(extensionId)) heldBack.delete(integrationId);
    if (reload) await attempt("Integrations could not be reloaded", () => reloadIntegrations());
    if (selection) {
      const named = selection.selectedRoots.filter((root) => blockedRoots.has(root));
      if (named.length) result.retry = true;
      if (named.length || community || !environment)
        await notice("The service selection's attention item could not be updated", () =>
          reportEnvironmentSelection(named),
        );
      await notice("The service dependency notice could not be updated", async () => {
        const key = "extension-selection-dependency";
        if (!disabledServices.size) return resolveAttention(key);
        const services = getServiceRegistry().list();
        const blockers: string[] = [];
        for (const root of selected) {
          const { enabledIds } = coreServices.expandServiceSelection(services, [root]);
          const dependencies = [...disabledServices].filter(
            (id) => id !== root && enabledIds.has(id),
          );
          if (dependencies.length) blockers.push(`${root} requires ${dependencies.join(", ")}`);
        }
        if (!blockers.length) return resolveAttention(key);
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
    }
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
 * Every API process loads integrations, so every one holds back the code this
 * release cannot run; with `attention: false`, as in a serve-only process,
 * it writes no attention item, which the process running background work owns.
 */
export function startExtensionReconciliation(options: { attention?: boolean } = {}): void {
  writesAttention = options.attention ?? true;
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
  writesAttention = true;
  reconciliationGeneration += 1;
  clearTimeout(reconciliationTimer);
  reconciliationTimer = undefined;
}
