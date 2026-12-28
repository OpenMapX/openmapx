import {
  defaultGeocodingOrder,
  type IntegrationLoadError,
  type IntegrationManifest,
  type LoadedIntegration,
  type Logger,
  ORCHESTRATOR_BY_DOMAIN,
  PLATFORM_VERSION,
  readProviderOrder,
  satisfiesPlatformVersion,
  validateManifest,
  WEB_PLATFORM_VERSION,
} from "@openmapx/integration-framework";
import type { FastifyInstance } from "fastify";
import {
  type ConfigValueWithSource,
  type GenerationConfigSnapshot,
  loadGenerationConfigSnapshot,
  resolveConfigWithSources,
} from "./integration-config";
import {
  type DiscoveredManifest,
  getExtensionLoadGate,
  manifestDeclaresSecretFields,
} from "./integration-host-discovery";
import { processLogger } from "./process-logger";
import { isSafeModeActive } from "./safe-mode";
import { heldBackExtensionIntegrations } from "./services/installed-extension-state";
import { secretsKeyProblem } from "./services/secrets";
import {
  type ResolveRequiresOptions,
  resolveRequiresForIntegration,
} from "./services/service-registry";

const ORCHESTRATOR_IDS = new Set(
  Object.values(ORCHESTRATOR_BY_DOMAIN).filter((id): id is string => id !== null),
);

/** Why this release cannot run an installed manifest, and the version it needs. */
export interface IntegrationIncompatibility {
  reason: "platform" | "webPlatform";
  required: string;
}

/**
 * The integrations an extension's installed state holds back: `null` for one
 * an operator disabled, otherwise why this release cannot run it. `null` as
 * the resolver restores the default, which reads `installed_extension`.
 */
type HeldBackExtensionResolver = () => Promise<
  ReadonlyMap<string, IntegrationIncompatibility | null>
>;
let heldBackExtensionResolver: HeldBackExtensionResolver | null = null;

export function setHeldBackExtensionResolver(fn: HeldBackExtensionResolver | null): void {
  heldBackExtensionResolver = fn;
}

/**
 * Whether this release can run an installed manifest: `null` when it can. It
 * is called once for each installed manifest of a generation. `null` restores the default,
 * the manifest's `platform` against `PLATFORM_VERSION`.
 */
type CompatibilityResolver = (manifest: IntegrationManifest) => IntegrationIncompatibility | null;
let compatibilityResolver: CompatibilityResolver | null = null;

export function setCompatibilityResolver(fn: CompatibilityResolver | null): void {
  compatibilityResolver = fn;
}

/** A community manifest always states its protocol; validation requires it. */
function platformIncompatibility(manifest: IntegrationManifest): IntegrationIncompatibility | null {
  const required = manifest.platform ?? "";
  return satisfiesPlatformVersion(required) ? null : { reason: "platform", required };
}

function incompatibilityMessage({ reason, required }: IntegrationIncompatibility): string {
  return reason === "webPlatform"
    ? `requires web platform ${required}, this is ${WEB_PLATFORM_VERSION}`
    : `requires platform ${required}, this is ${PLATFORM_VERSION}`;
}

/** Why an installed integration is not loaded in a generation, recorded on its entry. */
interface InstalledLoadGate {
  loadState: "safe-mode" | "disabled" | "incompatible" | "failed";
  loadError?: IntegrationLoadError;
}

const GATE_RETRY_DELAY_MS = 5_000;
/** The extension state is read from the database, which may hang rather than fail. */
const GATE_READ_DEADLINE_MS = 10_000;
const EXTENSION_STATE_UNREADABLE = "could not read extension state";

