import { join } from "node:path";
import {
  type AdminExtensionInstallPreview,
  type ApprovedGrants,
  approvedGrantsSchema,
  type HostExtensionInspections,
} from "@openmapx/core/api-contracts";
import { services as coreServices, findRepoRoot } from "@openmapx/core/server";
import { serviceRefError } from "@openmapx/extension-contracts/extension";
import {
  extensionManifestRequirement,
  HOST_PLATFORM_VERSIONS,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import {
  databaseRequestProblems,
  getProvidedCapabilityNames,
  hostPathProblems,
  planDatabaseRoles,
} from "@openmapx/extension-contracts/service";
import { assertComponentOwnership } from "./extension-component-ownership";
import { criticalAdvisoryFor } from "./extension-critical-advisory";
import { ExtensionPreflightError, REVOCATION_UNVERIFIED_MESSAGE } from "./extension-errors";
import { normalizeExtensionSource } from "./extension-manifest";
import {
  assertExtensionIdRoutable,
  assertNamesClaimable,
  assertNoForeignConfigurationRows,
  extensionNameClaims,
  serviceClaimsOfOtherExtensions,
} from "./extension-name-claims";
import {
  describeExtensionSettings,
  extensionSettingProblems,
  installedExtensionManifest,
  readExtensionSettingRows,
} from "./extension-settings";
import { installedExtensionRecord } from "./extension-state";
import { assertCommitPinnedServices, getKillSwitch } from "./extension-store";
import { getServiceRegistry } from "./service-registry";

type ExtensionManifest = coreServices.ExtensionManifest;
type ServiceManifest = coreServices.ServiceManifest;
type LoadedService = coreServices.LoadedService;

export type ExtensionTrust = "built-in" | "verified" | "community";

export interface InstallExtensionOptions {
  manifest: ExtensionManifest;
  /** Manifest URL, or the catalog URL for inline components. */
  sourceUrl?: string;
  /** Winning catalog document. Absent for direct installs. */
  catalogUrl?: string;
  sourceTrust: ExtensionTrust;
  /**
   * The catalogue entry's changelog link, shown when the manifest has none.
   * Display data only. It is not part of the confirmation.
   */
  catalogChangelog?: string;
}

export type ExtensionInstallPreview = AdminExtensionInstallPreview;
export type ExtensionInstallChanges = NonNullable<ExtensionInstallPreview["changes"]>;

const { MAX_COMMUNITY_SERVICES } = coreServices;

const { fingerprintJson, extensionHostPorts: hostPorts } = coreServices;
/** An update that asks for more than was approved, submitted without a fresh review. */
type RepositoryInspection = { missingHostPaths: string[] | null };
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
  settingProblem: string | null;
  secretRecipientKeys: string[];
  /** The manifest of the installed version; null for a first install. */
  installedManifest: ExtensionManifest | null;
  /** Whether each integration of the installed version runs code in the API or the browser. */
  installedIntegrationCode: ReadonlyMap<string, { backend: boolean; web: boolean }>;
  registered: readonly LoadedService[];
  /** Keys with a stored value in the form the version being reviewed declares. */
  storedSettingKeys: ReadonlySet<string>;
}

export function normalizedInstallOptions(opts: InstallExtensionOptions): InstallExtensionOptions {
  return normalizeExtensionSource({
    manifest: opts.manifest,
    sourceUrl: opts.sourceUrl,
    catalogUrl: opts.catalogUrl,
    sourceTrust: opts.sourceTrust,
  });
}

