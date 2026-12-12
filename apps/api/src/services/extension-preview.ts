/**
 * The install review: everything an administrator approves when installing or
 * updating an extension, the problems that keep it from installing here, and
 * the confirmation fingerprint that binds an install to what was reviewed.
 * The preview route and the install job build it from the same inputs: the
 * extension manifest, the inspected repositories and integration archives,
 * and the instance's registry and stored settings.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  type AdminExtensionInstallPreview,
  type ApprovedGrants,
  approvedGrantsSchema,
} from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import {
  satisfiesWebPlatformVersion,
  WEB_PLATFORM_VERSION,
} from "@openmapx/extension-contracts/platform";
import {
  databaseRequestProblems,
  getProvidedCapabilityNames,
  hostPathProblems,
  planDatabaseRoles,
} from "@openmapx/extension-contracts/service";
import { PLATFORM_VERSION, satisfiesPlatformVersion } from "@openmapx/integration-framework";
import { inspectIntegration } from "./agent-integrations";
import { inspectServiceRepository, type RepositoryInspection } from "./community-repositories";
import { assertComponentOwnership } from "./extension-component-ownership";
import { criticalAdvisoryFor } from "./extension-critical-advisory";
import { ExtensionPreflightError, REVOCATION_UNVERIFIED_MESSAGE } from "./extension-errors";
import { normalizeExtensionInstallPayload } from "./extension-install-payload";
import {
  assertExtensionIdRoutable,
  assertNamesClaimable,
  assertNoForeignConfigurationRows,
  extensionNameClaims,
  publisherKey,
  serviceClaimsOfOtherExtensions,
} from "./extension-name-claims";
import {
  describeExtensionSettings,
  type ExtensionSettingValue,
  extensionSettingProblems,
  installedExtensionManifest,
  installedExtensionSource,
  readExtensionSettingRows,
} from "./extension-settings";
import { assertCommitPinnedServices, getKillSwitch } from "./extension-store";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey } from "./ops-client";
import { getServiceRegistry } from "./service-registry";

type ExtensionManifest = coreServices.ExtensionManifest;
type ServiceManifest = coreServices.ServiceManifest;
type LoadedService = coreServices.LoadedService;

export type ExtensionTrust = "built-in" | "verified" | "community";

export interface InstallExtensionOptions {
  manifest: ExtensionManifest;
  /** Catalog/source URL the bundle came from (null for raw install-by-manifest). */
  sourceUrl?: string;
  inlineCatalog?: boolean;
  sourceTrust: ExtensionTrust;
  actorId?: string;
  /** The `confirmation` of the review the administrator confirmed. */
  confirmation?: string;
  /** Values the administrator entered; secret ones arrive sealed for their row. */
  settings?: ExtensionSettingValue[];
  /** For an update; absent means true: back up before the update changes anything. */
  backup?: boolean;
  /**
   * The catalogue entry's changelog link, shown when the manifest has none.
   * Display data only: it is neither confirmed nor carried into the job.
   */
  catalogChangelog?: string;
}

export type ExtensionInstallPreview = AdminExtensionInstallPreview;
export type ExtensionInstallChanges = NonNullable<ExtensionInstallPreview["changes"]>;

const { MAX_COMMUNITY_SERVICES } = coreServices;

function changesSummary(changes: ExtensionInstallChanges): string {
  const code = [
    ...(changes.addedCode.backend ? ["code that runs in the API"] : []),
    ...(changes.addedCode.web ? ["code that runs in the browser"] : []),
  ];
  const parts = [
    ...changes.grants
      .filter((entry) => entry.added.length > 0)
      .map((entry) => `grants for "${entry.serviceId}": ${entry.added.join(", ")}`),
    ...(changes.addedHostPorts.length > 0
      ? [`host ports: ${changes.addedHostPorts.join(", ")}`]
      : []),
    ...(changes.addedRequiredSettings.length > 0
      ? [`required settings: ${changes.addedRequiredSettings.join(", ")}`]
      : []),
    ...(changes.addedIntegrations.length > 0
      ? [`integrations: ${changes.addedIntegrations.join(", ")}`]
      : []),
    ...(code.length > 0 ? [code.join(" and ")] : []),
    ...(changes.trustChange
      ? [`trust: ${changes.trustChange.from} to ${changes.trustChange.to}`]
      : []),
  ];
  return parts.length ? parts.join("; ") : "new secret recipients";
}

/**
 * Canonical JSON with object keys in code-unit order, so the fingerprint is
 * the same whatever collation the runtime's locale gives `localeCompare`.
 */
function fingerprintJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprintJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${fingerprintJson(child)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** An update that asks for more than was approved, submitted without a fresh review. */
export class ExtensionReviewRequiredError extends ExtensionPreflightError {
  constructor(readonly changes: ExtensionInstallChanges) {
    super(
      `This update asks for more than was approved and needs a fresh review and explicit confirmation (${changesSummary(changes)})`,
    );
  }
}

/** What an inspected integration archive contributes to the review. */
export interface IntegrationInspection {
  id: string;
  sha256: string;
  backend: boolean;
  web: boolean;
  configSchema?: Record<string, unknown>;
}

/** The instance state a review is compared against. */
export interface ReviewState {
  installed: boolean;
  /** The manifest of the installed version; null for a first install. */
  installedManifest: ExtensionManifest | null;
  /** The trust of the source the installed version came from. */
  installedTrust: ExtensionTrust | null;
  /** Whether each integration of the installed version runs code in the API or the browser. */
  installedIntegrationCode: ReadonlyMap<string, { backend: boolean; web: boolean }>;
  registered: readonly LoadedService[];
  /** Keys with a stored value in the form the version being reviewed declares. */
  storedSettingKeys: ReadonlySet<string>;
}

export function normalizedInstallOptions(opts: InstallExtensionOptions): InstallExtensionOptions {
  return normalizeExtensionInstallPayload({
    manifest: opts.manifest,
    sourceUrl: opts.sourceUrl,
    inlineCatalog: opts.inlineCatalog,
    sourceTrust: opts.sourceTrust,
    actorId: opts.actorId,
    confirmation: opts.confirmation,
    settings: opts.settings,
    backup: opts.backup,
  });
}

/** The services the extension declares from one repository; only these are inspected and installed. */
export function declaredServiceIds(opts: InstallExtensionOptions, repo: string): string[] {
  return (opts.manifest.services ?? [])
    .filter((component) => component.repo === repo)
    .map((component) => component.service);
}

/**
 * Revocation is authoritative at execution time, not at queue time. A denial
 * published while the job waited must still stop the install.
 */
export async function assertNotRevoked(
  extensionId: string,
  version: string | undefined,
): Promise<void> {
  // Asks the feed now; when it cannot be read, the stored copy still denies.
  const kill = await getKillSwitch({ maxAgeMs: 0 });
  // An unreadable database is not the "never fetched" case: it may hold denials.
  if (kill.unverified)
    throw new ExtensionPreflightError(
      REVOCATION_UNVERIFIED_MESSAGE,
      "EXTENSION_REVOCATION_UNVERIFIED",
    );
  const removed = kill.removed.get(extensionId);
  if (removed !== undefined) {
    throw new ExtensionPreflightError(
      `Extension "${extensionId}" is delisted: ${removed}`,
      "EXTENSION_REVOKED",
    );
  }
  const critical = criticalAdvisoryFor(kill, extensionId, version);
  if (critical) {
    throw new ExtensionPreflightError(
      `Extension "${extensionId}" is flagged critical: ${critical.reason}`,
      "EXTENSION_REVOKED",
    );
  }
}

/**
 * The validated, immutable result of preflight: every identity, ownership and
 * revocation decision is made before the first mutation.
 */
export interface ExtensionInstallPreflight {
  readonly manifest: ExtensionManifest;
  readonly components: readonly coreServices.ExtensionComponentRef[];
}

/**
 * Validate identity, uniqueness, ownership, and platform compatibility. Performs
 * no mutation, so any failure leaves the deployment exactly as it was.
 */
export async function preflightExtensionInstall(
  opts: InstallExtensionOptions,
): Promise<ExtensionInstallPreflight> {
  const { manifest } = opts;
  assertExtensionIdRoutable(manifest.id);
  if (!satisfiesPlatformVersion(manifest.platform)) {
    throw new ExtensionPreflightError(
      `Extension "${manifest.id}" requires platform >= ${manifest.platform} (this is ${PLATFORM_VERSION}).`,
      "EXTENSION_PLATFORM_UNSUPPORTED",
    );
  }
  if (manifest.webPlatform !== undefined && !satisfiesWebPlatformVersion(manifest.webPlatform)) {
    throw new ExtensionPreflightError(
      `Extension "${manifest.id}" requires web platform >= ${manifest.webPlatform} (this is ${WEB_PLATFORM_VERSION}).`,
      "EXTENSION_PLATFORM_UNSUPPORTED",
    );
  }
  // The job runs on the manifest its payload carries, so the rule the store
  // applies when it resolves a verified manifest is applied again here.
  if (opts.sourceTrust === "verified") assertCommitPinnedServices(manifest);
  const components = coreServices.extensionComponentSummary(manifest);
  const seen = new Set<string>();
  for (const component of components) {
    assertExtensionIdRoutable(component.id);
    const key = `${component.kind}:${component.id}`;
    if (seen.has(key)) {
      throw new ExtensionPreflightError(
        `Extension "${manifest.id}" declares component ${key} more than once`,
        "EXTENSION_MANIFEST_INVALID",
      );
    }
    seen.add(key);
  }
  const refs = new Map<string, string | undefined>();
  for (const component of manifest.services ?? []) {
    if (refs.has(component.repo) && refs.get(component.repo) !== component.ref) {
      throw new ExtensionPreflightError(
        `Extension service repository "${component.repo}" is requested at conflicting refs`,
        "EXTENSION_MANIFEST_INVALID",
      );
    }
    refs.set(component.repo, component.ref);
  }
  const installed = await installedExtensionManifest(manifest.id);
  if (installed) {
    const source = await installedExtensionSource(manifest.id);
    if (
      source &&
      publisherKey(source.trust, source.url, opts.inlineCatalog) !==
        publisherKey(opts.sourceTrust, opts.sourceUrl, opts.inlineCatalog)
    ) {
      throw new ExtensionPreflightError(
        "This update changes the extension publisher. Install an update from the original publisher.",
      );
    }
    for (const { kind, id } of coreServices.extensionComponentSummary(installed)) {
      if (!seen.has(`${kind}:${id}`)) {
        throw new ExtensionPreflightError(
          `This update removes ${kind} "${id}". Uninstall "${manifest.id}" first, then install the new version.`,
        );
      }
    }
  }
  await assertComponentOwnership(manifest.id, components);
  return { manifest, components };
}

/**
 * Have the operations agent fetch and validate every service repository the
 * extension names. An inspection pins each ref to an exact commit; installing
 * fetches that commit again, so a mutable ref cannot change what is installed.
 */
export async function inspectExtensionServiceRepos(
  opts: InstallExtensionOptions,
  scope: { namespace: string; identity: string },
  signal?: AbortSignal,
): Promise<Map<string, RepositoryInspection>> {
  const inspections = new Map<string, RepositoryInspection>();
  for (const component of opts.manifest.services ?? []) {
    if (inspections.has(component.repo)) continue;
    const inspection = await inspectServiceRepository(
      {
        url: component.repo,
        ...(component.ref ? { ref: component.ref } : {}),
        serviceIds: declaredServiceIds(opts, component.repo),
      },
      {
        operationKey: createDurableOpsKey(scope.namespace, `${scope.identity}:${component.repo}`),
        signal,
      },
    );
    if (!inspection.valid) {
      throw new ExtensionPreflightError(
        `Service repository ${inspection.url} was rejected: ${inspection.problems.join("; ")}`,
        "EXTENSION_REPOSITORY_REJECTED",
      );
    }
    inspections.set(component.repo, inspection);
  }
  return inspections;
}

function hasEntry(section: unknown): boolean {
  return (
    !!section &&
    typeof section === "object" &&
    typeof (section as { entry?: unknown }).entry === "string"
  );
}

/** Have the operations agent fetch and validate every integration archive, without installing it. */
export async function inspectExtensionIntegrations(
  opts: InstallExtensionOptions,
  scope: { namespace: string; identity: string; ctx?: JobContext },
  signal?: AbortSignal,
): Promise<Map<string, IntegrationInspection>> {
  const inspections = new Map<string, IntegrationInspection>();
  for (const integration of opts.manifest.integrations ?? []) {
    const result = await inspectIntegration(
      { kind: "artifact", url: integration.artifact, sha256: integration.sha256 },
      {
        ...(scope.ctx ? { ctx: scope.ctx } : {}),
        operationKey: createDurableOpsKey(scope.namespace, `${scope.identity}:${integration.id}`),
        signal,
      },
    );
    if (!result.valid || !result.manifest) {
      throw new ExtensionPreflightError(
        `Integration archive ${integration.id} was rejected: ${result.problems.join("; ") || "it is not valid"}`,
        "EXTENSION_INTEGRATION_REJECTED",
      );
    }
    if (result.integrationId !== integration.id) {
      throw new ExtensionPreflightError(
        `Integration archive declares "${result.integrationId}" but the manifest declared "${integration.id}"`,
        "EXTENSION_INTEGRATION_REJECTED",
      );
    }
    const manifest = result.manifest as Record<string, unknown>;
    inspections.set(integration.id, {
      id: integration.id,
      sha256: integration.sha256,
      backend: hasEntry(manifest.backend),
      web: hasEntry(manifest.frontend),
      ...(manifest.configSchema && typeof manifest.configSchema === "object"
        ? { configSchema: manifest.configSchema as Record<string, unknown> }
        : {}),
    });
  }
  return inspections;
}

/** The inspected manifest of every declared service, by id, in manifest order. */
export function inspectedServices(
  opts: InstallExtensionOptions,
  inspections: ReadonlyMap<string, RepositoryInspection>,
): Map<string, { manifest: ServiceManifest; commit: string; optional: boolean }> {
  const services = new Map<
    string,
    { manifest: ServiceManifest; commit: string; optional: boolean }
  >();
  for (const component of opts.manifest.services ?? []) {
    const inspection = inspections.get(component.repo);
    if (!inspection) {
      throw new ExtensionPreflightError(
        `Extension service "${component.service}" has no inspected repository`,
        "EXTENSION_MANIFEST_INVALID",
      );
    }
    const service = inspection.services.find(
      (candidate) => candidate.manifest.id === component.service,
    );
    if (!service) {
      throw new ExtensionPreflightError(
        `Extension service "${component.service}" was not found in its validated repository`,
        "EXTENSION_MANIFEST_INVALID",
      );
    }
    services.set(component.service, {
      manifest: service.manifest,
      commit: inspection.commit,
      optional: component.optional === true,
    });
  }
  return services;
}

/** The grants the review approves: per declared service, its derived grants. */
export function approvedGrantsFor(
  services: ReadonlyMap<string, { manifest: ServiceManifest }>,
): ApprovedGrants {
  return Object.fromEntries(
    [...services].map(([id, { manifest }]) => [id, coreServices.deriveGrants(manifest)]),
  );
}

function hostPortKey(port: { host: number; protocol: string; bindAddress: string }): string {
  return `${port.host}/${port.protocol}/${port.bindAddress}`;
}

function hostPorts(manifest: ServiceManifest) {
  return (manifest.exposure?.hostPorts ?? []).map((port) => ({
    host: port.host,
    container: port.container,
    protocol: port.protocol ?? "tcp",
    // Must match the community default in renderServiceSnippet.
    bindAddress: port.bindAddress ?? "127.0.0.1",
  }));
}

/**
 * The instance state the review of `manifest` is compared against. The
 * registered services matter only to an extension that brings services.
 */
export async function readReviewState(manifest: ExtensionManifest): Promise<ReviewState> {
  const installedManifest = await installedExtensionManifest(manifest.id);
  const stored = await readExtensionSettingRows(manifest.id);
  const secret = new Map(
    (manifest.config ?? []).map((entry) => [entry.key, entry.secret === true]),
  );
  // What runs now is the baseline: an integration the host does not hold
  // counts as having no code, so its code needs a review again.
  const installedIntegrationCode = new Map<string, { backend: boolean; web: boolean }>();
  if ((installedManifest?.integrations ?? []).length > 0) {
    const { getIntegration } = await import("../integration-host");
    for (const { id } of installedManifest?.integrations ?? []) {
      const loaded = getIntegration(id)?.manifest as Record<string, unknown> | undefined;
      installedIntegrationCode.set(id, {
        backend: hasEntry(loaded?.backend),
        web: hasEntry(loaded?.frontend),
      });
    }
  }
  return {
    installed: installedManifest !== null,
    installedManifest,
    installedTrust: installedManifest
      ? ((await installedExtensionSource(manifest.id))?.trust ?? null)
      : null,
    installedIntegrationCode,
    registered: (manifest.services ?? []).length > 0 ? getServiceRegistry().list() : [],
    // A value stored sealed for an entry that is now plain, or the other way
    // round, reaches nothing under this version, so it is asked for again.
    storedSettingKeys: new Set(
      stored
        .filter((row) => secret.get(row.key) === (row.ciphertext != null))
        .map((row) => row.key),
    ),
  };
}

function reviewChanges(
  opts: InstallExtensionOptions,
  services: ReadonlyMap<string, { manifest: ServiceManifest }>,
  integrations: ReadonlyMap<string, IntegrationInspection>,
  settings: ExtensionInstallPreview["settings"],
  state: ReviewState,
): ExtensionInstallChanges {
  const registered = new Map(state.registered.map((service) => [service.manifest.id, service]));
  const grants: ExtensionInstallChanges["grants"] = [];
  const addedHostPorts: string[] = [];
  for (const [id, { manifest }] of services) {
    const before = registered.get(id);
    // The agent's record is authoritative: what the registry reports it approved.
    const approved = new Set<string>(
      before?.extension?.id === opts.manifest.id ? before.extension.approvedGrants : [],
    );
    const derived: string[] = coreServices.deriveGrants(manifest);
    const added = derived.filter((grant) => !approved.has(grant));
    const removed = [...approved].filter((grant) => !derived.includes(grant)).sort();
    if (added.length > 0 || removed.length > 0) grants.push({ serviceId: id, added, removed });
    const ports = new Set(
      before?.extension?.id === opts.manifest.id ? hostPorts(before.manifest).map(hostPortKey) : [],
    );
    for (const port of hostPorts(manifest).map(hostPortKey))
      if (!ports.has(port)) addedHostPorts.push(port);
  }
  for (const service of state.registered) {
    if (service.extension?.id !== opts.manifest.id || services.has(service.manifest.id)) continue;
    if (service.extension.approvedGrants.length > 0)
      grants.push({
        serviceId: service.manifest.id,
        added: [],
        removed: [...service.extension.approvedGrants],
      });
  }
  const addedRequiredSettings = settings
    .filter((setting) => setting.required && !setting.hasValue)
    .map((setting) => setting.key);
  const addsSecretRecipient = (opts.manifest.config ?? []).some((setting) => {
    if (!setting.secret) return false;
    const previous = state.installedManifest?.config?.find((entry) => entry.key === setting.key);
    if (!previous?.secret) return false;
    const recipients = new Set(previous.targets.map(fingerprintJson));
    return setting.targets.some((target) => !recipients.has(fingerprintJson(target)));
  });
  const installedIntegrations = new Set(
    (state.installedManifest?.integrations ?? []).map(({ id }) => id),
  );
  const addedIntegrations = [...integrations.keys()]
    .filter((id) => !installedIntegrations.has(id))
    .sort();
  // Code an integration did not run before, a new integration's included.
  const before = (id: string) => state.installedIntegrationCode.get(id);
  const addedCode = {
    backend: [...integrations.values()].some(
      (integration) => integration.backend && before(integration.id)?.backend !== true,
    ),
    web: [...integrations.values()].some(
      (integration) => integration.web && before(integration.id)?.web !== true,
    ),
  };
  const trustChange =
    state.installedTrust && state.installedTrust !== opts.sourceTrust
      ? { from: state.installedTrust, to: opts.sourceTrust }
      : null;
  return {
    grants,
    addedHostPorts,
    addedRequiredSettings,
    addedIntegrations,
    addedCode,
    trustChange,
    reviewRequired:
      grants.some((entry) => entry.added.length > 0) ||
      addedHostPorts.length > 0 ||
      addedRequiredSettings.length > 0 ||
      addsSecretRecipient ||
      addedIntegrations.length > 0 ||
      addedCode.backend ||
      addedCode.web ||
      trustChange !== null,
  };
}

/**
 * Volume names that are another extension's. A volume is named
 * `openmapx-<serviceId>-<suffix>` and nothing claims the name itself, so a
 * service whose id another extension's service id begins with can name that
 * service's volume. Refused: a name another extension's service declares,
 * and a name in the space of a service id another extension claims, since a
 * claim stays with the data an uninstall kept and its volumes may exist.
 */
async function volumeProblems(
  extensionId: string,
  manifests: ReadonlyMap<string, ServiceManifest>,
  state: ReviewState,
): Promise<string[]> {
  if (![...manifests.values()].some((manifest) => (manifest.volumes ?? []).length > 0)) return [];
  const declared = new Map<string, { serviceId: string; extensionId: string }>();
  for (const service of state.registered) {
    const owner = service.extension?.id;
    if (service.isBuiltIn || !owner || owner === extensionId) continue;
    for (const volume of service.manifest.volumes ?? [])
      declared.set(volume.name, { serviceId: service.manifest.id, extensionId: owner });
  }
  const claims = (await serviceClaimsOfOtherExtensions(extensionId)).filter(
    (claim) => !manifests.has(claim.name),
  );
  const problems: string[] = [];
  for (const [id, manifest] of manifests)
    for (const { name } of manifest.volumes ?? []) {
      const owner = declared.get(name);
      if (owner) {
        problems.push(
          `Volume "${name}" of service "${id}" is a volume of service "${owner.serviceId}" of extension "${owner.extensionId}"`,
        );
        continue;
      }
      const claim = claims.find((candidate) => name.startsWith(`openmapx-${candidate.name}-`));
      if (claim)
        problems.push(
          `Volume "${name}" of service "${id}" is named like the volumes of service "${claim.name}", which extension "${claim.extensionId}" claims`,
        );
    }
  return problems;
}

/** Whether an installed community service joins the extensions network. */
function joinsExtensionsNetwork(service: ReviewState["registered"][number]): boolean {
  return service.extension?.approvedGrants.includes("reachable-by-platform") === true;
}

/**
 * The services that would join the extensions network after the install, the
 * other extensions' and this one's new version, against the addresses of the
 * subnet in use: an operator may give the network a smaller subnet than the
 * default, and Docker refuses a container once the subnet is full.
 */
function extensionsNetworkProblems(
  extensionId: string,
  manifests: ReadonlyMap<string, ServiceManifest>,
  state: ReviewState,
): string[] {
  const members = new Set(
    state.registered
      .filter(
        (service) =>
          !service.isBuiltIn &&
          service.extension?.id !== extensionId &&
          joinsExtensionsNetwork(service),
      )
      .map((service) => service.manifest.id),
  );
  for (const [id, manifest] of manifests)
    if (manifest.requests?.reachableByPlatform === true) members.add(id);
  const subnet = coreServices.readExtensionsSubnet();
  const capacity = coreServices.extensionsSubnetCommunityCapacity(subnet);
  return members.size > capacity
    ? [
        `This instance would have ${members.size} services that the platform reaches on the extensions network, but its subnet ${subnet} (${coreServices.EXTENSIONS_SUBNET_ENV}) has addresses for ${capacity}`,
      ]
    : [];
}

/**
 * Each capability the services provide, with the services of other installed
 * extensions that already provide it. The platform reads one provider of a
 * capability, so the administrator sees which extension the install would
 * compete with. Only providers the platform reads from count: enabled and
 * granted `reachable-by-platform`, as its endpoint selection requires.
 */
function providedCapabilities(
  extensionId: string,
  manifests: ReadonlyMap<string, ServiceManifest>,
  state: ReviewState,
): ExtensionInstallPreview["providedCapabilities"] {
  const order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  const providers = new Map<string, string[]>();
  for (const [id, manifest] of manifests)
    for (const capability of getProvidedCapabilityNames(manifest.provides))
      providers.set(capability, [...(providers.get(capability) ?? []), id]);
  return [...providers]
    .sort(([left], [right]) => order(left, right))
    .map(([capability, serviceIds]) => ({
      capability,
      serviceIds: [...new Set(serviceIds)].sort(order),
      otherProviders: state.registered
        .flatMap((service) =>
          !service.isBuiltIn &&
          service.enabled &&
          service.extension &&
          service.extension.id !== extensionId &&
          joinsExtensionsNetwork(service) &&
          getProvidedCapabilityNames(service.manifest.provides).includes(capability)
            ? [{ extensionId: service.extension.id, serviceId: service.manifest.id }]
            : [],
        )
        .sort(
          (left, right) =>
            order(left.extensionId, right.extensionId) || order(left.serviceId, right.serviceId),
        ),
    }));
}

/**
 * Every static limit the configuration path enforces, checked before anything
 * is installed, so a review never offers to confirm an install that cannot
 * work on this instance.
 */
async function reviewProblems(
  opts: InstallExtensionOptions,
  services: ReadonlyMap<string, { manifest: ServiceManifest }>,
  integrations: ReadonlyMap<string, IntegrationInspection>,
  inspections: ReadonlyMap<string, RepositoryInspection>,
  state: ReviewState,
): Promise<string[]> {
  const problems: string[] = [];
  const manifests = new Map([...services].map(([id, { manifest }]) => [id, manifest]));
  for (const [id, manifest] of manifests) {
    const fields = coreServices.configurationFieldLimitProblem(manifest);
    if (fields) problems.push(fields);
    for (const problem of databaseRequestProblems(manifest))
      problems.push(`Service "${id}": ${problem}`);
    for (const path of manifest.requests?.hostPaths ?? [])
      for (const problem of hostPathProblems(path.source))
        problems.push(`Service "${id}" requests host path ${path.source}, which ${problem}`);
  }
  problems.push(...planDatabaseRoles([...manifests.values()]).problems);
  const approved = approvedGrantsSchema.safeParse(approvedGrantsFor(services));
  if (!approved.success)
    problems.push(
      `The services ask for more grants than an installation can approve: ${approved.error.issues[0]?.message ?? "invalid grants"}`,
    );
  problems.push(
    ...extensionSettingProblems(
      opts.manifest,
      manifests,
      new Map(
        [...integrations].map(([id, inspection]) => [
          id,
          { configSchema: inspection.configSchema },
        ]),
      ),
    ),
  );
  const community = new Set(
    state.registered.filter((service) => !service.isBuiltIn).map((service) => service.manifest.id),
  );
  for (const id of manifests.keys()) community.add(id);
  if (community.size > MAX_COMMUNITY_SERVICES)
    problems.push(
      `This instance would hold ${community.size} community services; at most ${MAX_COMMUNITY_SERVICES} can be installed`,
    );
  problems.push(...extensionsNetworkProblems(opts.manifest.id, manifests, state));
  problems.push(...(await volumeProblems(opts.manifest.id, manifests, state)));
  const missing = new Set(
    [...inspections.values()].flatMap((inspection) => inspection.missingHostPaths ?? []),
  );
  for (const path of [...missing].sort())
    problems.push(`Host path ${path} does not exist on the host; create it before installing`);
  // A path nobody looked for is not a path that exists.
  const unchecked = new Set(
    [...inspections.values()]
      .filter((inspection) => inspection.missingHostPaths === null)
      .flatMap((inspection) =>
        inspection.services.flatMap(
          ({ manifest }) => manifest.requests?.hostPaths?.map((path) => path.source) ?? [],
        ),
      ),
  );
  for (const path of [...unchecked].sort())
    problems.push(
      `Host path ${path} was not checked, because the operations agent is from an earlier release; review the install again once it is updated`,
    );
  for (const check of [
    () => assertNamesClaimable(opts.manifest.id, extensionNameClaims(opts, manifests)),
    () =>
      assertNoForeignConfigurationRows(
        opts.manifest.id,
        coreServices.extensionComponentSummary(opts.manifest),
      ),
  ]) {
    try {
      await check();
    } catch (error) {
      if (!(error instanceof ExtensionPreflightError)) throw error;
      problems.push(error.message);
    }
  }
  return problems;
}

function reviewWarnings(
  services: ReadonlyMap<string, { manifest: ServiceManifest }>,
  state: ReviewState,
  capabilities: ExtensionInstallPreview["providedCapabilities"],
) {
  const enabled = new Set(
    state.registered.filter((service) => service.enabled).map((service) => service.manifest.id),
  );
  const warnings: string[] = [];
  const warningDetails: NonNullable<ExtensionInstallPreview["warningDetails"]> = [];
  function warn(code: string, params: Record<string, string>, message: string) {
    warningDetails.push({ code, params });
    warnings.push(message);
  }
  for (const [id, { manifest }] of services) {
    for (const platformService of manifest.requests?.platformServices ?? [])
      if (!enabled.has(platformService))
        warn(
          "disabledService",
          { service: id, target: platformService },
          `Service "${id}" asks to reach "${platformService}", which is not enabled on this instance`,
        );
    for (const path of manifest.requests?.hostPaths ?? [])
      warn(
        "hostPath",
        { service: id, path: path.source, mode: path.readOnly ? "ro" : "rw" },
        `Service "${id}" mounts the host directory ${path.source} (${path.readOnly ? "read-only" : "writable"}), which must exist on the host before the install`,
      );
  }
  for (const { capability, serviceIds, otherProviders } of capabilities) {
    for (const serviceId of serviceIds) {
      for (const other of otherProviders) {
        warn(
          "otherProvider",
          {
            service: serviceId,
            capability,
            extension: other.extensionId,
            provider: other.serviceId,
          },
          `Service "${serviceId}" provides "${capability}", which extension "${other.extensionId}" already provides with service "${other.serviceId}"; the platform reads one provider of a capability`,
        );
      }
    }
  }
  return { warnings, warningDetails };
}

/**
 * The review of an install or update. `confirmation` covers everything an
 * administrator approves (the whole manifest, each inspected commit and image
 * digest, every grant and host port of every declared service, the code that
 * runs in the platform, and the shape of the settings) and nothing that
 * depends on the instance; it is null when the install cannot work here.
 */
export async function reviewExtensionInstall(
  opts: InstallExtensionOptions,
  inspections: ReadonlyMap<string, RepositoryInspection>,
  integrations: ReadonlyMap<string, IntegrationInspection>,
  state: ReviewState,
): Promise<ExtensionInstallPreview> {
  const inspected = inspectedServices(opts, inspections);
  const services = [...inspected]
    .map(([id, { manifest, commit, optional }]) => {
      const grants = coreServices.describeGrants(manifest);
      return {
        id,
        name: manifest.name,
        version: manifest.version,
        optional,
        repositoryCommit: commit,
        imageDigest: manifest.container.digest ?? "",
        hostPorts: hostPorts(manifest),
        grants: grants.map((grant) => ({
          id: grant.id,
          kind: grant.kind,
          ...(grant.subject === undefined ? {} : { subject: grant.subject }),
          risk: grant.risk,
        })),
        securityRating: coreServices.computeServiceSecurityRating(manifest, grants),
      };
    })
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const integrationList = [...integrations.values()]
    .map(({ id, sha256, backend, web }) => ({ id, sha256, backend, web }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const code = {
    backend: integrationList.some((integration) => integration.backend),
    web: integrationList.some((integration) => integration.web),
  };
  const manifests = new Map([...inspected].map(([id, { manifest }]) => [id, manifest]));
  const settings = describeExtensionSettings(
    opts.manifest,
    manifests,
    new Map(),
    state.storedSettingKeys,
  );
  const problems = await reviewProblems(opts, inspected, integrations, inspections, state);
  const databaseRoles = planDatabaseRoles([...manifests.values()]).roles.map((role) => ({
    name: role.name,
    serviceIds: [...role.serviceIds],
    createSchemas: [...role.createSchemas],
    searchPath: [...role.searchPath],
  }));
  const missingHostPaths = [
    ...new Set(
      [...inspections.values()].flatMap((inspection) => inspection.missingHostPaths ?? []),
    ),
  ].sort();
  // Which other extension the install would compete with for a capability is
  // part of what is approved, though it depends on the instance.
  const capabilities = providedCapabilities(opts.manifest.id, manifests, state);
  const sourceUrl = opts.sourceUrl ?? null;
  const fingerprint = createHash("sha256")
    .update(
      fingerprintJson({
        manifest: opts.manifest,
        sourceTrust: opts.sourceTrust,
        sourceUrl,
        inlineCatalog: opts.inlineCatalog,
        code,
        integrations: integrationList,
        services,
        databaseRoles,
        missingHostPaths,
        providedCapabilities: capabilities,
        settings: settings.map(({ key, secret, generated, required, targets }) => ({
          key,
          secret,
          generated,
          required,
          targets,
        })),
      }),
    )
    .digest("hex");
  return {
    extension: {
      id: opts.manifest.id,
      name: opts.manifest.name,
      version: opts.manifest.version,
    },
    sourceTrust: opts.sourceTrust,
    sourceUrl,
    changelog: opts.manifest.changelog ?? opts.catalogChangelog ?? null,
    code,
    integrations: integrationList,
    services,
    databaseRoles,
    missingHostPaths,
    providedCapabilities: capabilities,
    settings,
    changes: state.installed ? reviewChanges(opts, inspected, integrations, settings, state) : null,
    ...reviewWarnings(inspected, state, capabilities),
    problems,
    confirmation: problems.length > 0 ? null : fingerprint,
  };
}

/** Fetch and inspect exact snapshots and build the review, without installing or starting anything. */
export async function previewExtensionInstall(
  opts: InstallExtensionOptions,
): Promise<ExtensionInstallPreview> {
  return (await reviewExtensionInstallRequest(opts)).preview;
}

/**
 * The review, with the inspected fields its settings are projected onto: an
 * install or update checks the entered values against them before it queues,
 * as the job checks them again.
 */
export async function reviewExtensionInstallRequest(opts: InstallExtensionOptions): Promise<{
  preview: ExtensionInstallPreview;
  targets: {
    services: Map<string, ServiceManifest>;
    integrations: Map<string, { configSchema?: Record<string, unknown> }>;
  };
}> {
  const normalized = normalizedInstallOptions(opts);
  await preflightExtensionInstall(normalized);
  await assertNotRevoked(normalized.manifest.id, normalized.manifest.version);
  const identity = randomUUID();
  const inspections = await inspectExtensionServiceRepos(normalized, {
    namespace: "extension.preview.inspect",
    identity,
  });
  const integrations = await inspectExtensionIntegrations(normalized, {
    namespace: "extension.preview.integration",
    identity,
  });
  const preview = await reviewExtensionInstall(
    // The normalized options are the job's; the changelog fallback is shown only.
    opts.catalogChangelog ? { ...normalized, catalogChangelog: opts.catalogChangelog } : normalized,
    inspections,
    integrations,
    await readReviewState(normalized.manifest),
  );
  return {
    preview,
    targets: {
      services: new Map(
        [...inspectedServices(normalized, inspections)].map(([id, { manifest }]) => [id, manifest]),
      ),
      integrations: new Map(
        [...integrations].map(([id, { configSchema }]) => [
          id,
          configSchema ? { configSchema } : {},
        ]),
      ),
    },
  };
}