function withinGateDeadline<T>(read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Reading the extension state timed out")),
        GATE_READ_DEADLINE_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Decides, once per generation and before any installed integration is
 * loaded, which installed integrations must not load, keyed by directory. In
 * safe mode none loads and the extension state is not read. Otherwise an
 * integration whose extension is disabled, or that this release cannot run,
 * is held back. When that state cannot be read (at boot after one retry),
 * no installed integration loads in the generation: an extension disabled
 * because it stopped the API must never load because a query failed.
 */
export async function readInstalledLoadGates(
  sorted: DiscoveredManifest[],
  options: { retry: boolean; log: Logger },
): Promise<ReadonlyMap<string, InstalledLoadGate>> {
  const installed = sorted.filter(
    ({ manifest, isBuiltIn }) =>
      !isBuiltIn && validateManifest(manifest, { firstParty: false }).valid,
  );
  const gates = new Map<string, InstalledLoadGate>();
  if (installed.length === 0) return gates;
  if (isSafeModeActive()) {
    for (const { directory } of installed) gates.set(directory, { loadState: "safe-mode" });
    return gates;
  }
  const read = async () => {
    const heldBack = await withinGateDeadline(() =>
      heldBackExtensionResolver ? heldBackExtensionResolver() : heldBackExtensionIntegrations(),
    );
    const incompatibility = compatibilityResolver ?? platformIncompatibility;
    const loadExtension = getExtensionLoadGate();
    const result = new Map<string, InstalledLoadGate>();
    for (const { manifest: raw, directory, extensionId } of installed) {
      const manifest = raw as unknown as IntegrationManifest;
      const held = heldBack.get(manifest.id);
      if (held === null) {
        result.set(directory, { loadState: "disabled" });
        continue;
      }
      const refused = held ?? incompatibility(manifest);
      if (refused)
        result.set(directory, {
          loadState: "incompatible",
          loadError: { phase: "import", message: incompatibilityMessage(refused) },
        });
      else if (
        extensionId &&
        !(await withinGateDeadline(async () => {
          return loadExtension?.(extensionId, manifest.id) ?? false;
        }))
      )
        result.set(directory, {
          loadState: "failed",
          loadError: {
            phase: "platform",
            message: `Extension state is unconfirmed. Run openmapx ext recover ${extensionId} on the host and restart serve-only API processes.`,
          },
        });
    }
    return result;
  };
  try {
    return await read();
  } catch (error) {
    options.log.warn("Could not read which installed extensions may load", { err: error });
  }
  if (options.retry) {
    await new Promise((resolve) => setTimeout(resolve, GATE_RETRY_DELAY_MS));
    try {
      return await read();
    } catch (error) {
      options.log.warn("Could not read which installed extensions may load", { err: error });
    }
  }
  options.log.error(
    "No installed integration is loaded in this generation: the extension state could not be read",
  );
  for (const { directory } of installed)
    gates.set(directory, {
      loadState: "failed",
      loadError: { phase: "platform", message: EXTENSION_STATE_UNREADABLE },
    });
  return gates;
}

/** The records of installed integrations a gate held back, whose code was never imported. */
const heldBackRecords = new WeakSet<LoadedIntegration>();

/** Records an installed integration a gate holds back, with its manifest, switched off. */
export function holdBack(
  integration: LoadedIntegration,
  gate: InstalledLoadGate,
  log: Logger,
): void {
  heldBackRecords.add(integration);
  integration.enabled = false;
  integration.loadState = gate.loadState;
  if (gate.loadError) integration.loadError = gate.loadError;
  const reason =
    gate.loadState === "safe-mode"
      ? "the API runs in safe mode"
      : gate.loadState === "disabled"
        ? "its extension is disabled"
        : (gate.loadError?.message ?? gate.loadState);
  log.warn(`Installed integration ${integration.id} is not loaded: ${reason}`);
}

export function isHeldBackRecord(integration: LoadedIntegration): boolean {
  return heldBackRecords.has(integration);
}

/**
 * Resolves each integration's configuration at most once per generation, and
 * the provider order of every orchestrator before any setup runs: a provider's
 * integration may ask for the order of a domain whose orchestrator is set up
 * after it, or never because it is disabled. Only the manifest a generation
 * would load for an id supplies an order, by the same tests its load applies.
 */
export async function prepareGenerationConfig(
  sorted: DiscoveredManifest[],
  resolve: (
    manifest: IntegrationManifest,
    directory: string,
    snapshot?: GenerationConfigSnapshot,
  ) => Promise<Record<string, ConfigValueWithSource>>,
  gates: ReadonlyMap<string, InstalledLoadGate>,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  snapshot?: GenerationConfigSnapshot,
): Promise<{
  configOf: (manifest: IntegrationManifest, directory: string) => Promise<Record<string, unknown>>;
  hostedTransitousAllowed: boolean;
  orders: ReadonlyMap<string, () => readonly string[]>;
}> {
  const effectiveSnapshot =
    snapshot ??
    (resolve === resolveConfigWithSources && sorted.length > 0
      ? await loadGenerationConfigSnapshot()
      : undefined);
  const configs = new Map<string, Promise<Record<string, ConfigValueWithSource>>>();
  const withSourcesOf = (manifest: IntegrationManifest, directory: string) => {
    let pending = configs.get(directory);
    if (!pending) {
      pending = resolve(manifest, directory, effectiveSnapshot);
      configs.set(directory, pending);
    }
    return pending;
  };
  const configOf = async (manifest: IntegrationManifest, directory: string) =>
    Object.fromEntries(
      Object.entries(await withSourcesOf(manifest, directory)).map(([key, entry]) => [
        key,
        entry.value,
      ]),
    );
  const orders = new Map<string, () => readonly string[]>();
  const seen = new Set<string>();
  let hostedTransitousAllowed = false;
  for (const { manifest: raw, directory, isBuiltIn } of sorted) {
    if (!validateManifest(raw, { firstParty: isBuiltIn }).valid) continue;
    const manifest = raw as unknown as IntegrationManifest;
    if (seen.has(manifest.id)) continue;
    seen.add(manifest.id);
    // Resolve the deployment policy before any consumer runs, including
    // when the planner itself is disabled. Only the assisted profile allows
    // hosted runtime queries. Timetable acquisition has its own controls.
    if (isBuiltIn && manifest.id === "transit-motis") {
      const setting = (await withSourcesOf(manifest, directory)).hostedPrimary;
      hostedTransitousAllowed =
        setting?.value === true &&
        /^[^\s()@]+@[^\s()@]+\.[^\s()@]+$/.test(env.TRANSITOUS_CONTACT?.trim() ?? "") &&
        (env.MOTIS_OPERATIONS_PROFILE ?? "regional-assisted") === "regional-assisted";
    }
    // A held-back integration keeps its id in the registry but sets no order.
    if (!isBuiltIn && gates.has(directory)) continue;
    if (!ORCHESTRATOR_IDS.has(manifest.id)) continue;
    const entry = (await withSourcesOf(manifest, directory)).providerOrder;
    // An in-place service apply can change the default between requests.
    // Saved orders (including [] or the old default) stay pinned.
    if (manifest.id === "geocoding" && entry?.source === "default") {
      orders.set(manifest.id, defaultGeocodingOrder);
      continue;
    }
    const order = readProviderOrder(entry?.value, (entries) =>
      processLogger.warn(
        { component: "integration-host", integrationId: manifest.id, source: entry?.source },
        `providerOrder from ${entry?.source} has ${entries} entries; only the first 64 are used`,
      ),
    );
    orders.set(manifest.id, () => order);
  }
  return { configOf, orders, hostedTransitousAllowed };
}

/** One generation owns the dependency and extension-ownership snapshot.
 * Use that same snapshot for resolution and for private-service HTTP policy. */
export function generationServices(
  loadedServices: ResolveRequiresOptions["loadedServices"],
  bindings: ReadonlyMap<string, Map<string, string>>,
  fastify: Pick<FastifyInstance, "log">,
) {
  const serviceExtensionIds = new Map<string, string>();
  for (const service of loadedServices) {
    if (service.extension) serviceExtensionIds.set(service.manifest.id, service.extension.id);
  }
  function resolve(integration: LoadedIntegration) {
    const { id, manifest } = integration;
    return resolveRequiresForIntegration({
      manifestId: id,
      requires: manifest.requires,
      loadedServices,
      bindings: bindings.get(id) ?? new Map(),
      onUnsatisfied: (requirement, reason) =>
        fastify.log.warn(
          { integration: id, requirement, reason },
          `Integration ${id}: required service unresolved`,
        ),
    });
  }
  return {
    serviceExtensionIds,
    resolve,
    assertCurrent(integration: LoadedIntegration) {
      const captured = Object.entries(integration.resolvedServices ?? {});
      if (!captured.length) return;
      // Setup may yield while a registry refresh changes the endpoint or
      // its owner. Reuse resolution's owner checks at the activation boundary.
      const current = resolve(integration);
      for (const [key, service] of captured) {
        const live = current.get(key);
        if (
          !live ||
          live.serviceId !== service.serviceId ||
          live.url !== service.url ||
          live.enabled !== service.enabled
        )
          throw new Error(`Service binding changed during setup of ${integration.id}: ${key}`);
      }
    },
  };
}

export type GenerationServices = ReturnType<typeof generationServices>;

/**
 * Hard-fails at startup when any selected integration declares vault-backed
 * secret fields but the secrets key is unusable. The lazy fallback in
 * secrets.ts already throws on first decrypt, but lazy failure means the
 * operator only finds out via a 500 from a user-facing route; bailing here
 * surfaces it as a boot error with a clear remediation hint. An installed
 * integration that is held back does not count: safe mode must start.
 */
export function assertSecretsKeyUsable(
  sorted: DiscoveredManifest[],
  gates: ReadonlyMap<string, InstalledLoadGate>,
  log: FastifyInstance["log"],
): void {
  const keyProblem = secretsKeyProblem();
  if (!keyProblem) return;
  const requiringSecrets = sorted.filter(
    (d) =>
      (d.isBuiltIn || !gates.has(d.directory)) &&
      manifestDeclaresSecretFields(d.manifest as unknown as IntegrationManifest),
  );
  if (requiringSecrets.length > 0) {
    const names = requiringSecrets.map((d) => d.manifest.id).join(", ");
    throw new Error(
      `The secrets key is not usable, but the following integrations require it: ${names}. ${keyProblem}`,
    );
  }
  log.warn(
    `The secrets key is not usable, so vault-backed integration secrets cannot be stored or decrypted. ${keyProblem}`,
  );
}

export function failedIntegrationLoadsFor(
  integrations: ReadonlyMap<string, LoadedIntegration>,
  ids?: readonly string[],
): Array<{ id: string; phase: IntegrationLoadError["phase"]; message: string }> {
  const wanted = ids ? new Set(ids) : null;
  const failed: Array<{ id: string; phase: IntegrationLoadError["phase"]; message: string }> = [];
  for (const integration of integrations.values()) {
    if (wanted && !wanted.has(integration.id)) continue;
    if (integration.loadState !== "failed" && integration.loadState !== "incompatible") continue;
    failed.push({
      id: integration.id,
      phase: integration.loadError?.phase ?? "setup",
      message: integration.loadError?.message ?? "",
    });
  }
  for (const id of wanted ?? [])
    if (!integrations.has(id))
      failed.push({ id, phase: "import", message: "the reload did not find it" });
  return failed;
}

export function heldBackIntegrationLoadsFor(
  integrations: ReadonlyMap<string, LoadedIntegration>,
  ids: readonly string[],
): Array<{ id: string; loadState: "disabled" | "safe-mode"; message: string }> {
  const held: Array<{ id: string; loadState: "disabled" | "safe-mode"; message: string }> = [];
  for (const id of ids) {
    const loadState = integrations.get(id)?.loadState;
    if (loadState === "safe-mode")
      held.push({
        id,
        loadState,
        message: `Integration ${id} is installed but not loaded: the API runs in safe mode. It loads when safe mode is left.`,
      });
    else if (loadState === "disabled")
      held.push({
        id,
        loadState,
        message: `Integration ${id} is installed but not loaded: its extension is disabled.`,
      });
  }
  return held;
}
