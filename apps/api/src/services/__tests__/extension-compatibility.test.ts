import type { ComponentRequirement } from "@openmapx/extension-contracts/platform";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INSTALLED_COMPONENT_FIXTURE,
  sortedRequirements,
} from "../../../../../packages/core/src/services/__tests__/__fixtures__/installed-component-requirements";

const manifests = vi.hoisted(() => [] as Array<{ id: string; manifest: unknown }>);
const records = vi.hoisted(
  () =>
    new Map<
      string,
      {
        name?: string;
        enabled?: boolean;
        manifest: unknown;
        components: Array<{ kind: "service" | "integration"; componentId: string }>;
      }
    >(),
);
const community = vi.hoisted(() => ({
  services: [] as Array<{ manifest: Record<string, unknown> }>,
  incompatible: [] as Array<Record<string, unknown>>,
}));
const loadedIntegrations = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const selection = vi.hoisted(() => ({
  source: "file" as "env" | "file" | "default",
  roots: [] as string[],
  dependencies: [] as string[],
}));
const feedCritical = vi.hoisted(() => [] as [string, { reason: string; maxVersion?: string }][]);
const feedState = vi.hoisted(() => ({ unverified: false }));
const readCommunityServices = vi.hoisted(() => vi.fn());
const changingExtensionIds = vi.hoisted(() => vi.fn());
const raiseAttention = vi.hoisted(() => vi.fn());
const resolveAttention = vi.hoisted(() => vi.fn());
const reloadIntegrations = vi.hoisted(() => vi.fn());
const readReleaseStatus = vi.hoisted(() => vi.fn());
vi.mock("../release-status", () => ({ readReleaseStatus }));
vi.mock("../extension-state", () => ({
  installedExtensionManifests: async () => manifests,
  installedExtensionRecord: async (id: string) => {
    const record = records.get(id);
    return record ? { id, name: id, enabled: false, ...structuredClone(record) } : null;
  },
  changingExtensionIds,
  serializeExtensionChecks: <T>(run: () => Promise<T>) => run(),
}));
vi.mock("../community-service-inventory", () => ({ readCommunityServices }));
vi.mock("../../integration-host", () => ({
  getIntegration: (id: string) => {
    const manifest = loadedIntegrations.get(id);
    return manifest ? { manifest, loadState: "loaded" } : undefined;
  },
  reloadIntegrations,
}));
vi.mock("../attention", () => ({ raiseAttention, resolveAttention }));
const inspect = vi.hoisted(() => vi.fn());
vi.mock("../host-services", () => ({ readServicesInspect: inspect }));
vi.mock("../admin-cli", () => ({
  getServiceSelectionSummary: vi.fn(async () => ({
    source: selection.source,
    selectedRoots: [...selection.roots],
    effectiveIds: [...selection.roots, ...selection.dependencies],
  })),
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({
    list: () =>
      [...selection.roots, ...selection.dependencies].map((id) => ({
        manifest: {
          id,
          container: {},
          selectionDependencies: id === "consumer" ? selection.dependencies : [],
        },
      })),
  }),
}));
vi.mock("../extension-revocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../extension-revocations")>()),
  readRevocations: vi.fn(async () => ({
    document: { removed: [], critical: structuredClone(feedCritical) },
    fetchedAtMs: 1,
    lastAttemptAtMs: null,
    stale: false,
    changed: false,
    unverified: feedState.unverified,
  })),
}));
vi.mock("../../process-logger", () => ({
  processLogger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

const { extensionManifestRequirement, incompatibleRequirements, integrationIncompatibility } =
  await import("@openmapx/extension-contracts/platform");
const { readRevocations } = await import("../extension-revocations");
const {
  extensionHeldBack,
  extensionManifestIncompatibilities,
  extensionRequirements,
  findIncompatibleExtensions,
  heldBackIncompatibility,
  installedExtensionRequirements,
  releaseHeldBack,
  reconcileExtensionState,
  startExtensionReconciliation,
  stopExtensionReconciliation,
} = await import("../extension-compatibility");

function resetState(): void {
  manifests.splice(0, manifests.length);
  records.clear();
  community.services = [];
  community.incompatible = [];
  loadedIntegrations.clear();
  inspect.mockImplementation(async () => ({
    ok: true,
    result: {
      services: [],
      retiredContainerIds: community.incompatible
        .filter((entry) => entry.hasContainer)
        .map((entry) => entry.serviceId),
    },
  }));
  selection.source = "file";
  selection.roots = [];
  selection.dependencies = [];
  feedCritical.splice(0, feedCritical.length);
  feedState.unverified = false;
  for (const mock of [
    readCommunityServices,
    changingExtensionIds,
    raiseAttention,
    resolveAttention,
    reloadIntegrations,
    readReleaseStatus,
  ])
    mock.mockReset();
  readReleaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
  readCommunityServices.mockImplementation(async () => structuredClone(community));
  changingExtensionIds.mockReturnValue(new Set<string>());
  raiseAttention.mockResolvedValue("inserted");
  resolveAttention.mockResolvedValue(undefined);
  reloadIntegrations.mockResolvedValue({});
}
resetState();

function installed(
  extensions: Array<{ id: string; name: string; enabled: boolean; services?: string[] }>,
): void {
  for (const extension of extensions) {
    const manifest = { id: extension.id, platform: "1.0" };
    manifests.push({ id: extension.id, manifest });
    records.set(extension.id, {
      name: extension.name,
      enabled: extension.enabled,
      manifest,
      components: (extension.services ?? []).map((componentId) => ({
        kind: "service" as const,
        componentId,
      })),
    });
  }
}

/** What this release holds for the extension's components, as `extensionRequirements` reads it. */
function requirements(id: string, entries: ComponentRequirement[]): void {
  const record = records.get(id);
  if (!record) throw new Error(`${id} is not installed`);
  for (const entry of entries) {
    if (entry.kind === "extension") {
      record.manifest = {
        id,
        platform: entry.platform,
        ...(entry.webPlatform !== undefined ? { webPlatform: entry.webPlatform } : {}),
      };
      const stored = manifests.find((manifest) => manifest.id === id);
      if (stored) stored.manifest = record.manifest;
    } else if (entry.kind === "service") {
      record.components.push({ kind: "service", componentId: entry.id });
      community.services.push({ manifest: { id: entry.id, platform: entry.platform } });
    } else {
      record.components.push({ kind: "integration", componentId: entry.id });
      loadedIntegrations.set(entry.id, {
        platform: entry.platform,
        ...(entry.webPlatform !== undefined
          ? { webPlatform: entry.webPlatform, frontend: { entry: "dist/web.mjs" } }
          : {}),
      });
    }
  }
}

function selectionRoots(roots: string[], source: "env" | "file" = "file"): void {
  selection.source = source;
  selection.roots = roots;
}

function incompatibleServices(
  entries: Array<{
    serviceId: string;
    extensionId: string;
    hasContainer: boolean;
    reason?: "platform" | "rules";
  }>,
): void {
  community.incompatible.push(
    ...entries.map((entry) => ({
      repository: `${entry.extensionId}-repository`,
      requiredPlatform: "9.0",
      reason: "platform",
      ...entry,
    })),
  );
}

describe("extensionRequirements", () => {
  it("reads the extension, each service the agent holds and each integration the loader holds", async () => {
    records.set("maps", {
      manifest: { id: "maps", platform: "1.0", webPlatform: "1.1" },
      components: [
        { kind: "service", componentId: "maps-tiles" },
        { kind: "service", componentId: "maps-retired" },
        { kind: "service", componentId: "maps-refused" },
        { kind: "service", componentId: "maps-unknown" },
        { kind: "integration", componentId: "maps-overlay" },
        { kind: "integration", componentId: "maps-api" },
      ],
    });
    community.services = [{ manifest: { id: "maps-tiles", platform: "1.0" } }];
    community.incompatible = [
      { serviceId: "maps-retired", reason: "platform", requiredPlatform: "9.0" },
      { serviceId: "maps-refused", reason: "rules", requiredPlatform: "1.0" },
    ];
    loadedIntegrations.set("maps-overlay", {
      platform: "1.0",
      webPlatform: "2.0",
      frontend: { entry: "dist/web.mjs" },
    });
    loadedIntegrations.set("maps-api", { platform: "1.0", webPlatform: "7.0" });
    await expect(extensionRequirements("maps")).resolves.toEqual([
      { kind: "extension", id: "maps", platform: "1.0", webPlatform: "1.1" },
      { kind: "service", id: "maps-tiles", platform: "1.0" },
      { kind: "service", id: "maps-retired", platform: "9.0" },
      { kind: "service", id: "maps-refused", platform: "" },
      { kind: "integration", id: "maps-overlay", platform: "1.0", webPlatform: "2.0" },
      { kind: "integration", id: "maps-api", platform: "1.0" },
    ]);
    await expect(extensionRequirements("gone")).resolves.toEqual([]);
  });

  it("leaves the services out of a list's comparison when the agent cannot be asked", async () => {
    records.set("maps", {
      manifest: { id: "maps", platform: "1.0" },
      components: [{ kind: "service", componentId: "maps-retired" }],
    });
    records.set("wx", {
      manifest: { id: "wx", platform: "9.0" },
      components: [{ kind: "service", componentId: "wx-feed" }],
    });
    readCommunityServices.mockRejectedValue(new Error("agent unreachable"));
    const requirements = await installedExtensionRequirements(["maps", "wx", "gone"]);
    expect(requirements).toEqual(
      new Map([
        ["maps", [{ kind: "extension", id: "maps", platform: "1.0" }]],
        ["wx", [{ kind: "extension", id: "wx", platform: "9.0" }]],
      ]),
    );
    expect(readCommunityServices).toHaveBeenCalledTimes(1);
  });

  it("agrees with the update check about the extension's own manifest", async () => {
    const fixtures = [
      { id: "maps", manifest: { id: "maps", platform: "1.0" } },
      { id: "newer", manifest: { id: "newer", platform: "1.4", webPlatform: "3.0" } },
      { id: "web", manifest: { id: "web", platform: "1.1", webPlatform: "2.1" } },
    ];
    manifests.splice(0, manifests.length, ...fixtures);
    records.clear();
    for (const { id, manifest } of fixtures) records.set(id, { manifest, components: [] });
    const protocols = { platform: "1.2", webPlatform: "2.0" };
    const checked = await extensionManifestIncompatibilities(protocols);
    const reconciled = [];
    for (const { id } of fixtures)
      for (const entry of incompatibleRequirements(await extensionRequirements(id), protocols))
        reconciled.push({
          extensionId: id,
          kind: entry.kind,
          id: entry.id,
          reason: entry.reason,
          required: entry.required,
        });
    expect(checked).toEqual(reconciled);
    expect(checked.map((entry) => `${entry.id}:${entry.reason}`)).toEqual([
      "newer:platform",
      "newer:webPlatform",
      "web:webPlatform",
    ]);
  });

  it("derives each service's and integration's requirements as the update check does", async () => {
    resetState();
    for (const extension of INSTALLED_COMPONENT_FIXTURE.extensions) {
      records.set(extension.id, {
        manifest: { id: extension.id, platform: "1.0" },
        components: [
          ...extension.services.map(({ id }) => ({ kind: "service" as const, componentId: id })),
          ...extension.integrations.map(({ id }) => ({
            kind: "integration" as const,
            componentId: id,
          })),
        ],
      });
      // The agent's inventory: a repository whose manifest needs more than
      // this release provides is set aside with the platform it requires.
      for (const { id, platform } of extension.services) {
        if (incompatibleRequirements([{ kind: "service", id, platform }]).length > 0)
          community.incompatible.push({
            serviceId: id,
            extensionId: extension.id,
            reason: "platform",
            requiredPlatform: platform,
          });
        else community.services.push({ manifest: { id, platform } });
      }
      for (const { id, manifest } of extension.integrations)
        loadedIntegrations.set(id, { id, ...manifest });
    }
    const reconciled = [];
    for (const { id } of INSTALLED_COMPONENT_FIXTURE.extensions)
      reconciled.push(
        ...(await extensionRequirements(id)).filter((entry) => entry.kind !== "extension"),
      );
    expect(sortedRequirements(reconciled)).toEqual(
      sortedRequirements(INSTALLED_COMPONENT_FIXTURE.expected),
    );
  });
});

describe("extension manifest requirements", () => {
  it("compares the web protocol only when the manifest declares one", () => {
    expect(extensionManifestRequirement("maps", { platform: "1.0" })).toEqual({
      kind: "extension",
      id: "maps",
      platform: "1.0",
    });
    expect(extensionManifestRequirement("maps", { platform: "1.0", webPlatform: "1.2" })).toEqual({
      kind: "extension",
      id: "maps",
      platform: "1.0",
      webPlatform: "1.2",
    });
    expect(extensionManifestRequirement("broken", null)).toEqual({
      kind: "extension",
      id: "broken",
      platform: "",
    });
  });

  it("lists each installed extension whose own manifest the protocols do not meet", async () => {
    manifests.splice(
      0,
      manifests.length,
      { id: "maps", manifest: { platform: "1.0" } },
      { id: "newer", manifest: { platform: "1.4", webPlatform: "3.0" } },
      { id: "broken", manifest: {} },
    );
    await expect(
      extensionManifestIncompatibilities({ platform: "1.2", webPlatform: "2.0" }),
    ).resolves.toEqual([
      { extensionId: "newer", kind: "extension", id: "newer", reason: "platform", required: "1.4" },
      {
        extensionId: "newer",
        kind: "extension",
        id: "newer",
        reason: "webPlatform",
        required: "3.0",
      },
      { extensionId: "broken", kind: "extension", id: "broken", reason: "platform", required: "" },
    ]);
  });
});

describe("integrationIncompatibility", () => {
  it("refuses an integration whose web protocol this release lacks, and only when it ships web code", () => {
    expect(
      integrationIncompatibility({
        id: "overlay",
        platform: "1.0",
        webPlatform: "9.0",
        frontend: { entry: "dist/web/index.mjs" },
      }),
    ).toMatchObject({ reason: "webPlatform", required: "9.0" });
    expect(
      integrationIncompatibility({ id: "weather", platform: "1.0", webPlatform: "9.0" }),
    ).toBeNull();
    expect(integrationIncompatibility({ id: "old", platform: "9.0" })).toMatchObject({
      reason: "platform",
      required: "9.0",
    });
  });

  it("refuses a manifest that states no protocol, and web code that states no web protocol", () => {
    expect(integrationIncompatibility({ id: "bare" })).toMatchObject({
      reason: "platform",
      required: "",
    });
    expect(
      integrationIncompatibility({ id: "web", platform: "1.0", frontend: { entry: "web.mjs" } }),
    ).toMatchObject({ reason: "webPlatform", required: "" });
    expect(
      integrationIncompatibility({
        id: "fine",
        platform: "1.0",
        webPlatform: "1.0",
        frontend: { entry: "web.mjs" },
      }),
    ).toBeNull();
  });
});

describe("reconcileExtensionState", () => {
  beforeEach(resetState);
  afterEach(async () => {
    stopExtensionReconciliation();
    vi.useRealTimers();
    // With nothing installed, a run forgets what the test held back.
    resetState();
    await reconcileExtensionState();
  });

  it("holds back an enabled incompatible extension's code, names the host command and changes nothing else", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [
      { kind: "integration", id: "overlay", platform: "1.0", webPlatform: "9.0" },
    ]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: ["maps"],
      unfinished: [],
      retry: false,
    });
    expect(raiseAttention).toHaveBeenCalledWith({
      key: "extension-incompatible:maps",
      code: "extension-incompatible",
      params: { name: "Maps" },
      severity: "critical",
      source: "extensions",
      title: "Maps cannot run on this OpenMapX version",
      detail:
        'integration overlay needs webPlatform 9.0; this release provides 1.0. Its code is not loaded; its services keep running. On the host, run "openmapx ext disable maps", then update or uninstall it.',
      action: { label: "Open extensions", href: "/admin/extensions" },
    });
    expect(heldBackIncompatibility("overlay")).toMatchObject({
      reason: "webPlatform",
      required: "9.0",
    });
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
  });

  it("holds back the integrations of an extension whose own manifest or service this release cannot run", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: true },
      { id: "wx", name: "Weather", enabled: true },
    ]);
    requirements("maps", [
      { kind: "extension", id: "maps", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "1.0" },
    ]);
    requirements("wx", [
      { kind: "service", id: "wx-radar", platform: "9.0" },
      { kind: "integration", id: "radar-layer", platform: "1.0" },
    ]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: ["maps", "wx"],
      unfinished: [],
      retry: false,
    });
    expect(heldBackIncompatibility("overlay")).toMatchObject({ kind: "extension", id: "maps" });
    expect(heldBackIncompatibility("radar-layer")).toMatchObject({
      kind: "service",
      id: "wx-radar",
    });
    expect(raiseAttention.mock.calls.map(([input]) => input.key)).toEqual([
      "extension-incompatible:maps",
      "extension-incompatible:wx",
    ]);
    // One reload unloads both.
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
  });

  it("raises one item for an extension however many of its components are incompatible", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true, services: ["maps-retired"] }]);
    requirements("maps", [
      { kind: "extension", id: "maps", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "9.0" },
    ]);
    incompatibleServices([{ serviceId: "maps-retired", extensionId: "maps", hasContainer: true }]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: ["maps"],
      unfinished: [],
      retry: false,
    });
    expect(raiseAttention).toHaveBeenCalledTimes(1);
  });

  it("words the extension's own requirement without a component", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    await reconcileExtensionState();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        detail:
          'The extension needs platform 9.0; this release provides 1.0. Its code is not loaded; its services keep running. On the host, run "openmapx ext disable maps", then update or uninstall it.',
      }),
    );
    // Nothing of it is loaded, so nothing is reloaded.
    expect(reloadIntegrations).not.toHaveBeenCalled();
  });

  it("warns of a disabled extension this release cannot run, which a component the rules refuse is not accepted", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    incompatibleServices([
      { serviceId: "maps-tiles", extensionId: "maps", hasContainer: false, reason: "rules" },
    ]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: [],
      retry: false,
    });
    expect(raiseAttention).toHaveBeenCalledTimes(1);
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "warning",
        detail:
          "service maps-tiles is not accepted by this release. It is disabled. Update the extension or uninstall it.",
      }),
    );
    // Nothing is selected and no container is left: the teardown finished.
    expect(resolveAttention).toHaveBeenCalledWith("extension-disable-unfinished:maps");
  });

  it("defers the incompatible service warning until the retry after an open update commits", async () => {
    vi.useFakeTimers();
    installed([{ id: "maps", name: "Maps", enabled: true, services: ["maps-tiles"] }]);
    incompatibleServices([{ serviceId: "maps-tiles", extensionId: "maps", hasContainer: true }]);
    requirements("maps", [{ kind: "integration", id: "overlay", platform: "1.0" }]);
    readReleaseStatus.mockResolvedValueOnce({
      update: { updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f" },
      progress: null,
      open: true,
    });
    startExtensionReconciliation();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(readReleaseStatus).toHaveBeenCalledTimes(1);
    expect(readCommunityServices).not.toHaveBeenCalled();
    expect(raiseAttention).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-incompatible:maps", severity: "critical" }),
    );
    expect(heldBackIncompatibility("overlay")).toMatchObject({ kind: "service", id: "maps-tiles" });
  });

  it("waits while the agent does not report whether an update is open", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    readReleaseStatus.mockResolvedValue({ unavailable: true });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ retry: true });
    expect(raiseAttention).not.toHaveBeenCalled();
  });

  it("leaves an extension a job is changing to that job", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: true },
      { id: "wx", name: "Weather", enabled: true },
    ]);
    requirements("maps", [
      { kind: "extension", id: "maps", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "1.0" },
    ]);
    requirements("wx", [{ kind: "extension", id: "wx", platform: "9.0" }]);
    changingExtensionIds.mockReturnValue(new Set(["maps"]));
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: ["wx"],
      unfinished: [],
      retry: false,
    });
    expect(heldBackIncompatibility("overlay")).toBeNull();
    expect(raiseAttention.mock.calls.map(([input]) => input.key)).toEqual([
      "extension-incompatible:wx",
    ]);
    expect(resolveAttention).not.toHaveBeenCalledWith("extension-incompatible:maps");
  });

  it("loads the code again and clears the item once the extension is compatible again", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [
      { kind: "extension", id: "maps", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "1.0" },
    ]);
    await reconcileExtensionState();
    expect(heldBackIncompatibility("overlay")).not.toBeNull();
    requirements("maps", [{ kind: "extension", id: "maps", platform: "1.0" }]);
    loadedIntegrations.delete("overlay");
    reloadIntegrations.mockClear();
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: [],
      retry: false,
    });
    expect(heldBackIncompatibility("overlay")).toBeNull();
    expect(resolveAttention).toHaveBeenCalledWith("extension-incompatible:maps");
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
  });

  it("keeps the code held back while the service observation that found the problem is unavailable", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [
      { kind: "service", id: "maps-tiles", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "1.0" },
    ]);
    await reconcileExtensionState();
    readCommunityServices.mockRejectedValue(new Error("unreachable"));
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: [],
      retry: true,
    });
    expect(heldBackIncompatibility("overlay")).not.toBeNull();
    expect(extensionHeldBack("maps")).toBe(true);
    expect(resolveAttention).not.toHaveBeenCalledWith("extension-incompatible:maps");
  });

  it("remembers the decision about an extension that has only services", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "service", id: "maps-tiles", platform: "9.0" }]);
    await reconcileExtensionState();
    readCommunityServices.mockRejectedValueOnce(new Error("unreachable"));
    await reconcileExtensionState();
    expect(extensionHeldBack("maps")).toBe(true);
    community.services = [{ manifest: { id: "maps-tiles", platform: "1.0" } }];
    await reconcileExtensionState();
    expect(extensionHeldBack("maps")).toBe(false);
    expect(reloadIntegrations).not.toHaveBeenCalled();
  });

  it("holds nothing back for a reinstall once the disabled or removed version was released", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [
      { kind: "extension", id: "maps", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "1.0" },
    ]);
    await reconcileExtensionState();
    expect(heldBackIncompatibility("overlay")).not.toBeNull();
    // Disable, then remove: each job releases the hold at once.
    releaseHeldBack("maps");
    // A fresh install reloads without naming the extension.
    expect(heldBackIncompatibility("overlay")).toBeNull();
  });

  it("forgets what it held back of an extension that is no longer installed", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [
      { kind: "extension", id: "maps", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "1.0" },
    ]);
    await reconcileExtensionState();
    manifests.splice(0, manifests.length);
    records.clear();
    await reconcileExtensionState();
    expect(heldBackIncompatibility("overlay")).toBeNull();
  });

  it("names the host command that finishes a disable that only got as far as the flag", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["api", "maps-tiles"]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: ["maps"],
      retry: false,
    });
    expect(raiseAttention).toHaveBeenCalledWith({
      key: "extension-disable-unfinished:maps",
      code: "extension-disable-unfinished",
      params: { name: "Maps" },
      severity: "critical",
      source: "extensions",
      title: "Disabling Maps has not finished",
      detail:
        'Its services are still selected or running. On the host, run "openmapx ext disable maps" to finish disabling it.',
      action: { label: "Open extensions", href: "/admin/extensions" },
    });
    selectionRoots(["api"]);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: [] });
    expect(resolveAttention).toHaveBeenCalledWith("extension-disable-unfinished:maps");
  });

  it("keeps the teardown item while it cannot see the containers", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    inspect.mockResolvedValueOnce({ ok: false });
    await expect(reconcileExtensionState()).resolves.toMatchObject({
      unfinished: [],
      retry: true,
    });
    expect(resolveAttention).not.toHaveBeenCalledWith("extension-disable-unfinished:maps");
  });

  it("finishes a disable only while its owned container remains", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    inspect.mockResolvedValueOnce({
      ok: true,
      result: {
        services: [{ serviceId: "maps-tiles", state: "running", containerId: "a".repeat(64) }],
      },
    });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: ["maps"] });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: [] });
  });

  it("names the blocking root of a disabled dependency", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["api", "consumer"]);
    selection.dependencies = ["maps-tiles"];
    const running = {
      ok: true,
      result: { services: [{ serviceId: "maps-tiles", containerId: "a".repeat(64) }] },
    };
    inspect.mockResolvedValueOnce(running);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: ["maps"] });
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "extension-selection-dependency",
        detail: expect.stringMatching(/consumer.*maps-tiles/),
      }),
    );
    changingExtensionIds.mockReturnValue(new Set(["maps"]));
    inspect.mockResolvedValueOnce(running);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: [] });
    expect(resolveAttention).not.toHaveBeenCalledWith("extension-selection-dependency");
    changingExtensionIds.mockReturnValue(new Set());
    selection.dependencies = [];
    await reconcileExtensionState();
    expect(resolveAttention).toHaveBeenCalledWith("extension-selection-dependency");
  });

  it("unloads the code of a disabled extension that is still loaded", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false }]);
    requirements("maps", [{ kind: "integration", id: "layer", platform: "1.0" }]);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: [] });
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
    loadedIntegrations.clear();
    await reconcileExtensionState();
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
  });

  it("asks to be run again when the integrations cannot be reloaded", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "integration", id: "overlay", platform: "9.0" }]);
    reloadIntegrations.mockRejectedValueOnce(new Error("setup failed"));
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: ["maps"],
      unfinished: [],
      retry: true,
    });
  });

  it("never holds back an enabled extension because a critical advisory covers it", async () => {
    const advisory = { reason: "credential theft" };
    installed([{ id: "maps", name: "Maps", enabled: true, services: ["maps-tiles"] }]);
    requirements("maps", [{ kind: "integration", id: "overlay", platform: "1.0" }]);
    selectionRoots(["api", "maps-tiles"]);
    feedCritical.push(["maps", advisory]);
    vi.mocked(readRevocations).mockClear();
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: [],
      retry: false,
    });
    expect(heldBackIncompatibility("overlay")).toBeNull();
    expect(reloadIntegrations).not.toHaveBeenCalled();
    expect(readRevocations).not.toHaveBeenCalled();
  });

  it("finishes nothing itself when a retired service of a disabled extension still has a container", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["api"]);
    incompatibleServices([{ serviceId: "maps-tiles", extensionId: "maps", hasContainer: true }]);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: ["maps"] });
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-disable-unfinished:maps" }),
    );
  });

  it("asks to be run again when the agent cannot be asked", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "service", id: "maps-tiles", platform: "9.0" }]);
    readCommunityServices.mockRejectedValue(new Error("unreachable"));
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: [],
      retry: true,
    });
    expect(raiseAttention).not.toHaveBeenCalled();
  });

  it("keeps going past one extension whose item it cannot write, and asks to be run again", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: true },
      { id: "wx", name: "Weather", enabled: true },
    ]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    requirements("wx", [{ kind: "extension", id: "wx", platform: "9.0" }]);
    raiseAttention.mockRejectedValueOnce(new Error("database gone"));
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: ["maps", "wx"],
      unfinished: [],
      retry: true,
    });
    expect(raiseAttention).toHaveBeenCalledTimes(2);
  });

  it("only holds code back in a process that writes no attention items", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["maps-tiles"]);
    installed([{ id: "wx", name: "Weather", enabled: true }]);
    requirements("wx", [
      { kind: "extension", id: "wx", platform: "9.0" },
      { kind: "integration", id: "radar-layer", platform: "1.0" },
    ]);
    startExtensionReconciliation({ attention: false });
    await vi.waitFor(() => expect(reloadIntegrations).toHaveBeenCalledTimes(1));
    expect(heldBackIncompatibility("radar-layer")).toMatchObject({ kind: "extension", id: "wx" });
    expect(raiseAttention).not.toHaveBeenCalled();
    expect(resolveAttention).not.toHaveBeenCalled();
  });

  it("answers a run that starts while another is under way with that run", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    const [first, second] = await Promise.all([
      reconcileExtensionState(),
      reconcileExtensionState(),
    ]);
    expect(second).toEqual(first);
    expect(raiseAttention).toHaveBeenCalledTimes(1);
  });

  it("tells the operator which retired services to remove from the environment selection", async () => {
    selectionRoots(["api", "maps-tiles", "wx-radar"], "env");
    incompatibleServices([
      { serviceId: "maps-tiles", extensionId: "maps", hasContainer: false },
      { serviceId: "wx-radar", extensionId: "wx", hasContainer: false },
    ]);
    await reconcileExtensionState();
    expect(raiseAttention).toHaveBeenCalledWith({
      key: "extension-selection-retired",
      code: "extension-selection-retired",
      params: { variable: "OPENMAPX_ENABLED_SERVICES" },
      severity: "critical",
      source: "extensions",
      title: "OPENMAPX_ENABLED_SERVICES names disabled or incompatible services",
      detail:
        'Remove maps-tiles, wx-radar from OPENMAPX_ENABLED_SERVICES in infra/docker/.env (or remove the variable, so the selection saved on the Services page applies), then run "openmapx compose up" on the host. It recreates the operations agent with the edited value; a restart keeps the old one. Retired services block configuration changes. Disabled services still selected can start again.',
      action: { label: "Open Services", href: "/admin/system/services" },
    });
  });

  it.each(["compatible", "retired"])(
    "flags %s environment roots and retries only for remaining containers",
    async (kind) => {
      installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
      selectionRoots(["api", "maps-tiles"], "env");
      if (kind === "retired")
        incompatibleServices([
          { serviceId: "maps-tiles", extensionId: "maps", hasContainer: false },
        ]);
      else community.services.push({ manifest: { id: "maps-tiles", platform: "1.0" } });
      for (const offline of [false, true, true, false]) {
        if (offline) readCommunityServices.mockRejectedValueOnce(new Error("offline"));
        await expect(reconcileExtensionState()).resolves.toMatchObject({
          unfinished: [],
          retry: true,
        });
        expect(raiseAttention).toHaveBeenCalledWith(
          expect.objectContaining({
            detail: expect.stringMatching(/Remove maps-tiles from OPENMAPX_ENABLED_SERVICES/),
          }),
        );
        raiseAttention.mockClear();
      }
      if (kind === "retired") {
        community.incompatible = [];
        incompatibleServices([
          { serviceId: "maps-tiles", extensionId: "maps", hasContainer: true },
        ]);
        inspect.mockResolvedValueOnce({ ok: false });
      } else
        inspect.mockResolvedValueOnce({
          ok: true,
          result: { services: [{ serviceId: "maps-tiles", containerId: "a".repeat(64) }] },
        });
      await expect(reconcileExtensionState()).resolves.toMatchObject({ unfinished: ["maps"] });
    },
  );

  it("checks the environment selection again while it names a retired service", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] },
      { id: "wx", name: "Weather", enabled: false, services: ["wx-radar"] },
    ]);
    selectionRoots(["api", "maps-tiles", "wx-radar"], "env");
    incompatibleServices([
      { serviceId: "maps-tiles", extensionId: "maps", hasContainer: false },
      { serviceId: "wx-radar", extensionId: "wx", hasContainer: false },
    ]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: [],
      retry: true,
    });

    selectionRoots(["api"], "env");
    raiseAttention.mockClear();
    await expect(reconcileExtensionState()).resolves.toEqual({
      heldBack: [],
      unfinished: [],
      retry: false,
    });
    expect(resolveAttention).toHaveBeenCalledWith("extension-selection-retired");
    expect(raiseAttention).not.toHaveBeenCalledWith(
      expect.objectContaining({ key: "extension-selection-retired" }),
    );
  });

  it("clears the environment selection item once it names no retired service", async () => {
    selectionRoots(["api"], "env");
    incompatibleServices([{ serviceId: "maps-tiles", extensionId: "maps", hasContainer: false }]);
    await reconcileExtensionState();
    expect(raiseAttention).not.toHaveBeenCalled();
    expect(resolveAttention).toHaveBeenCalledWith("extension-selection-retired");
  });

  it("runs again after five minutes until one run completes", async () => {
    vi.useFakeTimers();
    readCommunityServices.mockRejectedValueOnce(new Error("unreachable"));
    startExtensionReconciliation();
    await vi.advanceTimersByTimeAsync(0);
    expect(readCommunityServices).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(readCommunityServices).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(readCommunityServices).toHaveBeenCalledTimes(2);
    stopExtensionReconciliation();
  });

  it("stops repeating once stopped", async () => {
    vi.useFakeTimers();
    readCommunityServices.mockRejectedValue(new Error("unreachable"));
    startExtensionReconciliation();
    await vi.advanceTimersByTimeAsync(0);
    expect(readCommunityServices).toHaveBeenCalledTimes(1);
    stopExtensionReconciliation();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(readCommunityServices).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("arms one timer when it is stopped and started again while a run is under way", async () => {
    vi.useFakeTimers();
    let fail: (error: Error) => void = () => {};
    readCommunityServices.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    readCommunityServices.mockRejectedValue(new Error("unreachable"));
    startExtensionReconciliation();
    await vi.advanceTimersByTimeAsync(0);
    stopExtensionReconciliation();
    startExtensionReconciliation();
    await vi.advanceTimersByTimeAsync(0);
    fail(new Error("unreachable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    // The second start joined the run under way, so this is the second run.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(readCommunityServices).toHaveBeenCalledTimes(2);
    stopExtensionReconciliation();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("findIncompatibleExtensions", () => {
  beforeEach(resetState);

  it("lists each installed extension with what this release cannot run", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: false },
      { id: "wx", name: "Weather", enabled: true },
    ]);
    requirements("maps", [{ kind: "service", id: "maps-tiles", platform: "9.0" }]);
    requirements("wx", [{ kind: "service", id: "wx-radar", platform: "1.0" }]);
    await expect(findIncompatibleExtensions()).resolves.toEqual([
      {
        id: "maps",
        name: "Maps",
        enabled: false,
        problems: [
          {
            kind: "service",
            id: "maps-tiles",
            platform: "9.0",
            reason: "platform",
            required: "9.0",
          },
        ],
      },
    ]);
    expect(readCommunityServices).toHaveBeenCalledTimes(1);
  });
});

it("leaves platform helpers on the contracts entry", async () => {
  const service = await import("../extension-compatibility");
  expect(service).not.toHaveProperty("extensionManifestRequirement");
  expect(service).not.toHaveProperty("integrationIncompatibility");
});