export async function assertNotRevoked(
  extensionId: string,
  version: string | undefined,
  allowDelisted = false,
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
  if (removed !== undefined && !allowDelisted) {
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
  const [problem] = incompatibleRequirements([extensionManifestRequirement(manifest.id, manifest)]);
  if (problem) {
    const protocol = problem.reason === "webPlatform" ? "web platform" : "platform";
    throw new ExtensionPreflightError(
      `Extension "${manifest.id}" requires ${protocol} >= ${problem.required} (this is ${HOST_PLATFORM_VERSIONS[problem.reason]}).`,
      "EXTENSION_PLATFORM_UNSUPPORTED",
    );
  }
  // Recheck the store’s commit pins against the manifest supplied for review.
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
  const conflict = serviceRefError(manifest.services ?? []);
  if (conflict) throw new ExtensionPreflightError(conflict, "EXTENSION_MANIFEST_INVALID");
  const installed = await installedExtensionRecord(manifest.id);
  if (installed) {
    for (const { kind, componentId: id } of installed.components) {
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

function hasEntry(section: unknown): boolean {
  return (
    !!section &&
    typeof section === "object" &&
    typeof (section as { entry?: unknown }).entry === "string"
  );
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

// SQL keeps dropped generated values. A dormant host key can also have an
// old integration projection. Its private recipient check controls reuse.
export function settingUpdateProblem(
  previous: ExtensionManifest | null,
  next: ExtensionManifest,
  stored: readonly { key: string; generated: boolean }[],
  dormant: readonly string[] = [],
) {
  return coreServices.extensionSettingUpdateProblem(
    previous,
    next,
    new Set(
      stored.filter((row) => row.generated && !dormant.includes(row.key)).map((row) => row.key),
    ),
  );
}

/**
 * The instance state the review of `manifest` is compared against. The
 * registered services matter only to an extension that brings services.
 */
export async function readReviewState(
  manifest: ExtensionManifest,
  source?: InstallExtensionOptions,
): Promise<ReviewState> {
  const installedManifest = await installedExtensionManifest(manifest.id);
  const stored = await readExtensionSettingRows(manifest.id);
  const parent = coreServices.readExtensionRecord(
    join(findRepoRoot(), "infra", "docker"),
    manifest.id,
  )?.next;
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
    settingProblem:
      settingUpdateProblem(
        installedManifest ?? parent?.manifest ?? null,
        manifest,
        stored,
        parent?.dormantGenerated,
      ) ??
      (parent && source
        ? (coreServices.keptGeneratedSettingProblem(parent, source, stored)?.message ?? null)
        : null),
    secretRecipientKeys: (manifest.config ?? [])
      .filter((setting) => {
        if (!setting.secret) return false;
        const previous = installedManifest?.config?.find((entry) => entry.key === setting.key);
        if (!previous?.secret)
          return stored.some((row) => row.key === setting.key && row.ciphertext != null);
        const recipients = new Set(previous.targets.map(fingerprintJson));
        return setting.targets.some((target) => !recipients.has(fingerprintJson(target)));
      })
      .map((setting) => setting.key),
    installedManifest,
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
    // The registry reads the approvals from the host record.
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
  return {
    grants,
    addedHostPorts,
    addedRequiredSettings,
    addedIntegrations,
    addedCode,
    // Store trust changes are refused by name claims. Keep the response field.
    trustChange: null,
    reviewRequired:
      grants.some((entry) => entry.added.length > 0) ||
      addedHostPorts.length > 0 ||
      addedRequiredSettings.length > 0 ||
      state.secretRecipientKeys.length > 0 ||
      addedIntegrations.length > 0 ||
      addedCode.backend ||
      addedCode.web,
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
  const change = state.settingProblem;
  if (change) problems.push(change);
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
    for (const platformService of manifest.requests?.platformServices ?? []) {
      if (platformService === "overpass") {
        if (!coreServices.extensionOsmQueryEngines(state.registered).length)
          warn(
            "noOsmQueryEngine",
            { service: id },
            `Service "${id}" requests OSM queries, but neither regol-server nor Overpass is enabled`,
          );
      } else if (!enabled.has(platformService))
        warn(
          "disabledService",
          { service: id, target: platformService },
          `Service "${id}" asks to reach "${platformService}", which is not enabled on this instance`,
        );
    }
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
  inspected: ReturnType<typeof coreServices.checkedExtensionInspections>["inspected"],
): Promise<ExtensionInstallPreview> {
  const components = coreServices.extensionReviewComponents(inspected, integrations, inspections);
  const manifests = new Map([...inspected].map(([id, { manifest }]) => [id, manifest]));
  const settings = describeExtensionSettings(opts.manifest, manifests, state.storedSettingKeys);
  const problems = await reviewProblems(opts, inspected, integrations, inspections, state);
  // Which other extension the install would compete with for a capability is
  // part of what is approved, though it depends on the instance.
  const capabilities = providedCapabilities(opts.manifest.id, manifests, state);
  const sourceUrl = opts.sourceUrl ?? null;
  const fingerprint = coreServices.extensionReviewFingerprint(opts, {
    ...components,
    providedCapabilities: capabilities,
    settings,
  });
  return {
    extension: {
      id: opts.manifest.id,
      name: opts.manifest.name,
      version: opts.manifest.version,
    },
    sourceTrust: opts.sourceTrust,
    sourceUrl,
    changelog: opts.manifest.changelog ?? opts.catalogChangelog ?? null,
    ...components,
    providedCapabilities: capabilities,
    settings,
    changes: state.installed ? reviewChanges(opts, inspected, integrations, settings, state) : null,
    ...reviewWarnings(inspected, state, capabilities),
    problems,
    confirmation: problems.length > 0 ? null : fingerprint,
  };
}

export async function reviewExtensionInstallRequest(
  opts: InstallExtensionOptions,
  local: HostExtensionInspections,
) {
  const normalized = normalizedInstallOptions(opts);
  await preflightExtensionInstall(normalized);
  await assertNotRevoked(normalized.manifest.id, normalized.manifest.version);
  const { repositories, integrations, inspected } = coreServices.checkedExtensionInspections(
    normalized,
    local,
  );
  return {
    preview: await reviewExtensionInstall(
      { ...normalized, catalogChangelog: opts.catalogChangelog },
      repositories,
      integrations,
      await readReviewState(normalized.manifest, normalized),
      inspected,
    ),
  };
}
